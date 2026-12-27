import { Hono } from 'hono';
import { requireRole, type Env } from '../auth/middleware.js';
import { inBackground } from '../background.js';
import { forbidden } from '../errors.js';
import { ping } from '../locations/store.js';
import { serializeOrder } from '../orders/service.js';
import { parseBody, pointSchema } from '../validate.js';
import { openOffers, respondToOffer } from './offers.js';
import { sweep } from './worker.js';

export const riderRoutes = new Hono<Env>()
  .use('/:id/*', requireRole('rider'), async (c, next) => {
    if (c.req.param('id') !== c.get('actor').id) throw forbidden('You can only act as yourself');
    await next();
  })
  .post('/:id/location', async (c) => {
    const point = await parseBody(c, pointSchema);
    const { sweepDue } = await ping(c.get('actor').id, point);
    if (sweepDue) inBackground('sweep', sweep());
    return c.json({ ok: true });
  })
  .get('/:id/offers', async (c) => c.json({ offers: await openOffers(c.get('actor').id) }))
  .post('/:id/offers/:offerId/accept', async (c) => {
    const order = await respondToOffer(c.get('actor').id, c.req.param('offerId'), 'accept');
    return c.json({ offer_id: c.req.param('offerId'), order_id: order.id, status: 'ACCEPTED', order: serializeOrder(order) });
  })
  .post('/:id/offers/:offerId/decline', async (c) => {
    const order = await respondToOffer(c.get('actor').id, c.req.param('offerId'), 'decline');
    return c.json({ offer_id: c.req.param('offerId'), order_id: order.id, status: 'DECLINED' });
  });
