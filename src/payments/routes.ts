import { Hono } from 'hono';
import { z } from 'zod';
import { config } from '../config.js';
import { tx } from '../db.js';
import { ApiError, notFound } from '../errors.js';
import { bumpOrder } from '../locations/store.js';
import { parse } from '../validate.js';
import { verifySignature } from './signature.js';

export const webhookSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1),
  data: z.object({ order_id: z.string().min(1), amount: z.number() }),
});

export const paymentRoutes = new Hono().post('/webhook', async (c) => {
  const raw = await c.req.text(); // the signature covers the exact bytes, so verify before parsing
  if (!verifySignature(raw, c.req.header('x-signature'), config.webhookSecret)) {
    throw new ApiError(401, 'INVALID_SIGNATURE', 'Webhook signature is missing, wrong or too old');
  }
  let json: unknown;
  try { json = JSON.parse(raw); } catch { throw new ApiError(400, 'INVALID_JSON', 'Request body must be valid JSON'); }
  const type = (json as { type?: unknown } | null)?.type;
  if (typeof type === 'string' && type !== 'payment.succeeded') return c.json({ received: true, ignored: true });
  const event = parse(webhookSchema, json);

  const result = await tx(async (t) => {
    const [order] = await t.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [event.data.order_id]);
    if (!order) throw notFound('Order');
    const amountPaise = Math.round(event.data.amount * 100);
    const [seen] = await t.query('SELECT order_id FROM payment_events WHERE id = $1', [event.id]);
    if (seen) return { duplicate: true, status: order.status, payment_status: order.payment_status };
    if (amountPaise !== order.total_paise) {
      throw new ApiError(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total', { expected: order.total_paise / 100, received: event.data.amount });
    }
    const inserted = await t.query(
      'INSERT INTO payment_events (id, order_id, amount_paise) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id', [event.id, order.id, amountPaise]);
    if (!inserted.length) return { duplicate: true, status: order.status, payment_status: order.payment_status };
    // Money for a cancelled order is owed back; it never revives the order.
    const [updated] = await t.query(
      `UPDATE orders SET paid_at = COALESCE(paid_at, clock_timestamp()),
         payment_status = CASE WHEN status = 'CANCELLED' THEN 'REFUND_DUE' ELSE 'PAID' END
       WHERE id = $1 RETURNING status, payment_status`, [order.id]);
    return { duplicate: false, status: updated!.status, payment_status: updated!.payment_status };
  });
  if (!result.duplicate) await bumpOrder(event.data.order_id);
  return c.json({ received: true, order_id: event.data.order_id, ...result });
});
