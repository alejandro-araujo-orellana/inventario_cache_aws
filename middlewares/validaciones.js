// Validaciones de los payloads que se encolan. Se revisan aqui para que el cliente reciba un 400
// en lugar de un 202 que despues termina en la DLQ cuando el worker lo rechaza.
// Mantener sincronizado con inventario-worker/handlers.js

const COLUMNAS_ACTUALIZABLES = ['nombre', 'descripcion', 'precio'];
const TIPOS_MOVIMIENTO = ['ENTRADA', 'SALIDA'];

const esTextoNoVacio = (valor) => typeof valor === 'string' && valor.trim().length > 0;
const esPrecio = (valor) => typeof valor === 'number' && Number.isFinite(valor) && valor >= 0;
const esEnteroNoNegativo = (valor) => Number.isInteger(valor) && valor >= 0;

// cada validador devuelve un mensaje de error o null
const validarCrearProducto = (body) => {
	if (!esTextoNoVacio(body.nombre)) return 'nombre es obligatorio';
	if (!esPrecio(body.precio)) return 'precio debe ser un numero >= 0';
	if (body.stock !== undefined && !esEnteroNoNegativo(body.stock)) return 'stock debe ser un entero >= 0';
	if (body.sku !== undefined && !esTextoNoVacio(body.sku)) return 'sku debe ser texto';
	return null;
};

const validarActualizarProducto = (body) => {
	const llaves = Object.keys(body);
	if (llaves.length === 0) return 'no hay datos que actualizar';
	const invalidas = llaves.filter((llave) => !COLUMNAS_ACTUALIZABLES.includes(llave));
	if (invalidas.length > 0) {
		return `campos no actualizables: ${invalidas.join(', ')} (permitidos: ${COLUMNAS_ACTUALIZABLES.join(', ')}; el stock cambia con /api/inventario/movimiento)`;
	}
	if (body.nombre !== undefined && !esTextoNoVacio(body.nombre)) return 'nombre no puede estar vacio';
	if (body.precio !== undefined && !esPrecio(body.precio)) return 'precio debe ser un numero >= 0';
	return null;
};

const validarMovimiento = (body) => {
	if (!esTextoNoVacio(body.sku)) return 'sku es obligatorio';
	if (!Number.isInteger(body.cantidad) || body.cantidad <= 0) return 'cantidad debe ser un entero positivo';
	if (!TIPOS_MOVIMIENTO.includes(body.tipo_movimiento)) return 'tipo_movimiento debe ser ENTRADA o SALIDA';
	return null;
};

// convierte un validador en middleware de express
const validar = (validador) => (req, res, next) => {
	const error = validador(req.body || {});
	if (error) return res.status(400).json({ error });
	next();
};

module.exports = { validar, validarCrearProducto, validarActualizarProducto, validarMovimiento };
