const redis = require('redis');

// Redis client configuration
let redisClient = null;

/**
 * Initialize Redis connection
 */
const initRedis = async () => {
  // Check if Redis is explicitly disabled
  if (process.env.REDIS_ENABLED === 'false') {
    console.log('ℹ️  Redis is disabled (REDIS_ENABLED=false)');
    return null;
  }

  try {
    // Create Redis client
    redisClient = redis.createClient({
      url: process.env.REDIS_URL || 'redis://localhost:6379',
      socket: {
        connectTimeout: 5000, // 5 second connection timeout
        reconnectStrategy: (retries) => {
          // Only try 3 times, then give up silently
          if (retries > 3) {
            return false; // Stop reconnecting
          }
          // Exponential backoff: 1s, 2s, 4s
          return Math.min(retries * 1000, 4000);
        }
      }
    });

    // Error handling - only log first error, then be silent
    let errorLogged = false;
    redisClient.on('error', (err) => {
      if (!errorLogged && err.code !== 'ECONNREFUSED') {
        // Only log non-connection errors (connection refused is expected if Redis isn't running)
        console.error('❌ Redis Client Error:', err.message);
        errorLogged = true;
      }
    });

    redisClient.on('connect', () => {
      console.log('🔄 Redis: Connecting...');
    });

    redisClient.on('ready', () => {
      console.log('✅ Redis: Connected and ready');
    });

    // Connect to Redis with timeout
    await Promise.race([
      redisClient.connect(),
      new Promise((_, reject) => 
        setTimeout(() => reject(new Error('Connection timeout')), 5000)
      )
    ]);

    return redisClient;
  } catch (error) {
    // Only show message if Redis URL is explicitly set (user expects it to work)
    if (process.env.REDIS_URL) {
      console.log('⚠️  Redis connection failed (REDIS_URL set but Redis unavailable)');
      console.log('   Continuing without Redis (using in-memory fallback)');
    } else {
      // Silent fallback if Redis URL not set (Redis is optional)
      console.log('ℹ️  Redis not available (optional - using in-memory fallback)');
    }
    redisClient = null;
    return null;
  }
};

/**
 * Get Redis client instance
 */
const getRedisClient = () => {
  return redisClient;
};

/**
 * Check if Redis is available
 */
const isRedisAvailable = () => {
  return redisClient !== null && redisClient.isReady;
};

/**
 * Set a key-value pair with expiration (in seconds)
 */
const setWithExpiry = async (key, value, expirySeconds = 3600) => {
  if (!isRedisAvailable()) {
    return false;
  }

  try {
    await redisClient.setEx(key, expirySeconds, JSON.stringify(value));
    return true;
  } catch (error) {
    console.error('Redis SET error:', error);
    return false;
  }
};

/**
 * Get value by key
 */
const get = async (key) => {
  if (!isRedisAvailable()) {
    return null;
  }

  try {
    const value = await redisClient.get(key);
    return value ? JSON.parse(value) : null;
  } catch (error) {
    console.error('Redis GET error:', error);
    return null;
  }
};

/**
 * Check if key exists
 */
const exists = async (key) => {
  if (!isRedisAvailable()) {
    return false;
  }

  try {
    const result = await redisClient.exists(key);
    return result === 1;
  } catch (error) {
    console.error('Redis EXISTS error:', error);
    return false;
  }
};

/**
 * Delete a key
 */
const del = async (key) => {
  if (!isRedisAvailable()) {
    return false;
  }

  try {
    await redisClient.del(key);
    return true;
  } catch (error) {
    console.error('Redis DEL error:', error);
    return false;
  }
};

/**
 * Set a key if it doesn't exist (atomic operation)
 * Returns true if key was set, false if it already exists
 */
const setIfNotExists = async (key, value, expirySeconds = 3600) => {
  if (!isRedisAvailable()) {
    return false;
  }

  try {
    const result = await redisClient.setNX(key, JSON.stringify(value));
    if (result) {
      await redisClient.expire(key, expirySeconds);
    }
    return result;
  } catch (error) {
    console.error('Redis SETNX error:', error);
    return false;
  }
};

/**
 * Close Redis connection
 */
const closeRedis = async () => {
  if (redisClient) {
    try {
      await redisClient.quit();
      console.log('✅ Redis: Connection closed');
    } catch (error) {
      console.error('❌ Redis: Error closing connection:', error);
    }
  }
};

module.exports = {
  initRedis,
  getRedisClient,
  isRedisAvailable,
  setWithExpiry,
  get,
  exists,
  del,
  setIfNotExists,
  closeRedis
};

