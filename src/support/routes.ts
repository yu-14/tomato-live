import { Hono } from 'hono';
import { requireRole, type Env } from '../auth/middleware.js';
import { query } from '../db.js';
import { publishDispatch } from '../dispatch/queue.js';
import { searchRadius, surgeRatio } from '../dispatch/ranking.js';
import { ApiError } from '../errors.js';
import { onlineRiderIds, positionsOf } from '../locations/store.js';
import { parseBody } from '../validate.js';
import { classifyDelay } from './delays.js';
import { ask, askSchema } from './service.js';
import { MISSED_OFFERS } from './tools.js';

export const supportRoutes = new Hono<Env>().post('/ask', requireRole(), async (c) => {
  const { question, order_id } = await parseBody(c, askSchema);
  return c.json(await ask(c.get('actor'), question, order_id));
});

export const opsRoutes = new Hono<Env>()
  .use('*', requireRole('admin'))
  .get('/delays', async (c) => {
    const orders = await query(
      `SELECT o.*, ${MISSED_OFFERS} FROM orders o WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 500`);
    const positions = await positionsOf([...new Set(orders.map((o) => o.rider_id).filter(Boolean))]);
    const late = orders
      .map((o) => ({ order_id: o.id, status: o.status, ...classifyDelay(o, o.missed_offers, positions.get(o.rider_id) ?? null) }))
      .filter((d) => d.late)
      .sort((a, b) => b.delay_minutes - a.delay_minutes);
    const by_reason: Record<string, number> = {};
    for (const d of late) by_reason[d.reason] = (by_reason[d.reason] ?? 0) + 1;
    return c.json({ active_orders: orders.length, late_orders: late.length, by_reason, orders: late });
  })
  .get('/surge', async (c) => {
    const online = await onlineRiderIds();
    const [s] = await query(
      `SELECT (SELECT count(*)::int FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS waiting,
         (SELECT coalesce(sum(capacity - active_orders - pending_offers), 0)::int FROM riders WHERE id = ANY($1)) AS free`, [online]);
    const ratio = surgeRatio(s!.waiting, s!.free);
    return c.json({ waiting_orders: s!.waiting, online_riders: online.length, free_slots: s!.free, ratio, surge: ratio > 1, first_search_radius_m: searchRadius(0, ratio) });
  })
  .post('/orders/:id/redispatch', async (c) => {
    const id = c.req.param('id');
    const [order] = await query(
      `UPDATE orders SET next_dispatch_at = clock_timestamp(), dispatch_attempts = 0
       WHERE id = $1 AND status = 'READY' AND rider_id IS NULL AND next_dispatch_at IS NULL RETURNING id`, [id]);
    if (!order) throw new ApiError(409, 'NOT_STALLED', 'Only a READY order whose dispatch has stopped can be restarted');
    await publishDispatch(id);
    return c.json({ order_id: id, dispatch: 'restarted' });
  });
