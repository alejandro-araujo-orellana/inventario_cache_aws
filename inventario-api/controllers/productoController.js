const {readPool,redisClient} = require('../config/db');
const {enviarACola} = require('../services/sqsService');

const LIMITE_DEFAULT = 20;
const LIMITE_MAX = 100;

// GET /api/productos?cursor=X&limit=Y  -> paginacion por cursor sobre la replica de lectura
const listarProductos = async (req,res) => {
	const cursor = req.query.cursor !== undefined ? Number(req.query.cursor) : null;
	const limit = req.query.limit !== undefined ? Number(req.query.limit) : LIMITE_DEFAULT;
	if (cursor !== null && (!Number.isInteger(cursor) || cursor <= 0)) {
		return res.status(400).json({error:'cursor debe ser un entero positivo'});
	}
	if (!Number.isInteger(limit) || limit < 1 || limit > LIMITE_MAX) {
		return res.status(400).json({error:`limit debe ser un entero entre 1 y ${LIMITE_MAX}`});
	}
	try{
		//maneja en caso de que si tenga un cursor a donde ir o si no, agarra los ultimos
		const {rows} = cursor
			? await readPool.query('SELECT * FROM productos WHERE id < $1 ORDER BY id DESC LIMIT $2', [cursor, limit])
			: await readPool.query('SELECT * FROM productos ORDER BY id DESC LIMIT $1', [limit]);
		//si llegaron tantas filas como se pidieron, muy probablemente haya mas datos despues
		const hayMas = rows.length === limit;
		//el nuevo cursor es el id del ultimo elemento de la tanda
		const siguienteCursor = hayMas ? rows[rows.length - 1].id : null;
		res.json({
			datos: rows,
			meta: {
				hay_mas: hayMas,
				siguiente_cursor: siguienteCursor
			}
		});
	}catch(error){
		console.error('Error en la base de datos:',error);
		res.status(500).json({error:'Error interno del servidor'});
	}
};

// GET /api/productos/:sku  -> cache-aside con redis (TTL 1 hora); el worker borra la llave al escribir
const getProductoBySku = async (req,res) => {
	const {sku} = req.params;
	try{
		const productoCacheado = await redisClient.get(`producto:${sku}`);
		if(productoCacheado){
			console.log('Hit en cache, resp rapida');
			return res.json(JSON.parse(productoCacheado));
		}
		console.log('Miss en cache, consultando la replica');
		const result = await readPool.query('SELECT * FROM productos WHERE sku = $1', [sku]);
		if(result.rows.length === 0){
			return res.status(404).json({error:'producto no encontrado'});
		}
		const producto = result.rows[0];
		await redisClient.setEx(`producto:${sku}`, 3600, JSON.stringify(producto));
		res.json(producto);
	}catch(error){
		console.error(error);
		res.status(500).json({error: 'error del servidor'});
	}
};

const crearProducto = async (req,res) => {
	try{
		const {sku, nombre, precio, stock, descripcion} = req.body;
		await enviarACola('CREAR_PRODUCTO', {sku, nombre, precio, stock, descripcion});
		res.status(202).json({mensaje:'producto encolado'});
	}catch(error){
		res.status(500).json({error:'error al encolar el producto'});
	}
};

const actualizarProducto = async (req, res) => {
	try{
		const payload = {sku: req.params.sku, ...req.body};
		await enviarACola('ACTUALIZAR_PRODUCTO', payload);
		res.status(202).json({mensaje:'Actualizacion encolada'});
	}catch(error){
		res.status(500).json({error:'Error al encolar la actualizacion'});
	}
};
module.exports = {listarProductos, getProductoBySku, crearProducto, actualizarProducto};
