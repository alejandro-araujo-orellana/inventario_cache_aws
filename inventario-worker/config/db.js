const {Pool} = require('pg');

// RDS exige SSL; un postgres local en docker normalmente no lo soporta, por eso DB_SSL=false lo apaga
const ssl = process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false };

const writePool = new Pool({
	user: process.env.DB_USER,
	password: process.env.DB_PASSWORD,
	host: process.env.DB_HOST,
	database: process.env.DB_NAME,
	port: process.env.DB_PORT || 5432,
	ssl
});

module.exports = {writePool}
