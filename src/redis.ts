import { Redis } from 'ioredis';
import { config } from './config.js';

let client: Redis | undefined;
export function redis(): Redis {
  if (!client) {
    client = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, enableReadyCheck: false, connectTimeout: 5_000 });
    client.on('error', (err) => console.error('redis error', err.message));
  }
  return client;
}

export async function closeRedis() {
  await client?.quit();
  client = undefined;
}
