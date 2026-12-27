import type { MiddlewareHandler } from 'hono';
import { forbidden, unauthorized } from '../errors.js';
import { readToken, type Actor, type Role } from './tokens.js';

export type Env = { Variables: { actor: Actor } };

/** Verifies the bearer token without touching the database, so pings stay cheap. */
export function requireRole(...roles: Role[]): MiddlewareHandler<Env> {
  return async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    let token = /^Bearer\s+(.+)$/i.exec(header)?.[1];
    // Browsers cannot set headers on EventSource, so the stream alone accepts a query token.
    if (!token && c.req.path.endsWith('/track')) token = c.req.query('token');
    const actor = token ? await readToken(token) : null;
    if (!actor) throw unauthorized();
    if (roles.length && !roles.includes(actor.role)) throw forbidden(`This action requires role: ${roles.join(' or ')}`);
    c.set('actor', actor);
    await next();
  };
}
