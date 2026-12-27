# Tomato Live: design

## Intent
Backend for a food-delivery city doing 50,000 orders a day. When food is ready, the
nearest free rider is assigned within seconds, and the customer watches the rider move
with an ETA. It is judged by an automated simulator (100 riders, 300 orders in 2 minutes)
and a walkthrough.

## Goals
- Meet M1-M7, G1, G2 and the required API contract exactly.
- Zero double assignments, and never more orders on a rider than their capacity.
- Run publicly on free tiers.
- Bonus: batching two orders on one route, surge-aware assignment, rate limiting.

## Non-goals
A frontend, real payments, real road routing, multi-city support.

## Anti-goals
Dispatch inside the HTTP request; an AI answer that states a status not in the database;
rate limits that block the evaluation simulator.

## Approaches
| | Trade-off |
|---|---|
| **A. Postgres + Redis + Vercel Queues (chosen)** | Postgres enforces assignment rules, Redis absorbs pings. Two services to configure. |
| B. Postgres only | Simplest, but every ping hits the main database. |
| C. Redis only | Fastest, but orders and payments lose durable transactions. |

## Platform
One TypeScript app on Vercel Hobby, with Neon Postgres and Upstash Redis.
Limits that shape the design: functions run for at most 300 s, cron runs at most daily,
Vercel Queues is in beta, Upstash allows 500K commands a month.

## Modules
- **auth**: JWT with role and actor id. Errors are always `{"error": {"code", "message", "details"}}`.
- **orders**: creation, state machine, reads limited to the parties on the order.
- **dispatch**: queue consumer, offers, accept.
- **locations**: ping ingestion and nearest-rider search.
- **tracking**: SSE and ETA.
- **payments**: signed webhook.
- **support**: Gemini with tools, and delay classification for ops.
- **eval**: `POST /api/eval/actors`, enabled by an env flag. Never creates admins.

## State machine
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, plus CANCELLED.
- Restaurant: ACCEPTED (only once paid), READY. Assigned rider: PICKED_UP, DELIVERED.
- Cancel: customer from PLACED; restaurant from PLACED or ACCEPTED; admin until pickup.
- Any other transition returns 409. Updates run under a row lock.
- Cancelling closes open offers and frees the rider's slot.

## Idempotent creation
Unique (customer_id, idempotency_key) with a hash of the body. Same key and body returns the
original order. Same key with a different body returns 409. A missing key returns 400.

## Dispatch
1. READY commits together with a dispatch job row (outbox), then publishes to the queue.
   Unpublished jobs are swept by later traffic, so a failed publish loses nothing.
2. The worker locks the order, finds nearby online riders in Redis, and picks the nearest
   with spare capacity who has not already been offered this order.
3. It inserts an offer with `expires_at = now() + 30 s` and publishes a delayed message.
4. On timeout the offer expires and the next rider is tried. If nobody is available it
   retries with a wider radius.

Open offers count against capacity, so a rider is never offered more than they can carry.

**Accept** is one transaction. It locks the order, then the rider, and checks that the offer
is pending, that `now() < expires_at`, that the order is unassigned, and that load is below
capacity. Every path takes locks in that order to avoid deadlocks. Backstops: a partial
unique index allowing one pending offer per order, one accepted offer per order, and a
CHECK that a rider's load never exceeds capacity.

**Late accept**: 409 OFFER_EXPIRED, judged by the database clock, even if the timeout
message has not run yet. Repeating a successful accept returns the same success.

## Locations
One Lua script per ping updates the GEO entry, last-seen time and latest position.
Storage grows with riders, not pings. Riders silent for 60 s are excluded from searches.

## Tracking
SSE sends a snapshot, then status, location and ETA changes, with heartbeats. The stream
closes before the 300 s limit and the client reconnects and gets a fresh snapshot.
ETA = remaining distance x road factor / speed, plus remaining prep and handover time.

## Payments
HMAC-SHA256 over `<t>.<raw body>`, compared in constant time, with a 5-minute tolerance.
Event ids are unique, so a replayed event has no second effect. The amount must match the
order total. Payment marks the order paid; the restaurant then accepts it.

## AI support
Gemini gets read-only tools scoped to the caller's own orders. The status in the response
comes from the database, not from model text. If Gemini fails, is rate limited, or
contradicts the data, a template answers from the same facts.
Delay reasons: AWAITING_PAYMENT, RESTAURANT_ACCEPT_SLOW, KITCHEN_DELAY, NO_RIDER_AVAILABLE,
RIDER_REJECTIONS, RIDER_OFFLINE, LONG_TRANSIT, ON_TIME.

## Bonus
- Batching: prefer a rider already carrying an order from the same or a nearby restaurant
  with a similar drop-off direction, if capacity allows.
- Surge: demand/supply ratio per area widens the radius and favours batching.
- Rate limiting: Redis counters per actor, set well above simulator traffic.

## Testing
Race tests against real Postgres and Redis: parallel accepts, late accept, capacity,
duplicate creation and replayed webhooks. A simulator runs 200 orders and 100 riders and
exits non-zero on any violation.

## Left to the builder
Library choices, file layout, exact radii, speeds and rate limits.
