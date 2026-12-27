import type { Actor } from '../auth/tokens.js';
import { query, type Row } from '../db.js';
import { getOrderFor } from '../orders/service.js';
import type { Status } from '../orders/state.js';
import { etaFields, riderPosition } from '../tracking/eta.js';
import { classifyDelay, type Delay } from './delays.js';

export type Facts = {
  order_id: string; status: Status; payment_status: string; total: number;
  rider_assigned: boolean; rider_online: boolean | null; rider_last_seen_at: Date | null;
  eta_minutes: number | null; delay: Delay;
  timeline: Record<string, Date | null>;
};

export const MISSED_OFFERS = `(SELECT count(*)::int FROM offers f WHERE f.order_id = o.id AND f.status IN ('EXPIRED','DECLINED')) AS missed_offers`;

/** The single source of truth for answers: live order, offers and rider position. */
export async function orderFacts(actor: Actor, orderId: string): Promise<Facts> {
  const o: Row = await getOrderFor(actor, orderId); // enforces access
  const [offers] = await query(`SELECT ${MISSED_OFFERS} FROM orders o WHERE id = $1`, [orderId]);
  const position = await riderPosition(o);
  return {
    order_id: o.id, status: o.status, payment_status: o.payment_status, total: o.total_paise / 100,
    rider_assigned: !!o.rider_id, rider_online: o.rider_id ? !!position?.online : null, rider_last_seen_at: position?.last_seen_at ?? null,
    eta_minutes: etaFields(o, position).eta_minutes,
    delay: classifyDelay(o, offers!.missed_offers, position),
    timeline: {
      placed: o.created_at, paid: o.paid_at, accepted: o.accepted_at, ready: o.ready_at,
      rider_assigned: o.assigned_at, picked_up: o.picked_up_at, delivered: o.delivered_at, cancelled: o.cancelled_at,
    },
  };
}

export async function recentOrders(actor: Actor) {
  const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[actor.role];
  if (!column) return [];
  return query<{ order_id: string; status: Status; created_at: Date }>(
    `SELECT id AS order_id, status, created_at FROM orders WHERE ${column} = $1
     ORDER BY (status IN ('DELIVERED','CANCELLED')), created_at DESC LIMIT 5`, [actor.id]);
}
