import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { query } from '../src/db.js';
import { setQueueDriver } from '../src/dispatch/queue.js';
import { dispatchOrder, sweep } from '../src/dispatch/worker.js';
import { nearby, ping } from '../src/locations/store.js';
import { redis } from '../src/redis.js';
import { actors, adminToken, call, NEAR, readyOrder, setStatus, type Creds } from './helpers.js';

let published: { orderId: string; delay: number }[] = [];
beforeEach(async () => {
  published = [];
  // Messages are captured, not delivered: each test decides when the worker runs.
  setQueueDriver(async (m, delay) => { published.push({ orderId: m.orderId, delay }); });
  await redis().flushall();
});
afterAll(() => setQueueDriver(undefined));

const at = (metres: number) => ({ lat: NEAR.lat + metres / 111_195, lng: NEAR.lng });
const offersOf = async (r: Creds) => (await call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers;
const accept = (r: Creds, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });
const lapse = async (orderId: string) => {
  await query(`UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
  await query('UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id = $1', [orderId]);
};
const load = async (r: Creds) => (await query('SELECT active_orders, pending_offers FROM riders WHERE id = $1', [r.id]))[0];
const setup = async (riders: number, rider_capacity = 2) => {
  const a = await actors({ riders, rider_capacity });
  return { riders: a.riders, customer: a.customers[0]!, restaurant: a.restaurants[0]! };
};

describe('locations', () => {
  it('finds the nearest riders and ignores those silent for over 60 seconds', async () => {
    await ping('far', at(2000));
    await ping('near', at(100));
    await ping('silent', at(10), Date.now() - 61_000);
    await ping('outside', at(9000));
    expect((await nearby(NEAR, 5000)).map((r) => r.id)).toEqual(['near', 'far']);
  });

  it('keeps one entry per rider however many pings arrive', async () => {
    for (let i = 0; i < 50; i++) await ping('one', at(i));
    expect(await redis().zcard('riders:geo')).toBe(1);
  });

  it('validates pings and only lets riders move themselves', async () => {
    const { riders: [a, b] } = await setup(2);
    const send = (id: string, token: string, body: unknown) => call('POST', `/api/riders/${id}/location`, { token, body });
    expect((await send(a!.id, a!.token, NEAR)).status).toBe(200);
    expect((await send(a!.id, b!.token, NEAR)).status).toBe(403);
    expect((await send(a!.id, a!.token, { lat: 120, lng: 0 })).status).toBe(400);
  });
});

describe('dispatch', () => {
  it('only queues work in the request, then offers to the nearest rider', async () => {
    const { riders: [a, b], customer, restaurant } = await setup(2);
    await ping(a!.id, at(1500));
    await ping(b!.id, at(200));
    const order = await readyOrder(customer, restaurant);
    expect(published).toEqual([{ orderId: order.id, delay: 0 }]);
    expect(await offersOf(b!)).toEqual([]);

    await dispatchOrder(order.id);
    expect(await offersOf(b!)).toEqual([expect.objectContaining({ offer_id: expect.any(String), order_id: order.id })]);
    expect(await offersOf(a!)).toEqual([]);
    expect(published.at(-1)).toEqual({ orderId: order.id, delay: 30 });
  });

  it('creates one offer when 10 workers process the same order at once', async () => {
    const { riders, customer, restaurant } = await setup(5);
    await Promise.all(riders.map((r, i) => ping(r.id, at(100 * i))));
    const order = await readyOrder(customer, restaurant);
    const results = await Promise.all(Array.from({ length: 10 }, () => dispatchOrder(order.id)));
    expect(results.filter((r) => r.outcome === 'offered')).toHaveLength(1);
    expect(await query('SELECT id FROM offers WHERE order_id = $1', [order.id])).toHaveLength(1);
  });

  it('assigns once when the same offer is accepted 50 times in parallel', async () => {
    const { riders: [a], customer, restaurant } = await setup(1);
    await ping(a!.id, at(100));
    const order = await readyOrder(customer, restaurant);
    await dispatchOrder(order.id);
    const [offer] = await offersOf(a!);
    const results = await Promise.all(Array.from({ length: 50 }, () => accept(a!, offer.offer_id)));
    expect(results.every((r) => r.status === 200)).toBe(true); // retries repeat the first answer
    expect(await load(a!)).toEqual({ active_orders: 1, pending_offers: 0 });
  });

  it('refuses a late accept before the timeout message has even run, and moves the order on', async () => {
    const { riders: [a, b], customer, restaurant } = await setup(2);
    await ping(a!.id, at(100));
    await ping(b!.id, at(500));
    const order = await readyOrder(customer, restaurant);
    await dispatchOrder(order.id);
    const [offer] = await offersOf(a!);
    await lapse(order.id);

    const late = await accept(a!, offer.offer_id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');
    expect(await load(a!)).toEqual({ active_orders: 0, pending_offers: 0 });

    await dispatchOrder(order.id);
    const [next] = await offersOf(b!);
    expect((await accept(b!, next.offer_id)).status).toBe(200);
    expect((await accept(a!, offer.offer_id)).status).toBe(409);
  });

  it('never assigns two riders when a late accept races the timeout and the next rider', async () => {
    for (let round = 0; round < 10; round++) {
      const { riders: [a, b], customer, restaurant } = await setup(2);
      await redis().flushall();
      await ping(a!.id, at(100));
      await ping(b!.id, at(500));
      const order = await readyOrder(customer, restaurant);
      await dispatchOrder(order.id);
      const [offer] = await offersOf(a!);
      await lapse(order.id);
      const acceptAsB = async () => { for (let i = 0; i < 20; i++) { const [o] = await offersOf(b!); if (o) return accept(b!, o.offer_id); } };
      await Promise.all([accept(a!, offer.offer_id), dispatchOrder(order.id), dispatchOrder(order.id), acceptAsB()]);
      const winners = await query(`SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'ACCEPTED'`, [order.id]);
      expect(winners.length).toBeLessThanOrEqual(1);
      expect(winners.every((w) => w.rider_id === b!.id)).toBe(true);
    }
  });

  it('keeps 10 riders within capacity while 60 orders are dispatched and accepted in parallel', async () => {
    const { riders, customer, restaurant } = await setup(10);
    await Promise.all(riders.map((r, i) => ping(r.id, at(50 * i))));
    const orders = await Promise.all(Array.from({ length: 60 }, () => readyOrder(customer, restaurant)));
    await Promise.all(orders.map((o) => dispatchOrder(o.id)));
    await Promise.all(riders.map(async (r) => Promise.all((await offersOf(r)).map((o: any) => accept(r, o.offer_id)))));
    const loads = await query(`SELECT rider_id, count(*)::int AS n FROM orders WHERE rider_id = ANY($1) GROUP BY rider_id`, [riders.map((r) => r.id)]);
    expect(loads).toHaveLength(10);
    expect(loads.every((l) => l.n === 2)).toBe(true);
  });

  it('recovers an order whose queue message was lost', async () => {
    const { riders: [a], customer, restaurant } = await setup(1);
    await ping(a!.id, at(100));
    const order = await readyOrder(customer, restaurant);
    published = [];
    await query(`UPDATE orders SET next_dispatch_at = clock_timestamp() - interval '10 seconds' WHERE id = $1`, [order.id]);
    await sweep();
    expect(published.map((p) => p.orderId)).toContain(order.id);
  });

  it('does not multiply messages when one is delivered twice', async () => {
    const { riders: [a], customer, restaurant } = await setup(1);
    await ping(a!.id, at(100));
    const order = await readyOrder(customer, restaurant);
    await dispatchOrder(order.id);
    published = [];
    expect(await dispatchOrder(order.id)).toEqual({ outcome: 'not_due' });
    expect(published).toEqual([]);
  });

  it('withdraws the offer and frees the slot when the order is cancelled', async () => {
    const { riders: [a], customer, restaurant } = await setup(1);
    await ping(a!.id, at(100));
    const order = await readyOrder(customer, restaurant);
    await dispatchOrder(order.id);
    const [offer] = await offersOf(a!);
    await setStatus({ token: await adminToken() }, order.id, 'CANCELLED');
    expect((await accept(a!, offer.offer_id)).body.error.code).toBe('OFFER_REVOKED');
    expect(await load(a!)).toEqual({ active_orders: 0, pending_offers: 0 });
  });

  it('retries when nobody is available and hands over as soon as a slot frees up', async () => {
    const { riders: [a], customer, restaurant } = await setup(1, 1);
    await ping(a!.id, at(100));
    const first = await readyOrder(customer, restaurant);
    await dispatchOrder(first.id);
    await accept(a!, (await offersOf(a!))[0].offer_id);
    const second = await readyOrder(customer, restaurant);
    // Only these two orders may be waiting, or the kick below could pick someone else's.
    await query(`UPDATE orders SET next_dispatch_at = NULL WHERE rider_id IS NULL AND id <> $1`, [second.id]);
    expect((await dispatchOrder(second.id)).outcome).toBe('no_rider');

    await setStatus(a!, first.id, 'PICKED_UP');
    published = [];
    expect((await setStatus(a!, first.id, 'DELIVERED')).body.status).toBe('DELIVERED');
    expect(published).toEqual([{ orderId: second.id, delay: 0 }]);
    expect((await dispatchOrder(second.id)).outcome).toBe('offered');
  });

  it('moves on at once after a decline', async () => {
    const { riders: [a, b], customer, restaurant } = await setup(2);
    await ping(a!.id, at(100));
    await ping(b!.id, at(500));
    const order = await readyOrder(customer, restaurant);
    await dispatchOrder(order.id);
    const [offer] = await offersOf(a!);
    expect((await call('POST', `/api/riders/${a!.id}/offers/${offer.offer_id}/decline`, { token: a!.token })).status).toBe(200);
    await dispatchOrder(order.id);
    expect(await offersOf(b!)).toHaveLength(1);
  });
});
