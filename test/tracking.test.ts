import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setQueueDriver } from '../src/dispatch/queue.js';
import { dispatchOrder } from '../src/dispatch/worker.js';
import { redis } from '../src/redis.js';
import { computeEta } from '../src/tracking/eta.js';
import { actors, adminToken, app, call, NEAR, place, readyOrder, setStatus, type Creds } from './helpers.js';

beforeAll(async () => { setQueueDriver(async () => {}); await redis().flushall(); });
afterAll(() => setQueueDriver(undefined));

const at = (metres: number) => ({ lat: NEAR.lat + metres / 111_195, lng: NEAR.lng });
const move = (r: Creds, metres: number) => call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: at(metres) });

/** Reads the stream in the background and lets a test wait for a matching event. */
async function track(orderId: string, token: string) {
  const res = await app.request(`/api/orders/${orderId}/track?token=${token}`);
  const events: any[] = [];
  let ended = false;
  const reader = res.body!.getReader();
  (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop()!;
      for (const chunk of chunks) {
        const data = chunk.split('\n').find((l) => l.startsWith('data:'));
        if (data) events.push(JSON.parse(data.slice(5)));
      }
    }
    ended = true;
  })().catch(() => {});
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(check()).toBe(true);
  };
  return {
    res, events,
    next: async (match: (e: any) => boolean) => { await until(() => events.some(match)); return events.find(match); },
    end: () => until(() => ended),
    close: () => reader.cancel(),
  };
}

describe('eta', () => {
  const base = { rider_id: 'r', pickup_lat: NEAR.lat, pickup_lng: NEAR.lng, dropoff_lat: at(3000).lat, dropoff_lng: NEAR.lng, accepted_at: new Date(), picked_up_at: new Date() };
  it('falls as the order progresses and the rider approaches', () => {
    const etas = [
      computeEta({ ...base, status: 'PLACED', rider_id: null }, null)!,
      computeEta({ ...base, status: 'READY' }, at(-1000))!,
      computeEta({ ...base, status: 'READY' }, at(-100))!,
      computeEta({ ...base, status: 'PICKED_UP' }, at(100))!,
      computeEta({ ...base, status: 'PICKED_UP' }, at(2500))!,
    ];
    expect(etas).toEqual([...etas].sort((a, b) => b - a));
    expect(etas[4]).toBeLessThan(180);
    expect(computeEta({ ...base, status: 'DELIVERED' }, null)).toBeNull();
  });
});

describe('live tracking', () => {
  it('streams status, rider movement and ETA through to delivery, then closes', async () => {
    const { riders: [rider], customers: [customer], restaurants: [restaurant] } = await actors({ riders: 1 });
    await move(rider!, 500);
    const order = await readyOrder(customer!, restaurant!);
    const live = await track(order.id, customer!.token);
    expect(live.res.headers.get('content-type')).toContain('text/event-stream');
    expect(await live.next((e) => e.type === 'snapshot')).toMatchObject({ order_id: order.id, status: 'READY', rider_id: null, eta_minutes: expect.any(Number) });

    await dispatchOrder(order.id);
    const { offers } = (await call('GET', `/api/riders/${rider!.id}/offers`, { token: rider!.token })).body;
    await call('POST', `/api/riders/${rider!.id}/offers/${offers[0].offer_id}/accept`, { token: rider!.token });
    expect(await live.next((e) => e.rider_id === rider!.id)).toMatchObject({ type: 'status', rider_location: { online: true } });

    await setStatus(rider!, order.id, 'PICKED_UP');
    const picked = await live.next((e) => e.status === 'PICKED_UP');
    await move(rider!, 1400); // the customer lives about 1.7 km north
    const moved = await live.next((e) => e.type === 'location' && e.status === 'PICKED_UP');
    expect(moved.rider_location.lat).toBeCloseTo(at(1400).lat, 4);
    expect(moved.eta_seconds).toBeLessThan(picked.eta_seconds);

    await setStatus(rider!, order.id, 'DELIVERED');
    expect(await live.next((e) => e.status === 'DELIVERED')).toMatchObject({ eta_seconds: null });
    await live.end();
  });

  it('sends one event and closes when the order is already finished', async () => {
    const { customers: [customer], restaurants: [restaurant] } = await actors();
    const order = await place(customer!, restaurant!);
    await setStatus({ token: await adminToken() }, order.id, 'CANCELLED');
    const live = await track(order.id, customer!.token);
    await live.end();
    expect(live.events).toHaveLength(1);
    expect(live.events[0]).toMatchObject({ type: 'snapshot', status: 'CANCELLED' });
  });

  it('refuses strangers', async () => {
    const { customers: [a, b], restaurants: [restaurant] } = await actors({ customers: 2 });
    const order = await place(a!, restaurant!);
    expect((await call('GET', `/api/orders/${order.id}/track`, { token: b!.token })).status).toBe(403);
    expect((await call('GET', `/api/orders/${order.id}/track`)).status).toBe(401);
  });
});
