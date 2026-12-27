import { distanceM } from '../geo.js';
import type { Point } from '../validate.js';

export type Candidate = {
  id: string;
  distanceM: number;
  /** Ignored an offer in the last minute. */
  unresponsive: boolean;
  /** Orders this rider has accepted but not picked up yet. */
  waitingPickups: { pickup: Point; dropoff: Point }[];
};
export type Ranked = { id: string; distanceM: number; batched: boolean };

export const MAX_RADIUS_M = 15_000;
const SAME_PICKUP_M = 300;
const SIMILAR_DROPOFF_M = 2_000;

/** Waiting orders per free slot. Above 1, demand exceeds supply. */
export function surgeRatio(waitingOrders: number, freeSlots: number): number {
  return waitingOrders / Math.max(1, freeSlots);
}

/** Search wider on each retry, and wider still in a surge. */
export function searchRadius(attempts: number, surge: number): number {
  const base = [5_000, 8_000, 12_000][attempts] ?? MAX_RADIUS_M;
  return Math.min(MAX_RADIUS_M, surge > 1 ? base * 1.5 : base);
}

/**
 * Nearest first. A rider already heading to the same restaurant with a drop-off nearby goes
 * ahead of a closer rider only if the detour is small; in a surge, a bigger one is worth it
 * because it keeps the other rider free.
 */
export function rank(candidates: Candidate[], order: { pickup: Point; dropoff: Point }, surge: number): Ranked[] {
  const canBatch = (c: Candidate) => c.waitingPickups.some((o) =>
    distanceM(o.pickup, order.pickup) <= SAME_PICKUP_M && distanceM(o.dropoff, order.dropoff) <= SIMILAR_DROPOFF_M);
  const bonus = surge > 1 ? 1_500 : 300;
  return candidates
    .map((c) => ({ id: c.id, distanceM: c.distanceM, unresponsive: c.unresponsive, batched: canBatch(c) }))
    .sort((a, b) => Number(a.unresponsive) - Number(b.unresponsive)
      || (a.distanceM - (a.batched ? bonus : 0)) - (b.distanceM - (b.batched ? bonus : 0)))
    .map(({ id, distanceM, batched }) => ({ id, distanceM, batched }));
}
