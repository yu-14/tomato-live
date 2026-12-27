import type { Row } from '../db.js';
import { query, tx } from '../db.js';
import { ApiError, notFound } from '../errors.js';
import { bumpOrder } from '../locations/store.js';
import { closePendingOffer } from '../orders/service.js';
import { publishDispatch } from './queue.js';

export const openOffers = (riderId: string) => query(
  `SELECT f.id AS offer_id, f.order_id, f.distance_m, f.batched, f.expires_at,
     json_build_object('lat', o.pickup_lat, 'lng', o.pickup_lng) AS pickup,
     json_build_object('lat', o.dropoff_lat, 'lng', o.dropoff_lng) AS dropoff
   FROM offers f JOIN orders o ON o.id = f.order_id
   WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > clock_timestamp()
   ORDER BY f.created_at`, [riderId]);

const closed = (status: string) => ({
  EXPIRED: new ApiError(409, 'OFFER_EXPIRED', 'This offer expired and the order has moved on'),
  REVOKED: new ApiError(409, 'OFFER_REVOKED', 'This offer was withdrawn because the order was cancelled'),
  DECLINED: new ApiError(409, 'OFFER_DECLINED', 'You already declined this offer'),
  ACCEPTED: new ApiError(409, 'OFFER_ACCEPTED', 'You already accepted this offer'),
}[status] ?? new ApiError(409, 'OFFER_CLOSED', 'This offer is no longer open'));

/**
 * The only place a rider is assigned. Locks order, then offer, then rider, in the same order as
 * every other path. The outcome is returned, not thrown, so that expiring a late offer commits.
 */
export async function respondToOffer(riderId: string, offerId: string, answer: 'accept' | 'decline'): Promise<Row> {
  const [found] = await query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
  if (!found) throw notFound('Offer');
  const orderId: string = found.order_id;

  const outcome = await tx(async (t): Promise<{ order?: Row; error?: ApiError; redispatch?: boolean }> => {
    const [order] = await t.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    // clock_timestamp(), not now(): time spent waiting for the lock above must count.
    const [offer] = await t.query('SELECT *, expires_at <= clock_timestamp() AS lapsed FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
    if (offer!.status === 'ACCEPTED' && answer === 'accept') return { order }; // a retry of a successful accept
    if (offer!.status !== 'PENDING') return { error: closed(offer!.status) };

    if (offer!.lapsed || answer === 'decline') {
      // The timeout message may not have run yet. Finish its job here and send the order onward.
      await closePendingOffer(t, orderId, offer!.lapsed ? 'EXPIRED' : 'DECLINED');
      await t.query('UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id = $1', [orderId]);
      return { order, redispatch: true, error: offer!.lapsed ? closed('EXPIRED') : undefined };
    }
    if (order!.status !== 'READY' || order!.rider_id) return { error: new ApiError(409, 'ORDER_UNAVAILABLE', 'This order is no longer available') };

    await t.query(`UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    // The offer already held a slot, so this swaps it for an active order; the CHECK guards the total.
    await t.query('UPDATE riders SET pending_offers = pending_offers - 1, active_orders = active_orders + 1 WHERE id = $1', [riderId]);
    const [assigned] = await t.query(
      `UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp(), next_dispatch_at = NULL
       WHERE id = $1 AND rider_id IS NULL RETURNING *`, [orderId, riderId]);
    return { order: assigned };
  });

  if (outcome.redispatch) await publishDispatch(orderId);
  if (outcome.error) throw outcome.error;
  await bumpOrder(orderId);
  return outcome.order!;
}
