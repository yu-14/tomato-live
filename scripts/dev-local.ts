import { startLocalServices } from './local-services.js';

/** The whole app on real local Postgres and Redis, with nothing to install or configure. */
const services = await startLocalServices();
const defaults = { JWT_SECRET: 'local-development-secret', PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test', EVAL_ENABLED: 'true', ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'admin-password' };
Object.assign(process.env, { ...defaults, ...process.env, DATABASE_URL: services.databaseUrl, REDIS_URL: services.redisUrl });

const { migrate } = await import('../src/migrate.js');
await migrate();
await import('../src/server.js');
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => services.stop().finally(() => process.exit(0)));
