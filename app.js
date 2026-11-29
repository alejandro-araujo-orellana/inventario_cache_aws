// Definicion de la app de express, separada de index.js para poder probarla sin levantar el servidor
const express = require('express');
const {readPool, redisClient} = require('./config/db');

const app = express();
app.use(express.json()); // Middleware para poder leer JSON en el body

app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api/productos', require('./routes/productoRoutes'));
app.use('/api/inventario', require('./routes/inventarioRoutes'));

// Ruta de prueba (Ping), tambien la usa el health check del ALB
app.get('/ping', async (req, res) => {
  try {
    // Probamos leer la fecha actual desde Postgres
    const pgRes = await readPool.query('SELECT NOW()');

    // Probamos escribir y leer en Redis
    await redisClient.set('prueba_cache', '¡Redis está vivo!');
    const redisRes = await redisClient.get('prueba_cache');

    res.json({
      mensaje: '¡Todo el stack está funcionando!',
      postgres_db: pgRes.rows[0].now,
      redis_cache: redisRes
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error conectando a las bases de datos' });
  }
});

module.exports = app;
