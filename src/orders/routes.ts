import { Hono } from 'hono';
import { requireRole, type Env } from '../auth/middleware.js';
import { query } from '../db.js';
import { ApiError } from '../errors.js';
import { etaFields, riderPosition } from '../tracking/eta.js';
import { parseBody } from '../validate.js';
import { createOrder, createOrderSchema, getOrderFor, serializeOrder, statusSchema, transition } from './service.js';

export const orderRoutes = new Hono<Env>()
  .post('/', requireRole('customer'), async (c) => {
    const key = c.req.header('idempotency-key')?.trim();
    if (!key || key.length > 255) {
      throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header of 1 to 255 characters');
    }
    const { order, replayed } = await createOrder(c.get('actor'), key, await parseBody(c, createOrderSchema));
    if (replayed) c.header('Idempotent-Replayed', 'true');
    return c.json(serializeOrder(order), replayed ? 200 : 201);
  })
  .get('/', requireRole(), async (c) => {
    const { id, role } = c.get('actor');
    const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[role];
    const rows = await query(
      `SELECT * FROM orders ${column ? `WHERE ${column} = $1` : 'WHERE $1::text IS NOT NULL'} ORDER BY created_at DESC LIMIT 50`, [id]);
    return c.json({ orders: rows.map(serializeOrder) });
  })
  .get('/:id', requireRole(), async (c) => {
    const order = await getOrderFor(c.get('actor'), c.req.param('id'));
    const position = await riderPosition(order);
    return c.json({ ...serializeOrder(order), rider_location: position, ...etaFields(order, position) });
  })
  .post('/:id/status', requireRole(), async (c) => {
    const { status } = await parseBody(c, statusSchema);
    return c.json(serializeOrder(await transition(c.get('actor'), c.req.param('id'), status)));
  });
