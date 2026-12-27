/**
 * Drives a running deployment like the evaluators do and exits 1 on any violation.
 *   BASE_URL=https://... ORDERS=300 RIDERS=100 DURATION=120 npm run simulate
 */
import { createHmac, randomUUID } from 'node:crypto';

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const ORDERS = Number(process.env.ORDERS || 200);
const RIDERS = Number(process.env.RIDERS || 100);
const DURATION = Number(process.env.DURATION || 45); // seconds over which orders arrive
const GRACE = Number(process.env.GRACE || 60); // extra seconds for the last orders to finish
const IGNORE_RATE = Number(process.env.IGNORE_RATE || 0.03); // offers a rider never answers
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NEAR = { lat: 12.9716, lng: 77.5946 };

type Creds = { id: string; token: string };
type Rider = Creds & { capacity: number; lat: number; lng: number; holding: Set<string>; peak: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const violations: string[] = [];
const serverErrors: string[] = [];
const latencies: number[] = [];

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const started = performance.now();
  try {
    const res = await fetch(BASE + path, {
      method, signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const json: any = await res.json().catch(() => null);
    latencies.push(performance.now() - started);
    if (res.status >= 500 || res.status === 429) serverErrors.push(`${res.status} ${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`);
    return { status: res.status, json };
  } catch (err) {
    serverErrors.push(`${(err as Error).name} ${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`);
    return { status: 0, json: null };
  }
}

const made = await api('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 5, customers: 20, near: NEAR, rider_capacity: 2 });
if (made.status !== 201) { console.error('could not create actors', made); process.exit(1); }
const { restaurants, customers } = made.json as { restaurants: Creds[]; customers: Creds[] };
const jitter = () => (Math.random() - 0.5) * 0.04;
const riders: Rider[] = made.json.riders.map((r: any) => ({ ...r, lat: NEAR.lat + jitter(), lng: NEAR.lng + jitter(), holding: new Set(), peak: 0 }));

const readyAt = new Map<string, number>();
const offerDelay: number[] = [];
const winner = new Map<string, string>();
const delivered = new Set<string>();
const offerFirstSeen = new Set<string>();
let ignored = 0, running = true;

async function ping(r: Rider) {
  r.lat += (NEAR.lat - r.lat) * 0.05 + (Math.random() - 0.5) * 0.001;
  r.lng += (NEAR.lng - r.lng) * 0.05 + (Math.random() - 0.5) * 0.001;
  await api('POST', `/api/riders/${r.id}/location`, r.token, { lat: r.lat, lng: r.lng });
}

async function deliver(r: Rider, orderId: string) {
  await sleep(2000 + Math.random() * 4000);
  await api('POST', `/api/orders/${orderId}/status`, r.token, { status: 'PICKED_UP' });
  await sleep(2000 + Math.random() * 4000);
  r.holding.delete(orderId); // before the call: the server may free the slot before we hear back
  const done = await api('POST', `/api/orders/${orderId}/status`, r.token, { status: 'DELIVERED' });
  if (done.status === 200) delivered.add(orderId);
}

async function answer(r: Rider, offerId: string, orderId: string) {
  if (Math.random() < IGNORE_RATE) { ignored++; return; }
  // Impatient app and an impostor, all at once.
  const other = riders[Math.floor(Math.random() * riders.length)]!;
  const [impostor, ...own] = await Promise.all([
    other.id === r.id ? null : api('POST', `/api/riders/${other.id}/offers/${offerId}/accept`, other.token),
    ...Array.from({ length: Math.random() < 0.2 ? 3 : 1 }, () => api('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r.token)),
  ]);
  if (impostor?.status === 200) violations.push(`order ${orderId}: a rider accepted someone else's offer`);
  if (!own.some((a) => a!.status === 200)) return;
  const previous = winner.get(orderId);
  if (previous && previous !== r.id) violations.push(`order ${orderId} was assigned to two riders`);
  winner.set(orderId, r.id);
  r.holding.add(orderId);
  r.peak = Math.max(r.peak, r.holding.size);
  if (r.holding.size > r.capacity) violations.push(`rider ${r.id} holds ${r.holding.size} of ${r.capacity}`);
  await deliver(r, orderId);
}

async function ride(r: Rider) {
  await sleep(Math.random() * 1500);
  let nextPing = 0;
  while (running) {
    if (Date.now() >= nextPing) { nextPing = Date.now() + 5000; await ping(r); }
    const { json } = await api('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const o of json?.offers ?? []) {
      if (offerFirstSeen.has(o.offer_id)) continue;
      offerFirstSeen.add(o.offer_id);
      if (readyAt.has(o.order_id)) { offerDelay.push(Date.now() - readyAt.get(o.order_id)!); readyAt.delete(o.order_id); }
      void answer(r, o.offer_id, o.order_id);
    }
    await sleep(1500);
  }
}

const orderIds: string[] = [];
const orderOwner = new Map<string, Creds>();
async function placeOrder(i: number) {
  const customer = customers[i % customers.length]!, restaurant = restaurants[i % restaurants.length]!;
  const send = () => api('POST', '/api/orders', customer.token, { restaurant_id: restaurant.id, items: [{ name: 'Biryani', quantity: 1, price: 250 }] }, { 'idempotency-key': key });
  const key = randomUUID();
  const [first, second] = await Promise.all([send(), send()]); // every order is double-clicked
  if (first.json?.id !== second.json?.id && first.status < 300 && second.status < 300) violations.push('one Idempotency-Key created two orders');
  const order = first.json;
  if (!order?.id) return;
  orderIds.push(order.id);
  orderOwner.set(order.id, customer);
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  await api('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` });
  await api('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  readyAt.set(order.id, Date.now());
  await api('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
}

console.log(`${ORDERS} orders over ${DURATION} s, ${RIDERS} riders, ${BASE}`);
const fleet = riders.map(ride);
await sleep(3000); // let every rider come online
const placing = Array.from({ length: ORDERS }, async (_, i) => { await sleep((i / ORDERS) * DURATION * 1000); await placeOrder(i); });
const progress = setInterval(() => console.log(`  placed ${orderIds.length}, assigned ${winner.size}, delivered ${delivered.size}`), 10_000);
await Promise.all(placing);
for (const end = Date.now() + GRACE * 1000; delivered.size < ORDERS && Date.now() < end;) await sleep(500);
running = false;
clearInterval(progress);
await Promise.all(fleet);

// The server's own record must agree with what the riders were told.
for (let i = 0; i < orderIds.length; i += 25) {
  await Promise.all(orderIds.slice(i, i + 25).map(async (id) => {
    const { json } = await api('GET', `/api/orders/${id}`, orderOwner.get(id)!.token);
    if (winner.has(id) && json?.rider_id !== winner.get(id)) violations.push(`order ${id}: server and rider disagree on who has it`);
  }));
}

const pct = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? NaN;
const tally = serverErrors.reduce<Record<string, number>>((m, e) => ({ ...m, [e]: (m[e] ?? 0) + 1 }), {});
console.log({
  placed: orderIds.length, assigned: winner.size, delivered: delivered.size, offers_ignored: ignored,
  ready_to_offer_ms: { p50: Math.round(pct(offerDelay, 0.5)), p95: Math.round(pct(offerDelay, 0.95)) },
  request_ms: { count: latencies.length, p50: Math.round(pct(latencies, 0.5)), p95: Math.round(pct(latencies, 0.95)) },
  peak_load: Math.max(...riders.map((r) => r.peak)), errors: tally, violations: violations.length,
});
violations.slice(0, 10).forEach((v) => console.error('VIOLATION', v));
const complete = orderIds.length === ORDERS && delivered.size === ORDERS;
if (!complete) console.error('INCOMPLETE: not every order was delivered in time');
process.exit(violations.length || !complete ? 1 : 0);
