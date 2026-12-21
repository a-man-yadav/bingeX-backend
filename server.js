const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '.env') });

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');

const connectDB = require('./db/db');
const { connectRedis, redis } = require('./db/redis');
const { isTrustedOrigin, csrfProtection } = require('./middlewares/csrf.middleware');
const { AppError, notFoundHandler, errorHandler } = require('./middlewares/error.middleware');
const authRoutes = require('./routes/auth.routes');
const tmdbRoutes = require('./routes/tmdb.routes');
const userRoutes = require('./routes/user.routes');
const watchedRoutes = require('./routes/watched.routes');
const watchlistRoutes = require('./routes/watchlist.routes');
const playlistRoutes = require('./routes/playlist.routes');
const aiRoutes = require('./routes/ai.routes');
const { ensureGenresLoaded } = require('./services/tmdb.service');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;

// Middleware
app.use(helmet());
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || isTrustedOrigin(origin)) {
        return callback(null, true);
      }
      return callback(new AppError('Origin not allowed by CORS', 403));
    },
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
    exposedHeaders: ['X-CSRF-Token'],
  })
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(morgan('dev'));
app.use('/api', csrfProtection);

// Health check routes (Render probes `/` and monitors can ping `/api/health`)
app.get('/', (req, res) => {
  res.status(200).json({ status: 'ok', service: 'bingex-backend' });
});

app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
    mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'connecting',
    redis: redis.status,
  });
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/tmdb', tmdbRoutes);
app.use('/api/user', userRoutes);
app.use('/api/watched', watchedRoutes);
app.use('/api/watchlist', watchlistRoutes);
app.use('/api/playlists', playlistRoutes);
app.use('/api/ai', aiRoutes);

// Centralized 404 & Error Handling
app.use('/api', notFoundHandler);
app.use(errorHandler);


// Start server after database and Redis connections succeed
const startServer = async () => {
  await connectDB();
  await connectRedis();
  await ensureGenresLoaded().catch((err) => {
    console.error(`Genre sync warning: ${err.message}`);
  });
  app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
  });
};

if (require.main === module) {
  startServer();
}

module.exports = app;
