// Worker: handlers.js
// Logica de negocio de cada tipo de mensaje. Recibe sus dependencias (pool de postgres y cache)
// por parametro para poder probarla sin conectarse a AWS.

// columnas que se pueden modificar con ACTUALIZAR_PRODUCTO.
// el stock NO esta aqui: solo cambia con MOVIMIENTO_INVENTARIO para que siempre quede en el historial.
// las llaves vienen del body del cliente y se concatenan al SQL, por eso solo se aceptan las de esta lista.
const COLUMNAS_ACTUALIZABLES = ['nombre', 'descripcion', 'precio'];
const TIPOS_MOVIMIENTO = ['ENTRADA', 'SALIDA'];
const MAX_INTENTOS_SKU = 5;
const PG_UNIQUE_VIOLATION = '23505';

class ErrorDeValidacion extends Error {}

const generarSku = (nombre) => {
	const prefijo = nombre.substring(0, 3).toUpperCase();
	const sufijo = Math.floor(Math.random() * 10000);
	return `${prefijo}-${sufijo}`;
};

// arma el UPDATE con placeholders $1..$n; los valores nunca se concatenan al SQL
const construirUpdateProducto = (sku, datos) => {
	const llaves = Object.keys(datos || {});
	if (llaves.length === 0) throw new ErrorDeValidacion('No hay datos que actualizar');
	const invalidas = llaves.filter((llave) => !COLUMNAS_ACTUALIZABLES.includes(llave));
	if (invalidas.length > 0) {
		throw new ErrorDeValidacion(`Campos no actualizables: ${invalidas.join(', ')}`);
	}
	const setQuery = llaves.map((llave, index) => `${llave} = $${index + 1}`).join(', ');
	const query = `UPDATE productos SET ${setQuery}, actualizado_en = CURRENT_TIMESTAMP WHERE sku = $${llaves.length + 1} RETURNING *`;
	const valores = [...llaves.map((llave) => datos[llave]), sku];
	return { query, valores };
};

const crearHandlers = ({ pool, cache, log = console }) => {
	// borra la llave del producto en redis; si redis falla no se reintenta el mensaje,
	// porque la escritura en la db ya se hizo y repetirla duplicaria el cambio
	const invalidarCache = async (sku) => {
		if (!cache) return;
		try {
			await cache.del(`producto:${sku}`);
		} catch (error) {
			log.error(`(!) No se pudo invalidar el cache de ${sku}:`, error.message);
		}
	};

	const crearProducto = async (payload) => {
		const { nombre, precio, descripcion } = payload;
		const stock = payload.stock ?? 0;
		if (!nombre) throw new ErrorDeValidacion('El producto necesita nombre');
		const skuDelCliente = Boolean(payload.sku);
		const intentos = skuDelCliente ? 1 : MAX_INTENTOS_SKU;

		for (let intento = 1; intento <= intentos; intento++) {
			const sku = skuDelCliente ? payload.sku : generarSku(nombre);
			try {
				await pool.query(
					'INSERT INTO productos (sku, nombre, precio, stock, descripcion) VALUES ($1, $2, $3, $4, $5)',
					[sku, nombre, precio, stock, descripcion]
				);
				return { sku };
			} catch (error) {
				// un sku generado que choca con otro existente se vuelve a generar
				if (error.code === PG_UNIQUE_VIOLATION && !skuDelCliente && intento < intentos) continue;
				throw error;
			}
		}
	};

	const actualizarProducto = async (payload) => {
		const { sku, ...datos } = payload;
		if (!sku) throw new ErrorDeValidacion('Falta el sku del producto a actualizar');
		const { query, valores } = construirUpdateProducto(sku, datos);
		const result = await pool.query(query, valores);
		if (result.rowCount === 0) throw new ErrorDeValidacion(`Producto no encontrado: ${sku}`);
		await invalidarCache(sku);
		return result.rows[0];
	};

	const procesarMovimiento = async (payload) => {
		const { sku, cantidad, tipo_movimiento, motivo, usuario_id } = payload;
		if (!Number.isInteger(cantidad) || cantidad <= 0) {
			throw new ErrorDeValidacion('La cantidad debe ser un entero positivo');
		}
		if (!TIPOS_MOVIMIENTO.includes(tipo_movimiento)) throw new ErrorDeValidacion('Movimiento invalido');
		if (!usuario_id) throw new ErrorDeValidacion('Falta usuario_id');

		const client = await pool.connect();
		let nuevoStock;
		try {
			await client.query('BEGIN');
			// FOR UPDATE bloquea la fila hasta el COMMIT: dos workers con el mismo sku no pueden
			// leer el mismo stock a la vez y pisarse el resultado
			const resProducto = await client.query(
				'SELECT id, stock FROM productos WHERE sku = $1 FOR UPDATE',
				[sku]
			);
			if (resProducto.rows.length === 0) throw new ErrorDeValidacion('Producto no encontrado');

			const producto = resProducto.rows[0];
			nuevoStock = tipo_movimiento === 'ENTRADA' ? producto.stock + cantidad : producto.stock - cantidad;
			if (nuevoStock < 0) throw new ErrorDeValidacion(`Stock insuficiente. Stock actual: ${producto.stock}`);

			await client.query(
				'UPDATE productos SET stock = $1, actualizado_en = CURRENT_TIMESTAMP WHERE id = $2',
				[nuevoStock, producto.id]
			);
			await client.query(
				`INSERT INTO historial_inventario (producto_id, usuario_id, tipo_movimiento, cantidad, stock_resultante, motivo)
				VALUES ($1, $2, $3, $4, $5, $6)`,
				[producto.id, usuario_id, tipo_movimiento, cantidad, nuevoStock, motivo]
			);
			await client.query('COMMIT');
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
		await invalidarCache(sku);
		return { sku, nuevoStock };
	};

	// recibe el Body crudo del mensaje SQS. Si lanza un error, el mensaje NO se borra de la cola:
	// SQS lo vuelve a entregar y al tercer intento lo manda a la DLQ.
	const procesarMensaje = async (body) => {
		const { accion, payload } = JSON.parse(body);
		switch (accion) {
			case 'CREAR_PRODUCTO': {
				const { sku } = await crearProducto(payload);
				log.log(`*Producto creado: ${payload.nombre} (${sku})`);
				break;
			}
			case 'ACTUALIZAR_PRODUCTO':
				await actualizarProducto(payload);
				log.log(`*Producto actualizado: ${payload.sku}`);
				break;
			case 'MOVIMIENTO_INVENTARIO': {
				const { nuevoStock } = await procesarMovimiento(payload);
				log.log(`*Inventario actualizado: ${payload.sku} -> stock ${nuevoStock}`);
				break;
			}
			default:
				log.warn(`(?)Accion desconocida ignorada: ${accion}`);
		}
	};

	return { crearProducto, actualizarProducto, procesarMovimiento, procesarMensaje };
};

module.exports = { crearHandlers, construirUpdateProducto, ErrorDeValidacion, COLUMNAS_ACTUALIZABLES };
