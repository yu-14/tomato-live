import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Actor } from '../auth/tokens.js';
import { query, tx, type Row, type Tx } from '../db.js';
import { kickWaitingOrders, publishDispatch } from '../dispatch/queue.js';
import { ApiError, forbidden, notFound } from '../errors.js';
import { bumpOrder } from '../locations/store.js';
import { pointSchema } from '../validate.js';
import { checkTransition, nextStatuses, STATUSES, type Status } from './state.js';

/** Used when an item arrives without a price, since the contract has no menu endpoint. */
const DEFAULT_ITEM_PRICE = 199;

const itemSchema = z.object({
  name: z.string().trim().min(1).max(200).default('Item'),
  quantity: z.int().min(1).max(50).default(1),
  price: z.number().positive().max(100_000).default(DEFAULT_ITEM_PRICE),
});

export const createOrderSchema = z.object({
  restaurant_id: z.string().min(1).max(100),
  items: z.array(itemSchema).min(1).max(50),
  dropoff: pointSchema.optional().describe("Defaults to the customer's saved location"),
});
export type CreateOrder = z.infer<typeof createOrderSchema>;

export const statusSchema = z.object({ status: z.enum(STATUSES) });

export function serializeOrder(o: Row) {
  return {
    id: o.id, status: o.status as Status, total: o.total_paise / 100, currency: 'INR',
    payment_status: o.payment_status, items: o.items,
    customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    created_at: o.created_at, paid_at: o.paid_at, accepted_at: o.accepted_at, ready_at: o.ready_at,
    assigned_at: o.assigned_at, picked_up_at: o.picked_up_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at,
  };
}

export async function createOrder(customer: Actor, key: string, body: CreateOrder): Promise<{ order: Row; replayed: boolean }> {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const replay = async () => {
    const [existing] = await query('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customer.id, key]);
    if (existing && existing.request_hash !== hash) {
      throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
    }
    return existing;
  };
  const before = await replay();
  if (before) return { order: before, replayed: true };

  const places = await query('SELECT id, role, lat, lng FROM actors WHERE id = ANY($1)', [[body.restaurant_id, customer.id]]);
  const restaurant = places.find((p) => p.id === body.restaurant_id && p.role === 'restaurant');
  if (!restaurant) throw notFound('Restaurant');
  const home = places.find((p) => p.id === customer.id);
  const dropoff = body.dropoff ?? (home?.lat != null ? { lat: home.lat, lng: home.lng } : null);
  if (!dropoff) throw new ApiError(400, 'VALIDATION_ERROR', 'dropoff is required when you have no saved location', [{ path: 'dropoff', message: 'Required' }]);

  const totalPaise = body.items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0);
  // The unique constraint, not the check above, is what stops duplicates under concurrency.
  const [order] = await query(
    `INSERT INTO orders (id, customer_id, restaurant_id, items, total_paise, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, idempotency_key, request_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
    [randomUUID(), customer.id, restaurant.id, JSON.stringify(body.items), totalPaise,
      restaurant.lat, restaurant.lng, dropoff.lat, dropoff.lng, key, hash]);
  if (order) return { order, replayed: false };
  return { order: (await replay())!, replayed: true };
}

export async function getOrderFor(actor: Actor, orderId: string): Promise<Row> {
  const [order] = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!order) throw notFound('Order');
  if (actor.role === 'admin' || [order.customer_id, order.restaurant_id, order.rider_id].includes(actor.id)) return order;
  if (actor.role === 'rider') {
    const [offer] = await query(
      `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > clock_timestamp()`, [orderId, actor.id]);
    if (offer) return order;
  }
  throw forbidden();
}

/** Closes the open offer, if any, and gives the rider their slot back. Caller holds the order lock. */
export async function closePendingOffer(t: Tx, orderId: string, status: 'REVOKED' | 'EXPIRED' | 'DECLINED') {
  const [offer] = await t.query(
    `UPDATE offers SET status = $2, responded_at = clock_timestamp() WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id`, [orderId, status]);
  if (offer) await t.query('UPDATE riders SET pending_offers = pending_offers - 1 WHERE id = $1', [offer.rider_id]);
}

const STAMP: Record<Status, string> = {
  PLACED: 'created_at', ACCEPTED: 'accepted_at', READY: 'ready_at',
  PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

export async function transition(actor: Actor, orderId: string, to: Status): Promise<Row> {
  const order = await tx(async (t) => {
    const [o] = await t.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o) throw notFound('Order');

    const verdict = checkTransition(o.status, to, actor.role);
    if (verdict === 'forbidden') throw forbidden(`A ${actor.role} cannot set an order to ${to}`);
    const owner = { customer: o.customer_id, restaurant: o.restaurant_id, rider: o.rider_id, admin: actor.id }[actor.role];
    if (owner !== actor.id) throw forbidden('This order does not belong to you');
    if (verdict === 'illegal') {
      throw new ApiError(409, 'ILLEGAL_TRANSITION', `Cannot move an order from ${o.status} to ${to}`,
        { from: o.status, to, allowed: nextStatuses(o.status) });
    }
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') {
      throw new ApiError(409, 'PAYMENT_REQUIRED', 'The order cannot be accepted until payment succeeds');
    }
    if (to === 'PICKED_UP' && !o.rider_id) throw new ApiError(409, 'NO_RIDER_ASSIGNED', 'No rider is assigned to this order yet');

    if (to === 'CANCELLED') await closePendingOffer(t, orderId, 'REVOKED');
    if ((to === 'CANCELLED' || to === 'DELIVERED') && o.rider_id) {
      await t.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [o.rider_id]);
    }
    const [updated] = await t.query(
      `UPDATE orders SET status = $2, ${STAMP[to]} = clock_timestamp(),
         next_dispatch_at = CASE WHEN $2 = 'READY' THEN clock_timestamp() END,
         payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_DUE' ELSE payment_status END
       WHERE id = $1 RETURNING *`, [orderId, to]);
    return updated!;
  });

  await Promise.all([
    bumpOrder(orderId),
    to === 'READY' ? publishDispatch(orderId) : null,
    to === 'DELIVERED' || to === 'CANCELLED' ? kickWaitingOrders() : null,
  ]);
  return order;
}
