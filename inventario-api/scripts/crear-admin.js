// Crea (o reactiva con nueva contrasenia) un usuario admin. Es la unica forma de tener el primer admin,
// porque el registro publico solo crea cajeros.
//
//   ADMIN_EMAIL=jefe@empresa.com ADMIN_PASSWORD='...' npm run crear-admin
//
// Usa el .env de la API (DB_WRITE_HOST, DB_USER, ...). En AWS se corre desde una instancia de la API,
// porque RDS no es accesible desde internet.
require('dotenv').config();
const bcrypt = require('bcrypt');
const {writePool} = require('../config/db');
const {ROLES} = require('../middlewares/authMiddleware');

const main = async () => {
	const email = process.env.ADMIN_EMAIL;
	const password = process.env.ADMIN_PASSWORD;
	if (!email || !password) {
		console.error('Uso: ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run crear-admin');
		process.exit(1);
	}
	if (password.length < 12) {
		console.error('La contrasenia del admin debe tener al menos 12 caracteres');
		process.exit(1);
	}
	const passwordHash = await bcrypt.hash(password, 10);
	const {rows} = await writePool.query(
		`INSERT INTO usuarios (email, password_hash, rol_id) VALUES ($1, $2, $3)
		 ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, rol_id = EXCLUDED.rol_id, activo = true
		 RETURNING id, email, rol_id`,
		[email, passwordHash, ROLES.ADMIN]
	);
	console.log('Admin listo:', rows[0]);
};

main()
	.catch((error) => { console.error('No se pudo crear el admin:', error.message); process.exitCode = 1; })
	.finally(() => writePool.end());
