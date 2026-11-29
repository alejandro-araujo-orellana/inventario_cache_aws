//Worker: index.js
require('dotenv').config();
const { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } = require('@aws-sdk/client-sqs');
const { writePool } = require('./config/db');
const { redisClient } = require('./config/redis');
const { crearHandlers } = require('./handlers');

const sqsClient = new SQSClient({ region: process.env.AWS_REGION });
const { procesarMensaje } = crearHandlers({ pool: writePool, cache: redisClient });

const ESPERA_TRAS_ERROR_MS = 5000;
let detener = false;

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function procesarCola() {
	while (!detener) {
		let Messages;
		try {
			({ Messages } = await sqsClient.send(new ReceiveMessageCommand({
				QueueUrl: process.env.SQS_QUEUE_URL,
				MaxNumberOfMessages: 10,
				WaitTimeSeconds: 5
			})));
		} catch (error) {
			// un error de red o de permisos con SQS no debe tumbar el proceso
			console.error('(!) Error al leer la cola SQS:', error.message);
			await esperar(ESPERA_TRAS_ERROR_MS);
			continue;
		}

		for (const mensaje of Messages || []) {
			try {
				await procesarMensaje(mensaje.Body);
			} catch (error) {
				// no se borra: SQS lo reintenta y al tercer fallo lo manda a inventario-dlq-queue
				console.error(`(x) Fallo el mensaje ${mensaje.MessageId}, se reintentara:`, error.message);
				continue;
			}
			try {
				await sqsClient.send(new DeleteMessageCommand({
					QueueUrl: process.env.SQS_QUEUE_URL,
					ReceiptHandle: mensaje.ReceiptHandle
				}));
			} catch (error) {
				console.error(`(!) No se pudo borrar el mensaje ${mensaje.MessageId}:`, error.message);
			}
		}
	}
}

const apagar = (senal) => {
	console.log(`${senal} recibido, terminando despues del lote actual...`);
	detener = true;
};
process.on('SIGTERM', () => apagar('SIGTERM'));
process.on('SIGINT', () => apagar('SIGINT'));

const iniciar = async () => {
	if (redisClient) {
		try {
			await redisClient.connect();
			console.log('Conectado a Redis, se invalidara el cache tras cada escritura');
		} catch (error) {
			console.error('(!) Redis no disponible, el cache no se invalidara:', error.message);
		}
	} else {
		console.warn('(!) REDIS_URL no definido, el cache no se invalidara');
	}
	console.log('Worker escuchando la cola', process.env.SQS_QUEUE_URL);
	await procesarCola();
	await writePool.end();
	if (redisClient?.isOpen) await redisClient.quit();
	console.log('Worker detenido');
};

iniciar();
