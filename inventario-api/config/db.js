const {Pool} = require('pg');
const {createClient} = require('redis');

// RDS exige SSL; un postgres local en docker normalmente no lo soporta, por eso DB_SSL=false lo apaga
const ssl = process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false };

const credencialesComunes = {
	user: process.env.DB_USER,
	password: process.env.DB_PASSWORD,
	database: process.env.DB_NAME,
	port: process.env.DB_PORT || 5432,
	ssl
};

// primaria de RDS: solo para escrituras que hace la API directamente (registro de usuarios)
const writePool = new Pool({
	...credencialesComunes,
	host: process.env.DB_WRITE_HOST
});

// replica de lectura de RDS: todas las consultas GET y el login
const readPool = new Pool({
	...credencialesComunes,
	host: process.env.DB_READ_HOST
});


const redisClient = createClient({
	url: process.env.REDIS_URL
});

redisClient.on('error', (err) => console.log('error en redis: ',err));
module.exports = {writePool, readPool, redisClient};
