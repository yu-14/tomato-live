import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { authRoutes } from './auth/routes.js';
import { riderRoutes } from './dispatch/routes.js';
import { docsRoutes } from './docs.js';
import { ApiError, notFound } from './errors.js';
import { evalRoutes } from './eval/routes.js';
import { query } from './db.js';
import { orderRoutes } from './orders/routes.js';
import { paymentRoutes } from './payments/routes.js';
import { opsRoutes, supportRoutes } from './support/routes.js';
import { trackingRoutes } from './tracking/routes.js';
import { clientIp, limits, rateLimit } from './ratelimit.js';
import { redis } from './redis.js';

export function createApp() {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json(err.toJSON(), err.status);
    console.error('unhandled error', c.req.method, c.req.path, err);
    return c.json(new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong').toJSON(), 500);
  });
  app.notFound((c) => c.json(notFound('Route').toJSON(), 404));

  app.use('/api/*', cors({ origin: '*', exposeHeaders: ['Retry-After', 'Idempotent-Replayed'] }));
  app.use('/api/auth/login', rateLimit(limits.login, clientIp));
  app.use('/api/auth/register', rateLimit(limits.login, clientIp));
  app.use('/api/eval/*', rateLimit(limits.evalActors, clientIp));
  app.use('/api/support/*', rateLimit(limits.support));
  app.use('/api/riders/:id/location', rateLimit(limits.location));
  app.use('/api/orders/*', rateLimit(limits.general));

  app.get('/api/health', async (c) => {
    const up = (p: Promise<unknown>) => p.then(() => true, () => false);
    const [postgres, redisUp] = await Promise.all([up(query('SELECT 1')), up(redis().ping())]);
    return c.json({ ok: postgres && redisUp, postgres, redis: redisUp }, postgres && redisUp ? 200 : 503);
  });

  app.route('/', docsRoutes);
  app.route('/api/auth', authRoutes);
  app.route('/api/eval', evalRoutes);
  app.route('/api/orders', orderRoutes);
  app.route('/api/payments', paymentRoutes);
  app.route('/api/riders', riderRoutes);
  app.route('/api/orders', trackingRoutes);
  app.route('/api/support', supportRoutes);
  app.route('/api/ops', opsRoutes);
  return app;
}
