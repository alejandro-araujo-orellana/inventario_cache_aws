// Pruebas HTTP de la API con postgres, redis y SQS reemplazados por dobles en memoria.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'secreto-de-pruebas';

// --- dobles: se inyectan en require.cache antes de cargar la app ---
const encolados = [];
const consultas = [];
let respuestaDb = { rows: [] };
const cache = new Map();

const fakePool = { query: async (sql, valores) => { consultas.push({ sql, valores }); return respuestaDb; } };
const fakeDb = {
	readPool: fakePool,
	writePool: fakePool,
	redisClient: {
		get: async (k) => cache.get(k) ?? null,
		setEx: async (k, _ttl, v) => { cache.set(k, v); },
		set: async (k, v) => { cache.set(k, v); }
	}
};
const fakeSqs = { enviarACola: async (accion, payload) => { encolados.push({ accion, payload }); } };

const inyectar = (relativo, exports) => {
	const ruta = require.resolve(path.join(__dirname, '..', relativo));
	require.cache[ruta] = { id: ruta, filename: ruta, loaded: true, exports };
};
inyectar('config/db.js', fakeDb);
inyectar('services/sqsService.js', fakeSqs);

const app = require('../app');

let base;
let server;
test.before(async () => {
	server = app.listen(0);
	await new Promise((resolve) => server.once('listening', resolve));
	base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());
test.beforeEach(() => { encolados.length = 0; consultas.length = 0; respuestaDb = { rows: [] }; cache.clear(); });

const token = (payload) => jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '1h' });
const ADMIN = token({ id: 1, rol_id: 1 });
const CAJERO = token({ id: 5, rol_id: 2 });

const pedir = async (metodo, ruta, { body, tok } = {}) => {
	const headers = { 'Content-Type': 'application/json' };
	if (tok) headers.Authorization = `Bearer ${tok}`;
	const res = await fetch(base + ruta, { method: metodo, headers, body: body ? JSON.stringify(body) : undefined });
	return { status: res.status, body: await res.json() };
};

const productoValido = { nombre: 'Laptop', precio: 100, stock: 3 };

// --- autenticacion y roles ---

test('GET /api/productos exige token', async () => {
	assert.equal((await pedir('GET', '/api/productos')).status, 403);
	assert.equal((await pedir('GET', '/api/productos', { tok: 'basura' })).status, 401);
	assert.equal((await pedir('GET', '/api/productos', { tok: CAJERO })).status, 200);
});

test('crear y actualizar productos exige rol admin', async () => {
	assert.equal((await pedir('POST', '/api/productos', { body: productoValido, tok: CAJERO })).status, 403);
	assert.equal((await pedir('PUT', '/api/productos/LAP-1', { body: { precio: 1 }, tok: CAJERO })).status, 403);
	assert.equal(encolados.length, 0);

	const res = await pedir('POST', '/api/productos', { body: productoValido, tok: ADMIN });
	assert.equal(res.status, 202);
	assert.equal(encolados[0].accion, 'CREAR_PRODUCTO');
});

test('un token firmado con otro secreto se rechaza', async () => {
	const falso = jwt.sign({ id: 1, rol_id: 1 }, 'secreto_super_seguro');
	assert.equal((await pedir('GET', '/api/productos', { tok: falso })).status, 401);
});

test('registro publico solo crea cajeros; otro rol requiere token de admin', async () => {
	respuestaDb = { rows: [{ id: 9, email: 'a@b.c', rol_id: 2 }] };
	assert.equal((await pedir('POST', '/api/auth/registro', { body: { email: 'a@b.c', password: 'x' } })).status, 201);
	assert.equal(consultas.at(-1).valores[2], 2, 'sin rol_id se registra como cajero');

	assert.equal((await pedir('POST', '/api/auth/registro', { body: { email: 'a@b.c', password: 'x', rol_id: 1 } })).status, 403);
	assert.equal((await pedir('POST', '/api/auth/registro', { body: { email: 'a@b.c', password: 'x', rol_id: 1 }, tok: CAJERO })).status, 403);
	assert.equal((await pedir('POST', '/api/auth/registro', { body: { email: 'a@b.c', password: 'x', rol_id: 1 }, tok: ADMIN })).status, 201);
});

test('login sin body responde 400 en lugar de 500', async () => {
	const res = await fetch(base + '/api/auth/login', { method: 'POST' });
	assert.equal(res.status, 400);
});

// --- validacion y contrato con el worker ---

test('el movimiento toma usuario_id del token, no del body', async () => {
	const res = await pedir('POST', '/api/inventario/movimiento', {
		body: { sku: 'LAP-1', cantidad: 2, tipo_movimiento: 'SALIDA', motivo: 'venta', usuario_id: 999 },
		tok: CAJERO
	});
	assert.equal(res.status, 202);
	assert.deepEqual(encolados[0], {
		accion: 'MOVIMIENTO_INVENTARIO',
		payload: { sku: 'LAP-1', cantidad: 2, tipo_movimiento: 'SALIDA', motivo: 'venta', usuario_id: 5 }
	});
});

test('movimientos invalidos se rechazan con 400 y no se encolan', async () => {
	for (const body of [
		{ sku: 'A', cantidad: -1, tipo_movimiento: 'SALIDA' },
		{ sku: 'A', cantidad: '3', tipo_movimiento: 'SALIDA' },
		{ sku: 'A', cantidad: 1, tipo_movimiento: 'ROBO' },
		{ cantidad: 1, tipo_movimiento: 'ENTRADA' }
	]) {
		assert.equal((await pedir('POST', '/api/inventario/movimiento', { body, tok: CAJERO })).status, 400, JSON.stringify(body));
	}
	assert.equal(encolados.length, 0);
});

test('PUT encola {sku, ...campos} y rechaza stock o columnas desconocidas', async () => {
	assert.equal((await pedir('PUT', '/api/productos/LAP-1', { body: { stock: 50 }, tok: ADMIN })).status, 400);
	assert.equal((await pedir('PUT', '/api/productos/LAP-1', { body: { 'x; DROP TABLE productos': 1 }, tok: ADMIN })).status, 400);
	assert.equal((await pedir('PUT', '/api/productos/LAP-1', { body: {}, tok: ADMIN })).status, 400);
	assert.equal(encolados.length, 0);

	assert.equal((await pedir('PUT', '/api/productos/LAP-1', { body: { precio: 80 }, tok: ADMIN })).status, 202);
	assert.deepEqual(encolados[0], { accion: 'ACTUALIZAR_PRODUCTO', payload: { sku: 'LAP-1', precio: 80 } });
});

test('POST valida nombre y precio y solo encola los campos conocidos', async () => {
	assert.equal((await pedir('POST', '/api/productos', { body: { precio: 1 }, tok: ADMIN })).status, 400);
	assert.equal((await pedir('POST', '/api/productos', { body: { nombre: 'x', precio: -1 }, tok: ADMIN })).status, 400);
	await pedir('POST', '/api/productos', { body: { ...productoValido, extra: 'ignorar' }, tok: ADMIN });
	assert.deepEqual(Object.keys(encolados[0].payload).sort(), ['descripcion', 'nombre', 'precio', 'sku', 'stock']);
});

// --- lecturas ---

test('paginacion: valida limit/cursor y devuelve siguiente_cursor', async () => {
	assert.equal((await pedir('GET', '/api/productos?limit=abc', { tok: CAJERO })).status, 400);
	assert.equal((await pedir('GET', '/api/productos?limit=1000', { tok: CAJERO })).status, 400);
	assert.equal((await pedir('GET', '/api/productos?cursor=-3', { tok: CAJERO })).status, 400);

	respuestaDb = { rows: [{ id: 10 }, { id: 9 }] };
	const res = await pedir('GET', '/api/productos?limit=2&cursor=11', { tok: CAJERO });
	assert.deepEqual(res.body.meta, { hay_mas: true, siguiente_cursor: 9 });
	assert.deepEqual(consultas[0].valores, [11, 2]);
});

test('GET /:sku hace cache-aside: miss consulta la replica, hit sale de redis', async () => {
	respuestaDb = { rows: [{ id: 1, sku: 'LAP-1' }] };
	await pedir('GET', '/api/productos/LAP-1', { tok: CAJERO });
	assert.equal(consultas.length, 1);
	assert.ok(cache.has('producto:LAP-1'));

	const res = await pedir('GET', '/api/productos/LAP-1', { tok: CAJERO });
	assert.equal(res.body.sku, 'LAP-1');
	assert.equal(consultas.length, 1, 'el segundo GET no debe tocar la db');
});
