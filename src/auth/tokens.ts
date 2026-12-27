import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { sign, verify } from 'hono/jwt';
import { config } from '../config.js';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export type Actor = { id: string; role: Role };

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export function issueToken(actor: Actor): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return sign({ sub: actor.id, role: actor.role, iat: now, exp: now + 24 * 3600 }, config.jwtSecret, 'HS256');
}

export async function readToken(token: string): Promise<Actor | null> {
  try {
    const p = await verify(token, config.jwtSecret, 'HS256');
    if (typeof p.sub !== 'string' || !ROLES.includes(p.role as Role)) return null;
    return { id: p.sub, role: p.role as Role };
  } catch {
    return null;
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  return timingSafeEqual(await scrypt(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}
