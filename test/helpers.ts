import { createHmac, randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { issueToken } from '../src/auth/tokens.js';

export const app = createApp();
export const NEAR = { lat: 12.9716, lng: 77.5946 };
export type Creds = { id: string; token: string };

export async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

export async function actors(n: { riders?: number; restaurants?: number; customers?: number; near?: typeof NEAR; rider_capacity?: number } = {}) {
  const res = await call('POST', '/api/eval/actors', { body: { riders: 0, restaurants: 1, customers: 1, near: NEAR, ...n } });
  return res.body as { riders: (Creds & { capacity: number })[]; restaurants: Creds[]; customers: Creds[] };
}

export const adminToken = () => issueToken({ id: 'admin', role: 'admin' });

export function signed(body: unknown, t = Math.floor(Date.now() / 1000), secret = 'whsec_aiopen_r2_test') {
  const raw = JSON.stringify(body);
  const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return { body: raw, headers: { 'x-signature': `t=${t},v1=${v1}` } };
}

export async function place(customer: Creds, restaurant: Creds, extra: object = {}) {
  const res = await call('POST', '/api/orders', {
    token: customer.token, headers: { 'idempotency-key': randomUUID() },
    body: { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 2, price: 80 }], ...extra },
  });
  return res.body;
}

export const pay = (order: { id: string; total: number }) => call('POST', '/api/payments/webhook',
  signed({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } }));

export const setStatus = (who: { token: string }, orderId: string, status: string) =>
  call('POST', `/api/orders/${orderId}/status`, { token: who.token, body: { status } });

export async function readyOrder(customer: Creds, restaurant: Creds, extra: object = {}) {
  const order = await place(customer, restaurant, extra);
  await pay(order);
  await setStatus(restaurant, order.id, 'ACCEPTED');
  const res = await setStatus(restaurant, order.id, 'READY');
  if (res.status !== 200) throw new Error(`could not make order ready: ${JSON.stringify(res.body)}`);
  return res.body;
}
