import type { Row } from '../db.js';
import { distanceM } from '../geo.js';
import { positionsOf, type RiderPosition } from '../locations/store.js';
import type { Point } from '../validate.js';

const SPEED_MPS = 22 / 3.6; // average city scooter speed
const ROAD_FACTOR = 1.3; // streets are longer than the straight line
export const PREP_SECONDS = 15 * 60;
const FIND_RIDER_SECONDS = 5 * 60; // assignment plus the ride to the restaurant
const HANDOVER_SECONDS = 2 * 60;

export const travelSeconds = (a: Point, b: Point) => (distanceM(a, b) * ROAD_FACTOR) / SPEED_MPS;
const since = (t: Date | null, now: number) => (t ? Math.max(0, (now - t.getTime()) / 1000) : 0);

export async function riderPosition(o: Row): Promise<RiderPosition | null> {
  if (!o.rider_id) return null;
  try {
    return (await positionsOf([o.rider_id])).get(o.rider_id) ?? null;
  } catch (err) {
    console.error('rider position unavailable', err);
    return null; // the order itself is still worth returning
  }
}

/** Seconds until delivery, or null once the order is finished. */
export function computeEta(o: Row, rider: Point | null, now = Date.now()): number | null {
  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff = { lat: o.dropoff_lat, lng: o.dropoff_lng };
  const trip = travelSeconds(pickup, dropoff);
  switch (o.status) {
    case 'PICKED_UP':
      return Math.round(rider ? travelSeconds(rider, dropoff) : Math.max(60, trip - since(o.picked_up_at, now)));
    case 'READY':
      return Math.round((o.rider_id && rider ? travelSeconds(rider, pickup) : FIND_RIDER_SECONDS) + HANDOVER_SECONDS + trip);
    case 'ACCEPTED':
      return Math.round(Math.max(60, PREP_SECONDS - since(o.accepted_at, now)) + FIND_RIDER_SECONDS + HANDOVER_SECONDS + trip);
    case 'PLACED':
      return Math.round(PREP_SECONDS + FIND_RIDER_SECONDS + HANDOVER_SECONDS + trip);
    default:
      return null;
  }
}

export function etaFields(o: Row, rider: Point | null, now = Date.now()) {
  const s = computeEta(o, rider, now);
  return { eta_seconds: s, eta_minutes: s === null ? null : Math.ceil(s / 60), eta_at: s === null ? null : new Date(now + s * 1000) };
}
