import pg from 'pg';
import { attachDatabasePool } from '@vercel/functions';
import { config } from './config.js';

pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export type Row = Record<string, any>;
export type Tx = { query: <T extends Row = Row>(sql: string, params?: unknown[]) => Promise<T[]> };

let pool: pg.Pool | undefined;
function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 10,
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: 15_000,
    });
    pool.on('error', (err) => console.error('idle postgres client failed', err.message));
    if (process.env.VERCEL) attachDatabasePool(pool);
  }
  return pool;
}

export async function query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await getPool().query(sql, params)).rows as T[];
}

/** Runs fn in one transaction, retrying if Postgres aborts it for a deadlock or serialization failure. */
export async function tx<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await getPool().connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await fn({ query: async (sql, params = []) => (await client.query(sql, params)).rows as any });
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch((e) => { broken = e; });
      if ((err?.code === '40P01' || err?.code === '40001') && attempt < 4) continue;
      throw err;
    } finally {
      client.release(broken);
    }
  }
}

export async function closeDb() {
  await pool?.end();
  pool = undefined;
}
