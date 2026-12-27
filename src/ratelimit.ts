import type { Context, MiddlewareHandler } from 'hono';
import { ApiError } from './errors.js';
import { redis } from './redis.js';

type Rule = { name: string; limit: number; windowSec: number; shared: boolean };

const HIT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('PTTL', KEYS[1])}`;

// High-volume routes are counted per instance: a Redis command per request would cost more than it protects.
const local = new Map<string, { n: number; resetAt: number }>();
function hitLocal(key: string, windowMs: number): [number, number] {
  const now = Date.now();
  if (local.size > 10_000) for (const [k, v] of local) if (v.resetAt <= now) local.delete(k);
  let entry = local.get(key);
  if (!entry || entry.resetAt <= now) local.set(key, (entry = { n: 0, resetAt: now + windowMs }));
  return [++entry.n, entry.resetAt - now];
}

export function clientIp(c: Context): string {
  return c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local';
}

/** Callers are told apart by their token's signature, or by IP when they have none. */
const caller = (c: Context) => c.req.header('authorization')?.slice(-43) ?? clientIp(c);

export function rateLimit(rule: Rule, keyOf: (c: Context) => string = caller): MiddlewareHandler {
  return async (c, next) => {
    const key = `rl:${rule.name}:${keyOf(c)}`;
    const windowMs = rule.windowSec * 1000;
    const [count, ttl] = rule.shared
      ? await (redis().eval(HIT, 1, key, windowMs) as Promise<[number, number]>).catch(() => hitLocal(key, windowMs))
      : hitLocal(key, windowMs);
    c.header('X-RateLimit-Limit', String(rule.limit));
    c.header('X-RateLimit-Remaining', String(Math.max(0, rule.limit - count)));
    if (count > rule.limit) {
      const retry = Math.max(1, Math.ceil(ttl / 1000));
      c.header('Retry-After', String(retry));
      throw new ApiError(429, 'RATE_LIMITED', `Too many requests. Try again in ${retry} s`, { retry_after: retry });
    }
    await next();
  };
}

export const limits = {
  /** Protects the free Gemini quota. */
  support: { name: 'support', limit: 30, windowSec: 60, shared: true },
  /** Slows password guessing. Counted per IP. */
  login: { name: 'login', limit: 20, windowSec: 60, shared: true },
  /** Test hook. Counted per IP. */
  evalActors: { name: 'eval', limit: 120, windowSec: 60, shared: true },
  /** A real rider app sends 2 pings per 10 s. */
  location: { name: 'location', limit: 100, windowSec: 10, shared: false },
  /** One restaurant pushing 300 orders in 2 minutes uses about a quarter of this. */
  general: { name: 'general', limit: 1200, windowSec: 60, shared: false },
} satisfies Record<string, Rule>;
