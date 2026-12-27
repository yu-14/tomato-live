import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { query } from '../src/db.js';
import { actors, call, pay, place, setStatus, signed } from './helpers.js';

const now = () => Math.floor(Date.now() / 1000);
const setup = async () => {
  const { customers, restaurants } = await actors();
  const order = await place(customers[0]!, restaurants[0]!);
  const event = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } };
  return { customer: customers[0]!, order, event };
};
const send = (s: { body: string; headers: Record<string, string> }) => call('POST', '/api/payments/webhook', s);
const paymentStatus = async (id: string) => (await query('SELECT payment_status FROM orders WHERE id = $1', [id]))[0]!.payment_status;

describe('payment webhook', () => {
  it('rejects forged, tampered, stale, future and unsigned events', async () => {
    const { order, event } = await setup();
    const good = signed(event);
    const attacks = [
      signed(event, now(), 'wrong-secret'),
      { ...good, body: good.body.replace('payment.succeeded"', 'payment.succeeded" ') },
      signed(event, now() - 301),
      signed(event, now() + 400),
      { ...good, headers: {} },
      { ...good, headers: { 'x-signature': good.headers['x-signature'].replace(/^t=\d+/, `t=${now() + 1}`) } },
      { ...good, headers: { 'x-signature': `t=${now()},v1=` } },
    ];
    for (const attack of attacks) expect((await send(attack)).status).toBe(401);
    expect(await paymentStatus(order.id)).toBe('PENDING');
  });

  it('applies the same event once across 10 parallel deliveries', async () => {
    const { order, event } = await setup();
    const all = await Promise.all(Array.from({ length: 10 }, () => send(signed(event))));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(all.filter((r) => !r.body.duplicate)).toHaveLength(1);
    expect(await query('SELECT id FROM payment_events WHERE order_id = $1', [order.id])).toHaveLength(1);
    expect(await paymentStatus(order.id)).toBe('PAID');
  });

  it('rejects a wrong amount and an unknown order, and ignores other event types', async () => {
    const { order, event } = await setup();
    expect((await send(signed({ ...event, data: { ...event.data, amount: 1 } }))).status).toBe(422);
    expect((await send(signed({ ...event, data: { order_id: 'nope', amount: 1 } }))).status).toBe(404);
    expect((await send(signed({ ...event, type: 'payment.failed' }))).body.ignored).toBe(true);
    expect(await paymentStatus(order.id)).toBe('PENDING');
  });

  it('never revives a cancelled order', async () => {
    const { customer, order } = await setup();
    await setStatus(customer, order.id, 'CANCELLED');
    expect((await pay(order)).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
  });
});
