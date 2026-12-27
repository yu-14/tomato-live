import { config } from '../config.js';
import { redis } from '../redis.js';
import type { Point } from '../validate.js';

const GEO = 'riders:geo'; // GEO set: rider -> position
const SEEN = 'riders:seen'; // sorted set: rider -> last ping in ms
const SWEEP = 'dispatch:sweep-lock';

export type RiderPosition = Point & { last_seen_at: Date; online: boolean };
export type Nearby = { id: string; distanceM: number };

/**
 * One round trip per ping. Each rider owns one entry that is overwritten, so storage grows
 * with riders and not with pings. Also tells one caller every 2 s that a sweep is due.
 */
const PING = `
redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[3], ARGV[1])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[1])
if redis.call('SET', KEYS[3], '1', 'NX', 'PX', 2000) then return 1 end
return 0`;

export async function ping(riderId: string, p: Point, now = Date.now()): Promise<{ sweepDue: boolean }> {
  const due = await redis().eval(PING, 3, GEO, SEEN, SWEEP, riderId, p.lng, p.lat, now);
  return { sweepDue: due === 1 };
}

/** Online riders within the radius, nearest first. */
export async function nearby(center: Point, radiusM: number, now = Date.now()): Promise<Nearby[]> {
  const found = (await redis().call('GEOSEARCH', GEO, 'FROMLONLAT', center.lng, center.lat,
    'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', 500, 'WITHDIST')) as [string, string][];
  if (!found.length) return [];
  const seen = await redis().zmscore(SEEN, ...found.map(([id]) => id));
  return found
    .filter((_, i) => seen[i] != null && now - Number(seen[i]) <= config.riderOfflineMs)
    .map(([id, d]) => ({ id, distanceM: Number(d) }));
}

function toPosition(pos: [string, string] | null | undefined, seen: string | null | undefined): RiderPosition | null {
  if (!pos || !seen) return null;
  return {
    lat: Number(Number(pos[1]).toFixed(6)), lng: Number(Number(pos[0]).toFixed(6)),
    last_seen_at: new Date(Number(seen)), online: Date.now() - Number(seen) <= config.riderOfflineMs,
  };
}

export async function positionsOf(riderIds: string[]): Promise<Map<string, RiderPosition>> {
  if (!riderIds.length) return new Map();
  const [pos, seen] = await Promise.all([redis().geopos(GEO, ...riderIds), redis().zmscore(SEEN, ...riderIds)]);
  const found = riderIds.map((id, i) => [id, toPosition(pos[i] as [string, string] | null, seen[i])] as const);
  return new Map(found.filter((e): e is readonly [string, RiderPosition] => e[1] !== null));
}

export const onlineRiderIds = (now = Date.now()): Promise<string[]> =>
  redis().zrange(SEEN, now - config.riderOfflineMs, '+inf', 'BYSCORE');

const WATCH = `
local pos, seen = false, false
if ARGV[1] ~= '' then
  pos = redis.call('GEOPOS', KEYS[2], ARGV[1])[1]
  seen = redis.call('ZSCORE', KEYS[3], ARGV[1])
end
return {redis.call('GET', KEYS[1]) or '0', pos, seen}`;

/** Everything a tracking stream needs per tick, in one command. */
export async function watch(orderId: string, riderId: string | null): Promise<{ version: string; position: RiderPosition | null }> {
  const [version, pos, seen] = (await redis().eval(WATCH, 3, `order:ver:${orderId}`, GEO, SEEN, riderId ?? '')) as
    [string, [string, string] | null, string | null];
  return { version, position: toPosition(pos, seen) };
}

/** Counter that tracking streams watch, so they only read Postgres when something changed. */
export async function bumpOrder(orderId: string): Promise<void> {
  try {
    await redis().multi().incr(`order:ver:${orderId}`).expire(`order:ver:${orderId}`, 86_400).exec();
  } catch (err) {
    console.error('could not bump order version', err); // streams also re-read Postgres periodically
  }
}

/** Drops riders that have been silent for an hour so the GEO set stays small. */
export async function forgetSilentRiders(now = Date.now()): Promise<number> {
  const stale = await redis().zrange(SEEN, '-inf', now - 3_600_000, 'BYSCORE', 'LIMIT', 0, 500);
  if (stale.length) await redis().multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
  return stale.length;
}
