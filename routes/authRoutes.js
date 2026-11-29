const express = require('express');
const router = express.Router();
const {registro, login} = require('../controllers/authController');
const {tokenOpcional} = require('../middlewares/authMiddleware');

// el token es opcional en el registro: solo hace falta (de admin) para crear usuarios que no sean cajeros
router.post('/registro', tokenOpcional, registro);
router.post('/login', login);
module.exports = router;
