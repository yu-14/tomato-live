import { send } from '@vercel/queue';
import { query } from '../db.js';

export const DISPATCH_TOPIC = 'dispatch';
export type DispatchMessage = { orderId: string };
type Driver = (msg: DispatchMessage, delaySeconds: number) => Promise<unknown>;

const vercelDriver: Driver = (msg, delaySeconds) =>
  send(DISPATCH_TOPIC, msg, { delaySeconds, retentionSeconds: 3600 });

/** Same semantics in one process, for development and tests. */
const localDriver: Driver = async (msg, delaySeconds) => {
  setTimeout(() => {
    import('./worker.js').then((w) => w.dispatchOrder(msg.orderId)).catch((e) => console.error('dispatch failed', e));
  }, delaySeconds * 1000).unref();
};

let driver: Driver | undefined;
export function setQueueDriver(d: Driver | undefined) { driver = d; }

/**
 * Asks the worker to look at an order. A failure here is safe to swallow: the order's
 * next_dispatch_at is already committed, so the next sweep publishes it again.
 */
export async function publishDispatch(orderId: string, delaySeconds = 0): Promise<void> {
  try {
    await (driver ?? (process.env.VERCEL ? vercelDriver : localDriver))({ orderId }, Math.ceil(delaySeconds));
  } catch (err) {
    console.error('could not publish dispatch message', orderId, err);
  }
}

/** A rider slot just opened: bring the longest-waiting orders forward instead of waiting for their retry. */
export async function kickWaitingOrders(limit = 3): Promise<void> {
  const rows = await query(
    `UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id IN (
       SELECT o.id FROM orders o
       WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.next_dispatch_at > clock_timestamp()
         AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
       ORDER BY o.ready_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING id`, [limit]);
  await Promise.all(rows.map((r) => publishDispatch(r.id)));
}
