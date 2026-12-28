const {enviarACola} = require('../services/sqsService');

// POST /api/inventario/movimiento -> se encola; el worker hace la transaccion (BEGIN/COMMIT/ROLLBACK),
// escribe el historial e invalida el cache del producto
const registrarMovimiento = async (req,res) => {
	const {sku, cantidad, tipo_movimiento, motivo} = req.body;
	// el usuario sale del token, no del body: nadie puede registrar movimientos a nombre de otro
	const payload = {sku, cantidad, tipo_movimiento, motivo, usuario_id: req.usuario.id};
	try{
		await enviarACola('MOVIMIENTO_INVENTARIO', payload);
		res.status(202).json({mensaje:'Inventario encolado'});
	}catch(error){
		res.status(500).json({error:'Error al encolar la actualizacion de inventario'});
	}
};
module.exports = {registrarMovimiento};
