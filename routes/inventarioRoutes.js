const express = require('express');
const router = express.Router();
const { registrarMovimiento } = require('../controllers/inventarioController');
const { verificarToken } = require('../middlewares/authMiddleware');
const { validar, validarMovimiento } = require('../middlewares/validaciones');

// Protegemos la ruta: solo alguien logueado (con Token) puede mover inventario
router.post('/movimiento', verificarToken, validar(validarMovimiento), registrarMovimiento);

module.exports = router;
