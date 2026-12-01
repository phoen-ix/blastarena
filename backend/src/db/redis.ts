// fleet-copy: reclaim@42aebf4 backend/src/db/redis.ts
import IORedis, { Redis } from 'ioredis';
import { getConfig } from '../config';
import { logger } from '../utils/logger';

let client: Redis | null = null;

export async function createRedisClient(): Promise<Redis> {
  if (client) return client;
  const config = getConfig();

  client = new IORedis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    lazyConnect: true,
    // ioredis defaults to retrying forever; keep it but log so the operator notices.
    retryStrategy: (times) => Math.min(2000, 200 * times),
    maxRetriesPerRequest: 3,
    // Fail a command after 1 s instead of letting it wait in the offline queue until the
    // queue is flushed (every few reconnect attempts, i.e. several seconds): callers then
    // answer with an error promptly during a Redis outage.
    commandTimeout: 1000,
  });

  client.on('error', (err) => {
    logger.error({ err }, 'Redis error');
  });
  client.on('connect', () => {
    logger.info('Redis connection established');
  });

  let attempts = 10;
  while (attempts > 0) {
    try {
      await client.connect();
      await client.ping();
      return client;
    } catch (err) {
      attempts--;
      if (attempts === 0) throw err;
      logger.warn(`Redis connection failed, retrying... (${attempts} attempts left)`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  return client;
}

export function getRedis(): Redis {
  if (!client) {
    throw new Error('Redis client not initialized. Call createRedisClient() first.');
  }
  return client;
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  await client.quit();
  client = null;
}
