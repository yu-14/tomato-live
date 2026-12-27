import { waitUntil } from '@vercel/functions';

/** Work that outlives the response. On Vercel the instance is kept alive for it. */
export function inBackground(label: string, work: Promise<unknown>) {
  const guarded = work.catch((err) => console.error(`${label} failed`, err));
  if (process.env.VERCEL) waitUntil(guarded);
}
