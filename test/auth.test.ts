import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { actors, call, NEAR } from './helpers.js';

const errorShape = { error: { code: expect.any(String), message: expect.any(String), details: expect.anything() } };

describe('auth', () => {
  it('registers, logs in and identifies the caller', async () => {
    const email = `${randomUUID()}@example.com`;
    const reg = await call('POST', '/api/auth/register', { body: { role: 'customer', name: 'A', email, password: 'password1' } });
    expect(reg.status).toBe(201);
    const login = await call('POST', '/api/auth/login', { body: { email: email.toUpperCase(), password: 'password1' } });
    expect(login.status).toBe(200);
    const me = await call('GET', '/api/auth/me', { token: login.body.token });
    expect(me.body).toEqual({ id: reg.body.id, role: 'customer' });
  });

  it('refuses to register an admin', async () => {
    const res = await call('POST', '/api/auth/register', { body: { role: 'admin', name: 'A', email: 'x@example.com', password: 'password1' } });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject(errorShape);
  });

  it('rejects bad credentials, missing tokens and tampered tokens', async () => {
    expect((await call('POST', '/api/auth/login', { body: { email: 'no@example.com', password: 'x' } })).status).toBe(401);
    expect((await call('GET', '/api/auth/me')).status).toBe(401);
    const { customers } = await actors();
    expect((await call('GET', '/api/auth/me', { token: customers[0]!.token.slice(0, -3) + 'abc' })).status).toBe(401);
  });

  it('uses one error format for bad JSON and unknown routes', async () => {
    const bad = await call('POST', '/api/auth/login', { body: '{nope' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
    expect((await call('GET', '/api/nope')).body.error.code).toBe('NOT_FOUND');
  });
});

describe('eval actors', () => {
  afterEach(() => { process.env.EVAL_ENABLED = 'true'; });

  it('returns the contract shape', async () => {
    const res = await call('POST', '/api/eval/actors', { body: { riders: 2, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 } });
    expect(res.body).toEqual({
      riders: [1, 2].map(() => ({ id: expect.any(String), token: expect.any(String), capacity: 2 })),
      restaurants: [{ id: expect.any(String), token: expect.any(String) }],
      customers: [{ id: expect.any(String), token: expect.any(String) }],
    });
  });

  it('does not exist when the flag is off', async () => {
    process.env.EVAL_ENABLED = 'false';
    expect((await call('POST', '/api/eval/actors', { body: { riders: 1 } })).status).toBe(404);
  });
});
