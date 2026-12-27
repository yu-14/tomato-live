import { closeDb } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { startLocalServices } from '../scripts/local-services.js';

export default async function setup() {
  const services = await startLocalServices();
  Object.assign(process.env, {
    DATABASE_URL: services.databaseUrl,
    REDIS_URL: services.redisUrl,
    JWT_SECRET: 'test-jwt-secret-that-is-long-enough',
    PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    EVAL_ENABLED: 'true',
    ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'admin-password',
    GEMINI_API_KEY: '',
  });
  await migrate();
  await closeDb();
  return () => services.stop();
}
