import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { query, tx, type Tx } from '../db.js';
import { bumpOrder, forgetSilentRiders, nearby, type Nearby } from '../locations/store.js';
import { closePendingOffer } from '../orders/service.js';
import { publishDispatch } from './queue.js';
import { MAX_RADIUS_M, rank, searchRadius, surgeRatio, type Candidate } from './ranking.js';

const RETRY_SECONDS = [2, 3, 5, 8];

export type DispatchResult =
  | { outcome: 'offered'; offerId: string; riderId: string }
  | { outcome: 'no_rider' | 'not_due' | 'done' | 'gave_up' };

/**
 * Moves one READY order forward by one step: expire a lapsed offer, then offer the order to the
 * best available rider. Safe to call any number of times, in parallel, for the same order.
 */
export async function dispatchOrder(orderId: string): Promise<DispatchResult> {
  const [peek] = await query('SELECT status, rider_id, pickup_lat, pickup_lng FROM orders WHERE id = $1', [orderId]);
  if (!peek || peek.status !== 'READY' || peek.rider_id) return { outcome: 'done' };
  // Read Redis before taking the lock, so the lock is never held across another service.
  const inRange = await nearby({ lat: peek.pickup_lat, lng: peek.pickup_lng }, MAX_RADIUS_M);

  const { result, again } = await tx((t) => step(t, orderId, inRange));
  if (again !== null) await publishDispatch(orderId, again);
  if (result.outcome === 'offered') await bumpOrder(orderId);
  return result;
}

async function step(t: Tx, orderId: string, inRange: Nearby[]): Promise<{ result: DispatchResult; again: number | null }> {
  const [o] = await t.query(
    `SELECT *, extract(epoch FROM next_dispatch_at - clock_timestamp())::float8 AS due_in,
       extract(epoch FROM clock_timestamp() - ready_at)::float8 / 60 AS waiting_minutes
     FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
  if (!o || o.status !== 'READY' || o.rider_id || o.next_dispatch_at === null) return { result: { outcome: 'done' }, again: null };
  // A future due time means a live offer or a scheduled retry, which has its own message coming.
  // This is what stops duplicate deliveries from multiplying.
  if (o.due_in > 0) return { result: { outcome: 'not_due' }, again: o.due_in <= 1 ? 1 : null };

  await closePendingOffer(t, orderId, 'EXPIRED');
  if (o.waiting_minutes > config.dispatchGiveUpMinutes) {
    await t.query('UPDATE orders SET next_dispatch_at = NULL WHERE id = $1', [orderId]);
    return { result: { outcome: 'gave_up' }, again: null };
  }

  for (const choice of await chooseRiders(t, o, inRange)) {
    // The WHERE clause re-checks capacity on the locked row, so parallel dispatches cannot both take the last slot.
    const [reserved] = await t.query(
      `UPDATE riders SET pending_offers = pending_offers + 1
       WHERE id = $1 AND active_orders + pending_offers < capacity RETURNING id`, [choice.id]);
    if (!reserved) continue;
    const offerId = randomUUID();
    await t.query(
      `WITH offer AS (
         INSERT INTO offers (id, order_id, rider_id, distance_m, batched, expires_at)
         VALUES ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(secs => $6)) RETURNING expires_at)
       UPDATE orders SET next_dispatch_at = (SELECT expires_at FROM offer), dispatch_attempts = dispatch_attempts + 1 WHERE id = $2`,
      [offerId, orderId, choice.id, Math.round(choice.distanceM), choice.batched, config.offerTtlSeconds]);
    return { result: { outcome: 'offered', offerId, riderId: choice.id }, again: config.offerTtlSeconds };
  }

  const wait = RETRY_SECONDS[o.dispatch_attempts] ?? 10;
  await t.query(
    `UPDATE orders SET dispatch_attempts = dispatch_attempts + 1,
       next_dispatch_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1`, [orderId, wait]);
  return { result: { outcome: 'no_rider' }, again: wait };
}

async function chooseRiders(t: Tx, o: Record<string, any>, inRange: Nearby[]) {
  if (!inRange.length) return [];
  const ids = inRange.map((r) => r.id);
  const riders = await t.query(
    `SELECT r.id, r.capacity - r.active_orders - r.pending_offers AS free,
       (SELECT max(f.created_at) FROM offers f WHERE f.order_id = $2 AND f.rider_id = r.id) AS offered_at,
       EXISTS (SELECT 1 FROM offers f WHERE f.rider_id = r.id AND f.status = 'EXPIRED'
         AND f.expires_at > clock_timestamp() - interval '60 seconds') AS unresponsive,
       (SELECT coalesce(json_agg(json_build_object(
           'pickup', json_build_object('lat', a.pickup_lat, 'lng', a.pickup_lng),
           'dropoff', json_build_object('lat', a.dropoff_lat, 'lng', a.dropoff_lng))), '[]')
         FROM orders a WHERE a.rider_id = r.id AND a.status = 'READY') AS waiting_pickups
     FROM riders r WHERE r.id = ANY($1) AND r.active_orders + r.pending_offers < r.capacity`, [ids, o.id]);
  const [demand] = await t.query(`SELECT count(*)::int AS waiting FROM orders WHERE status = 'READY' AND rider_id IS NULL`);

  const surge = surgeRatio(demand!.waiting, riders.reduce((n, r) => n + r.free, 0));
  const radius = searchRadius(o.dispatch_attempts, surge);
  const distance = new Map(inRange.map((r) => [r.id, r.distanceM]));
  const reachable = riders.filter((r) => distance.get(r.id)! <= radius);
  const toCandidate = (r: Record<string, any>): Candidate =>
    ({ id: r.id, distanceM: distance.get(r.id)!, unresponsive: r.unresponsive, waitingPickups: r.waiting_pickups });
  const order = { pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng } };

  // Riders who have not seen this order come first; after a full round, start again with the longest ago.
  const fresh = rank(reachable.filter((r) => !r.offered_at).map(toCandidate), order, surge);
  const seen = reachable.filter((r) => r.offered_at).sort((a, b) => a.offered_at - b.offered_at)
    .map((r) => ({ id: r.id as string, distanceM: distance.get(r.id)!, batched: false }));
  return [...fresh, ...seen];
}

/** Republishes orders whose message was lost. Runs off regular traffic, at most every 2 s. */
export async function sweep(graceSeconds = 3): Promise<number> {
  const due = await query(
    `SELECT id FROM orders WHERE status = 'READY' AND rider_id IS NULL
       AND next_dispatch_at < clock_timestamp() - make_interval(secs => $1)
     ORDER BY ready_at LIMIT 50`, [graceSeconds]);
  await Promise.all(due.map((o) => publishDispatch(o.id)));
  await forgetSilentRiders();
  return due.length;
}
