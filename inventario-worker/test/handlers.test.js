const test = require('node:test');
const assert = require('node:assert/strict');
const { crearHandlers, construirUpdateProducto } = require('../handlers');

const logSilencioso = { log() {}, warn() {}, error() {} };

// pool falso: guarda cada query y responde con la funcion `responder`
const crearPoolFalso = (responder = () => ({ rows: [], rowCount: 1 })) => {
	const queries = [];
	const client = {
		liberado: false,
		query: async (sql, valores) => {
			queries.push({ sql, valores });
			return responder(sql, valores);
		},
		release() { client.liberado = true; }
	};
	return { queries, client, query: client.query, connect: async () => client };
};

const crearCacheFalso = () => {
	const borradas = [];
	return { borradas, del: async (llave) => { borradas.push(llave); } };
};

test('construirUpdateProducto usa placeholders $n y deja el sku al final', () => {
	const { query, valores } = construirUpdateProducto('LAP-1', { nombre: 'X', precio: 10 });
	assert.equal(query, 'UPDATE productos SET nombre = $1, precio = $2, actualizado_en = CURRENT_TIMESTAMP WHERE sku = $3 RETURNING *');
	assert.deepEqual(valores, ['X', 10, 'LAP-1']);
});

test('construirUpdateProducto rechaza columnas fuera de la lista (stock, sku, inyeccion SQL)', () => {
	assert.throws(() => construirUpdateProducto('A', { stock: 5 }), /no actualizables: stock/);
	assert.throws(() => construirUpdateProducto('A', { 'precio = 0; DROP TABLE productos; --': 1 }), /no actualizables/);
	assert.throws(() => construirUpdateProducto('A', {}), /No hay datos/);
});

test('ACTUALIZAR_PRODUCTO acepta el payload {sku, ...campos} que manda la API y no ejecuta un movimiento', async () => {
	const pool = crearPoolFalso(() => ({ rows: [{ sku: 'LAP-1' }], rowCount: 1 }));
	const cache = crearCacheFalso();
	const { procesarMensaje } = crearHandlers({ pool, cache, log: logSilencioso });

	await procesarMensaje(JSON.stringify({ accion: 'ACTUALIZAR_PRODUCTO', payload: { sku: 'LAP-1', precio: 99 } }));

	assert.equal(pool.queries.length, 1, 'solo debe correr el UPDATE, sin caer al caso de movimiento');
	assert.match(pool.queries[0].sql, /^UPDATE productos SET precio = \$1/);
	assert.deepEqual(pool.queries[0].valores, [99, 'LAP-1']);
	assert.deepEqual(cache.borradas, ['producto:LAP-1']);
});

test('ACTUALIZAR_PRODUCTO de un sku inexistente falla para que el mensaje vaya a la DLQ', async () => {
	const pool = crearPoolFalso(() => ({ rows: [], rowCount: 0 }));
	const { actualizarProducto } = crearHandlers({ pool, cache: null, log: logSilencioso });
	await assert.rejects(actualizarProducto({ sku: 'NOPE', precio: 1 }), /no encontrado/);
});

test('MOVIMIENTO_INVENTARIO bloquea la fila, actualiza, registra historial, hace COMMIT e invalida cache', async () => {
	const pool = crearPoolFalso((sql) => (sql.startsWith('SELECT') ? { rows: [{ id: 7, stock: 10 }] } : { rows: [] }));
	const cache = crearCacheFalso();
	const { procesarMovimiento } = crearHandlers({ pool, cache, log: logSilencioso });

	const res = await procesarMovimiento({ sku: 'LAP-1', cantidad: 3, tipo_movimiento: 'SALIDA', motivo: 'venta', usuario_id: 1 });

	assert.equal(res.nuevoStock, 7);
	const sqls = pool.queries.map((q) => q.sql.trim().split(/\s+/).slice(0, 2).join(' '));
	assert.deepEqual(sqls, ['BEGIN', 'SELECT id,', 'UPDATE productos', 'INSERT INTO', 'COMMIT']);
	assert.match(pool.queries[1].sql, /FOR UPDATE$/);
	assert.match(pool.queries[2].sql, /SET stock = \$1, actualizado_en/);
	assert.deepEqual(pool.queries[2].valores, [7, 7]);
	assert.deepEqual(pool.queries[3].valores, [7, 1, 'SALIDA', 3, 7, 'venta']);
	assert.ok(pool.client.liberado);
	assert.deepEqual(cache.borradas, ['producto:LAP-1']);
});

test('MOVIMIENTO_INVENTARIO con stock insuficiente hace ROLLBACK y no toca el cache', async () => {
	const pool = crearPoolFalso((sql) => (sql.startsWith('SELECT') ? { rows: [{ id: 7, stock: 2 }] } : { rows: [] }));
	const cache = crearCacheFalso();
	const { procesarMovimiento } = crearHandlers({ pool, cache, log: logSilencioso });

	await assert.rejects(
		procesarMovimiento({ sku: 'LAP-1', cantidad: 3, tipo_movimiento: 'SALIDA', usuario_id: 1 }),
		/Stock insuficiente/
	);
	assert.equal(pool.queries.at(-1).sql, 'ROLLBACK');
	assert.ok(pool.client.liberado);
	assert.deepEqual(cache.borradas, []);
});

test('MOVIMIENTO_INVENTARIO valida cantidad, tipo y usuario antes de abrir la transaccion', async () => {
	const pool = crearPoolFalso();
	const { procesarMovimiento } = crearHandlers({ pool, cache: null, log: logSilencioso });
	const base = { sku: 'A', cantidad: 1, tipo_movimiento: 'ENTRADA', usuario_id: 1 };

	await assert.rejects(procesarMovimiento({ ...base, cantidad: '3' }), /entero positivo/);
	await assert.rejects(procesarMovimiento({ ...base, cantidad: -5 }), /entero positivo/);
	await assert.rejects(procesarMovimiento({ ...base, tipo_movimiento: 'ROBO' }), /invalido/);
	await assert.rejects(procesarMovimiento({ ...base, usuario_id: undefined }), /usuario_id/);
	assert.equal(pool.queries.length, 0);
});

test('un fallo de redis al invalidar no hace fallar el mensaje (la escritura ya se hizo)', async () => {
	const pool = crearPoolFalso(() => ({ rows: [{}], rowCount: 1 }));
	const cache = { del: async () => { throw new Error('redis caido'); } };
	const { actualizarProducto } = crearHandlers({ pool, cache, log: logSilencioso });
	await assert.doesNotReject(actualizarProducto({ sku: 'A', nombre: 'B' }));
});

test('CREAR_PRODUCTO genera un sku y lo regenera si choca con uno existente', async () => {
	let inserts = 0;
	const pool = crearPoolFalso(() => {
		inserts++;
		if (inserts === 1) throw Object.assign(new Error('duplicate'), { code: '23505' });
		return { rows: [], rowCount: 1 };
	});
	const { crearProducto } = crearHandlers({ pool, cache: null, log: logSilencioso });

	const { sku } = await crearProducto({ nombre: 'laptop', precio: 10, stock: 1 });

	assert.equal(inserts, 2);
	assert.match(sku, /^LAP-\d+$/);
});

test('CREAR_PRODUCTO con sku del cliente duplicado falla sin reintentar', async () => {
	const pool = crearPoolFalso(() => { throw Object.assign(new Error('duplicate'), { code: '23505' }); });
	const { crearProducto } = crearHandlers({ pool, cache: null, log: logSilencioso });
	await assert.rejects(crearProducto({ sku: 'X-1', nombre: 'x', precio: 1 }), /duplicate/);
	assert.equal(pool.queries.length, 1);
});

test('un Body que no es JSON lanza error (el mensaje se queda en la cola rumbo a la DLQ)', async () => {
	const { procesarMensaje } = crearHandlers({ pool: crearPoolFalso(), cache: null, log: logSilencioso });
	await assert.rejects(procesarMensaje('no-json'));
});
