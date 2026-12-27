import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { RedisMemoryServer } from 'redis-memory-server';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

/** Real Postgres and Redis binaries in a temp dir: no Docker needed. */
export async function startLocalServices() {
  const dir = await mkdtemp(join(tmpdir(), 'tomato-pg-'));
  const port = await freePort();
  const pg = new EmbeddedPostgres({
    databaseDir: dir, port, user: 'postgres', password: 'postgres', persistent: false,
    onLog: () => {}, onError: () => {},
  });
  await pg.initialise();
  await pg.start();
  const redis = new RedisMemoryServer();
  const redisUrl = `redis://${await redis.getHost()}:${await redis.getPort()}`;
  return {
    databaseUrl: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    redisUrl,
    stop: async () => {
      await pg.stop();
      await redis.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
