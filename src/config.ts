/** Environment is read lazily so tests and scripts can set it before first use. */
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export const config = {
  get databaseUrl() { return process.env.DATABASE_URL || required('POSTGRES_URL'); },
  // Upstash's Vercel integration names the TCP url KV_URL or REDIS_URL.
  get redisUrl() { return process.env.REDIS_URL || required('KV_URL'); },
  get jwtSecret() { return required('JWT_SECRET'); },
  get webhookSecret() { return required('PAYMENT_WEBHOOK_SECRET'); },
  get evalEnabled() { return process.env.EVAL_ENABLED === 'true'; },
  get geminiKey() { return process.env.GEMINI_API_KEY || ''; },
  /** Tried in order: the light model is quicker and less often overloaded on the free tier. */
  get geminiModels() { return (process.env.GEMINI_MODEL || 'gemini-flash-lite-latest,gemini-flash-latest').split(',').map((m) => m.trim()); },
  get offerTtlSeconds() { return Number(process.env.OFFER_TTL_SECONDS || 30); },
  riderOfflineMs: 60_000,
  webhookToleranceSeconds: 300,
  /** After this many tries (10 minutes or more) dispatch stops and ops takes over. */
  dispatchMaxAttempts: 60,
  streamMaxMs: 280_000,
};
