import { readFile } from 'node:fs/promises';
import { hashPassword } from './auth/tokens.js';
import { query } from './db.js';

/** Applies the schema and, if configured, ensures the bootstrap admin exists. */
export async function migrate() {
  await query(await readFile(new URL('../sql/schema.sql', import.meta.url), 'utf8'));
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    await query(
      `INSERT INTO actors (id, role, name, email, password_hash) VALUES ('admin', 'admin', 'Admin', $1, $2)
       ON CONFLICT (id) DO UPDATE SET email = excluded.email, password_hash = excluded.password_hash`,
      [ADMIN_EMAIL.trim().toLowerCase(), await hashPassword(ADMIN_PASSWORD)]);
  }
}
