const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const {readPool, writePool} = require('../config/db');
const {ROLES} = require('../middlewares/authMiddleware');

// POST /api/auth/registro
// cualquiera puede registrarse como cajero; para crear un usuario con otro rol hace falta un token de admin
// (el primer admin viene en los datos semilla de backup.sql)
const registro = async (req,res) => {
	const {email, password} = req.body || {};
	if(!email || !password){
		return res.status(400).json({
			error: 'Faltan campos obligatorios, debe tener email y password'
		});
	}
	const rol_id = req.body.rol_id ?? ROLES.CAJERO;
	if(rol_id !== ROLES.CAJERO && req.usuario?.rol_id !== ROLES.ADMIN){
		return res.status(403).json({error:'solo un administrador puede crear usuarios con ese rol'});
	}
	try{
		const saltRounds = 10;
		const passwordHash = await bcrypt.hash(password,saltRounds);
		const result = await writePool.query(
			'INSERT INTO usuarios (email,password_hash,rol_id) VALUES ($1,$2,$3) RETURNING id, email, rol_id',
			[email,passwordHash,rol_id]
		);
		res.status(201).json({
			mensaje:'Usuario creado',
			usuario:result.rows[0]
		});
	}catch(error){
		console.error(error);
		//el error 23505 en postgres significa Violacion de llave unica.
		if(error.code === '23505'){
			return res.status(409).json({error:'el email ya esta registrado'});
		}
		//23503: llave foranea, el rol_id no existe en la tabla roles
		if(error.code === '23503'){
			return res.status(400).json({error:'rol_id no existe'});
		}
		res.status(500).json({error: 'error interno del servidor al registro de usuario'})
	}
};

// POST /api/auth/login
const login = async (req,res) => {
	const {email,password} = req.body || {};
	if(!email || !password){
		return res.status(400).json({error:'Faltan campos obligatorios, debe tener email y password'});
	}
	try{
		const result = await readPool.query('SELECT * FROM usuarios WHERE email = $1', [email]);
		if(result.rows.length === 0){
			return res.status(401).json({error:'Credenciales invalidas'});
		}
		const usuario = result.rows[0];
		const passwordValida = await bcrypt.compare(password,usuario.password_hash);
		if(!passwordValida){
			return res.status(401).json({error:'Credenciales invalidas'});
		}
		const token = jwt.sign(
			{id: usuario.id, rol_id: usuario.rol_id},
			process.env.JWT_SECRET,
			{expiresIn: '2h'}
		);
		res.json({mensaje: 'Login exitoso',token});
	}catch(error){
		console.error(error);
		res.status(500).json({error:'Error en el servidor'});
	}
};
module.exports = {registro, login};
