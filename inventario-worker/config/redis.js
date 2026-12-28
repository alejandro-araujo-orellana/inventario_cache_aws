const { createClient } = require('redis');

// el worker solo usa redis para borrar las llaves producto:<sku> despues de escribir.
// es opcional: sin REDIS_URL el worker funciona igual, pero el cache de la API queda viejo hasta su TTL.
const redisClient = process.env.REDIS_URL ? createClient({ url: process.env.REDIS_URL }) : null;

if (redisClient) {
	redisClient.on('error', (err) => console.log('error en redis: ', err.message));
}

module.exports = { redisClient };
