import type { Row } from '../db.js';
import type { RiderPosition } from '../locations/store.js';
import { travelSeconds } from '../tracking/eta.js';

export const DELAY_REASONS = ['ON_TIME', 'AWAITING_PAYMENT', 'RESTAURANT_ACCEPT_SLOW', 'KITCHEN_DELAY',
  'NO_RIDER_AVAILABLE', 'RIDER_REJECTIONS', 'RIDER_OFFLINE', 'LONG_TRANSIT'] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];
export type Delay = { reason: DelayReason; late: boolean; delay_minutes: number; detail: string };

const MIN = 60;
const LIMITS = { payment: 5 * MIN, accept: 5 * MIN, kitchen: 15 * MIN, assign: 3 * MIN, transitBuffer: 10 * MIN };

/**
 * Compares the time spent in each stage with its allowance and blames the stage that overran most.
 * Rules rather than a model: ops needs the same timeline to give the same reason every time.
 */
export function classifyDelay(o: Row, missedOffers: number, rider: RiderPosition | null, now = Date.now()): Delay {
  const end = o.delivered_at ?? o.cancelled_at;
  const stop = end ? end.getTime() : now;
  const spent = (from: Date | null, to: Date | null) => (from ? ((to?.getTime() ?? stop) - from.getTime()) / 1000 : 0);
  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff = { lat: o.dropoff_lat, lng: o.dropoff_lng };

  const stages: { reason: DelayReason; over: number; detail: string }[] = [
    { reason: 'AWAITING_PAYMENT', over: spent(o.created_at, o.paid_at) - LIMITS.payment, detail: 'payment took longer than usual to be confirmed' },
    { reason: 'RESTAURANT_ACCEPT_SLOW', over: spent(o.paid_at, o.accepted_at) - LIMITS.accept, detail: 'the restaurant was slow to accept the order' },
    { reason: 'KITCHEN_DELAY', over: spent(o.accepted_at, o.ready_at) - LIMITS.kitchen, detail: 'the kitchen needed longer than usual to prepare the food' },
    missedOffers >= 2
      ? { reason: 'RIDER_REJECTIONS', over: spent(o.ready_at, o.assigned_at) - LIMITS.assign, detail: 'several riders did not take the order' }
      : { reason: 'NO_RIDER_AVAILABLE', over: spent(o.ready_at, o.assigned_at) - LIMITS.assign, detail: 'no rider was free nearby when the food was ready' },
    !end && o.assigned_at && !rider?.online
      ? { reason: 'RIDER_OFFLINE', over: spent(o.assigned_at, null) - travelSeconds(pickup, dropoff) - LIMITS.transitBuffer, detail: "we have lost contact with the rider's phone" }
      : { reason: 'LONG_TRANSIT', over: spent(o.assigned_at, o.delivered_at) - travelSeconds(pickup, dropoff) - LIMITS.transitBuffer, detail: 'the ride is taking longer than expected' },
  ];
  const worst = stages.reduce((a, b) => (b.over > a.over ? b : a));
  if (worst.over <= 0) return { reason: 'ON_TIME', late: false, delay_minutes: 0, detail: 'the order is within its expected times' };
  return { reason: worst.reason, late: true, delay_minutes: Math.ceil(worst.over / 60), detail: worst.detail };
}
