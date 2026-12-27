import { redis } from '../redis.js';

/** Counter that tracking streams watch, so they only read Postgres when something changed. */
export async function bumpOrder(orderId: string): Promise<void> {
  try {
    await redis().multi().incr(`order:ver:${orderId}`).expire(`order:ver:${orderId}`, 86_400).exec();
  } catch (err) {
    console.error('could not bump order version', err); // streams also re-read Postgres periodically
  }
}
