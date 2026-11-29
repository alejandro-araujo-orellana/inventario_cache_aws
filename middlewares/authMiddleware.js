const jwt = require('jsonwebtoken');

// ids de la tabla roles (ver backup.sql)
const ROLES = { ADMIN: 1, CAJERO: 2 };

// devuelve el usuario del token "Bearer <jwt>" o null si no hay token; lanza si el token es invalido
const leerToken = (req) => {
	const authHeader = req.headers['authorization'];
	const token = authHeader && authHeader.split(' ')[1];
	if (!token) return null;
	return jwt.verify(token, process.env.JWT_SECRET);
};

const verificarToken = (req,res,next) => {
	let usuario;
	try {
		usuario = leerToken(req);
	} catch (err) {
		return res.status(401).json({error:'Token invalido o expirado'});
	}
	if(!usuario){
		return res.status(403).json({error:'acceso denegado, no hay token'});
	}
	req.usuario = usuario;
	next();
};

// igual que verificarToken pero deja pasar peticiones sin token (req.usuario queda undefined)
const tokenOpcional = (req,res,next) => {
	try {
		req.usuario = leerToken(req) || undefined;
	} catch (err) {
		return res.status(401).json({error:'Token invalido o expirado'});
	}
	next();
};

// usar despues de verificarToken
const soloAdmin = (req,res,next) => {
	if(req.usuario?.rol_id !== ROLES.ADMIN){
		return res.status(403).json({error:'se requiere rol de administrador'});
	}
	next();
};

module.exports = {verificarToken, tokenOpcional, soloAdmin, ROLES};
