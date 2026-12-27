import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { requireRole, type Env } from '../auth/middleware.js';
import { config } from '../config.js';
import { query } from '../db.js';
import { watch } from '../locations/store.js';
import { getOrderFor } from '../orders/service.js';
import { isTerminal } from '../orders/state.js';
import { etaFields, riderPosition } from './eta.js';

const TICK_MS = 1000;
const HEARTBEAT_TICKS = 15;
const REREAD_TICKS = 10; // safety net in case a version bump was lost

/**
 * Each message carries the full current state plus a `type`, so a client that reconnects
 * (streams end just before the platform's 300 s limit) needs no replay.
 */
export const trackingRoutes = new Hono<Env>().get('/:id/track', requireRole(), async (c) => {
  let order = await getOrderFor(c.get('actor'), c.req.param('id'));
  // Read the version before the order state that is sent, so a change in between is noticed next tick.
  let version = await watch(order.id, null).then((w) => w.version, () => '');
  order = await getOrderFor(c.get('actor'), order.id);
  let position = await riderPosition(order);
  c.header('Cache-Control', 'no-cache, no-transform');
  c.header('X-Accel-Buffering', 'no');

  return streamSSE(c, async (stream) => {
    let id = 0, sentEta: number | null = null;
    const send = (type: 'snapshot' | 'status' | 'location' | 'eta') => {
      const eta = etaFields(order, position);
      sentEta = eta.eta_minutes;
      return stream.writeSSE({
        id: String(++id), retry: 1000,
        data: JSON.stringify({ type, order_id: order.id, status: order.status, rider_id: order.rider_id, rider_location: position, ...eta, at: new Date() }),
      });
    };

    await send('snapshot');
    const deadline = Date.now() + config.streamMaxMs;
    for (let tick = 1; !isTerminal(order.status) && !stream.aborted && Date.now() < deadline; tick++) {
      await stream.sleep(TICK_MS);
      if (stream.aborted) return;
      const seen = await watch(order.id, order.rider_id).catch(() => null);

      if (!seen || seen.version !== version || tick % REREAD_TICKS === 0) {
        const [fresh] = await query('SELECT * FROM orders WHERE id = $1', [order.id]);
        const changed = fresh!.status !== order.status || fresh!.rider_id !== order.rider_id || fresh!.payment_status !== order.payment_status;
        if (seen) version = seen.version;
        order = fresh!;
        if (changed) {
          position = await riderPosition(order);
          await send('status');
          continue;
        }
      }
      if (seen?.position && seen.position.last_seen_at.getTime() !== position?.last_seen_at.getTime()) {
        position = seen.position;
        await send('location');
      } else if (etaFields(order, position).eta_minutes !== sentEta) {
        await send('eta');
      } else if (tick % HEARTBEAT_TICKS === 0) {
        await stream.write(': keep-alive\n\n');
      }
    }
  });
});
