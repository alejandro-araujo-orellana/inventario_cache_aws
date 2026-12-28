require('dotenv').config();

// sin estas variables la API no puede funcionar (o firmaria tokens con un secreto adivinable), asi que no arranca
const REQUERIDAS = ['JWT_SECRET', 'DB_WRITE_HOST', 'DB_READ_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'REDIS_URL', 'SQS_QUEUE_URL', 'AWS_REGION'];
const faltantes = REQUERIDAS.filter((nombre) => !process.env[nombre]);
if (faltantes.length > 0) {
  console.error(`❌ Faltan variables de entorno: ${faltantes.join(', ')}`);
  process.exit(1);
}

const app = require('./app');
const {redisClient} = require('./config/db');

const PORT = process.env.PORT || 3000;

// Iniciar servicios
const iniciarServidor = async () => {
  try {
    await redisClient.connect();
    console.log('✅ Conectado a Redis Exitosamente');

    app.listen(PORT, () => {
      console.log(`🚀 Servidor de la API corriendo en http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error('❌ Error al iniciar el servidor:', error);
    process.exit(1);
  }
};

iniciarServidor();
