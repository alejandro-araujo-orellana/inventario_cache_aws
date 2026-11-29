const express = require('express');
const router = express.Router();
const {listarProductos,getProductoBySku,crearProducto,actualizarProducto} = require('../controllers/productoController');
const {verificarToken, soloAdmin} = require('../middlewares/authMiddleware');
const {validar, validarCrearProducto, validarActualizarProducto} = require('../middlewares/validaciones');

router.get('/',verificarToken,listarProductos);
router.get('/:sku',verificarToken,getProductoBySku);
router.post('/',verificarToken,soloAdmin,validar(validarCrearProducto),crearProducto);
router.put('/:sku',verificarToken,soloAdmin,validar(validarActualizarProducto),actualizarProducto);
module.exports = router;
