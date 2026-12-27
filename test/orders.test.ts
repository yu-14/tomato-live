import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { query } from '../src/db.js';
import { checkTransition, EDGES, STATUSES } from '../src/orders/state.js';
import { actors, adminToken, call, pay, place, setStatus } from './helpers.js';

const setup = async () => {
  const { customers, restaurants } = await actors();
  return { customer: customers[0]!, restaurant: restaurants[0]! };
};

describe('state machine', () => {
  it('allows an admin exactly the listed edges and nothing else', () => {
    for (const from of STATUSES) for (const to of STATUSES) {
      const legal = EDGES.some((e) => e.from === from && e.to === to);
      expect(checkTransition(from, to, 'admin') === 'ok', `${from} -> ${to}`).toBe(legal);
    }
  });
});

describe('creating orders', () => {
  it('creates one order for 20 parallel requests with the same key', async () => {
    const { customer, restaurant } = await setup();
    const req = { token: customer.token, headers: { 'idempotency-key': randomUUID() }, body: { restaurant_id: restaurant.id, items: [{ name: 'Idli', quantity: 3, price: 40.5 }] } };
    const all = await Promise.all(Array.from({ length: 20 }, () => call('POST', '/api/orders', req)));
    expect(all.filter((r) => r.status === 201)).toHaveLength(1);
    expect(all.every((r) => r.status === 201 || r.status === 200)).toBe(true);
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(all[0]!.body).toMatchObject({ status: 'PLACED', total: 121.5 });
    expect(await query('SELECT id FROM orders WHERE customer_id = $1', [customer.id])).toHaveLength(1);

    const reused = await call('POST', '/api/orders', { ...req, body: { ...req.body, items: [{ name: 'Vada' }] } });
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(reused.status).toBe(409);
  });

  it('validates the request', async () => {
    const { customer, restaurant } = await setup();
    const body = { restaurant_id: restaurant.id, items: [{ name: 'Idli' }] };
    const headers = { 'idempotency-key': randomUUID() };
    expect((await call('POST', '/api/orders', { token: customer.token, body })).body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await call('POST', '/api/orders', { token: customer.token, headers, body: { ...body, items: [] } })).status).toBe(400);
    expect((await call('POST', '/api/orders', { token: customer.token, headers, body: { ...body, restaurant_id: customer.id } })).status).toBe(404);
    expect((await call('POST', '/api/orders', { token: restaurant.token, headers, body })).status).toBe(403);
    expect((await call('POST', '/api/orders', { headers, body })).status).toBe(401);
  });
});

describe('moving orders', () => {
  it('needs payment before acceptance and refuses skipped or repeated steps', async () => {
    const { customer, restaurant } = await setup();
    const order = await place(customer, restaurant);
    expect((await setStatus(restaurant, order.id, 'ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED');
    expect((await setStatus(restaurant, order.id, 'READY')).status).toBe(409);
    await pay(order);
    expect((await setStatus(restaurant, order.id, 'ACCEPTED')).body.status).toBe('ACCEPTED');
    expect((await setStatus(restaurant, order.id, 'ACCEPTED')).body.error.code).toBe('ILLEGAL_TRANSITION');
    expect((await setStatus(restaurant, order.id, 'COOKING')).status).toBe(400);
    expect((await setStatus({ token: await adminToken() }, order.id, 'DELIVERED')).status).toBe(409);
  });

  it('applies the cancellation rules by role', async () => {
    const { customer, restaurant } = await setup();
    const early = await place(customer, restaurant);
    expect((await setStatus(customer, early.id, 'CANCELLED')).body.status).toBe('CANCELLED');
    expect((await setStatus(customer, early.id, 'CANCELLED')).status).toBe(409);

    const paid = await place(customer, restaurant);
    await pay(paid);
    await setStatus(restaurant, paid.id, 'ACCEPTED');
    expect((await setStatus(customer, paid.id, 'CANCELLED')).status).toBe(409);
    expect((await setStatus(restaurant, paid.id, 'CANCELLED')).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
  });

  it('keeps strangers and wrong roles out', async () => {
    const { customer, restaurant } = await setup();
    const other = await setup();
    const order = await place(customer, restaurant);
    expect((await call('GET', `/api/orders/${order.id}`, { token: customer.token })).status).toBe(200);
    expect((await call('GET', `/api/orders/${order.id}`, { token: other.customer.token })).status).toBe(403);
    expect((await call('GET', `/api/orders/nope`, { token: customer.token })).status).toBe(404);
    expect((await setStatus(customer, order.id, 'ACCEPTED')).status).toBe(403);
    expect((await setStatus(other.restaurant, order.id, 'CANCELLED')).status).toBe(403);
  });

  it('lets only one of two racing transitions win', async () => {
    const { customer, restaurant } = await setup();
    const order = await place(customer, restaurant);
    await pay(order);
    const results = await Promise.all([setStatus(customer, order.id, 'CANCELLED'), setStatus(restaurant, order.id, 'ACCEPTED')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});
