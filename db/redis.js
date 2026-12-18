const Redis = require('ioredis');

const rawUrl = process.env.REDISURL || process.env.REDIS_URL || '';
const redisUrl = rawUrl.replace(/^redis-cli\s+-u\s+/i, '').trim();

const redis = redisUrl
  ? new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 3 })
  : new Redis({ lazyConnect: true, maxRetriesPerRequest: 3 });

redis.on('error', (error) => {
  console.error(`Redis error: ${error.message}`);
});

const connectRedis = async () => {
  if (!redisUrl) {
    console.error('Redis connection error: REDISURL is not defined in .env');
    process.exit(1);
  }

  try {
    await redis.connect();
    console.log('Redis connected');
    return redis;
  } catch (error) {
    console.error(`Redis initial connection warning: ${error.message}`);
    return null;
  }
};

module.exports = {
  redis,
  connectRedis,
};
