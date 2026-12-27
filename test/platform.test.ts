import { expect, it } from 'vitest';
import { redis } from '../src/redis.js';
import { app, call } from './helpers.js';

it('limits repeated logins and says when to retry', async () => {
  await redis().flushall();
  const attempt = () => call('POST', '/api/auth/login', { body: { email: 'a@example.com', password: 'x' }, headers: { 'x-real-ip': '203.0.113.9' } });
  const results = [];
  for (let i = 0; i < 21; i++) results.push(await attempt());
  expect(results.slice(0, 20).every((r) => r.status === 401)).toBe(true);
  expect(results[20]!.status).toBe(429);
  expect(results[20]!.body.error.code).toBe('RATE_LIMITED');
  expect(Number(results[20]!.headers.get('retry-after'))).toBeGreaterThan(0);
});

it('documents every contract path', async () => {
  const { body } = await call('GET', '/openapi.json');
  for (const [method, path] of [
    ['post', '/api/orders'], ['post', '/api/orders/{id}/status'], ['post', '/api/riders/{id}/location'], ['post', '/api/riders/{id}/offers/{offerId}/accept'],
    ['get', '/api/orders/{id}'], ['get', '/api/orders/{id}/track'], ['post', '/api/eval/actors'], ['get', '/api/riders/{id}/offers'],
    ['post', '/api/payments/webhook'], ['post', '/api/support/ask'],
  ] as const) expect(body.paths[path]?.[method], `${method} ${path}`).toBeDefined();
  expect((await app.request('/docs')).status).toBe(200);
});

it('reports health', async () => {
  expect((await call('GET', '/api/health')).body).toEqual({ ok: true, postgres: true, redis: true });
});
