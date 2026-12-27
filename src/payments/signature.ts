import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

/** Header format: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` */
export function verifySignature(raw: string, header: string | undefined, secret: string, nowSec = Date.now() / 1000): boolean {
  const parts = (header ?? '').split(',').map((p) => p.trim().split('=') as [string, string?]);
  const t = parts.find(([k]) => k === 't')?.[1];
  if (!t || !/^\d{1,12}$/.test(t)) return false;
  // The timestamp is part of the signed text, so an old capture cannot be given a new one.
  if (Math.abs(nowSec - Number(t)) > config.webhookToleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${raw}`).digest();
  return parts.some(([k, v]) => k === 'v1' && !!v && /^[0-9a-f]{64}$/i.test(v) && timingSafeEqual(Buffer.from(v, 'hex'), expected));
}
