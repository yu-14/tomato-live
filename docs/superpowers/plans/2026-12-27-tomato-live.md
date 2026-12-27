# Tomato Live Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A deployed backend that takes paid orders, dispatches them to riders without double assignment, and streams live tracking.

**Architecture:** One Hono app plus one queue-consumer function on Vercel. Postgres holds orders, offers and rider load; Redis holds rider positions. `orders.next_dispatch_at` commits with READY and is the durable record that dispatch is due, so queue messages are only hints and a lost one is recovered by a sweep.

**Tech Stack:** TypeScript, Node 22, Hono, Zod, pg, ioredis, @vercel/queue, Vitest, embedded-postgres, redis-memory-server

**Spec:** docs/superpowers/specs/2026-12-27-tomato-live-design.md

## Global Constraints

- Statuses: PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED
- Errors: `{"error": {"code", "message", "details"}}`
- Offer lifetime 30 s; riders offline after 60 s of silence; webhook tolerance 300 s
- Contract paths and eval response fields exactly as in the brief; order JSON has `id`, `status`, `total`
- Dispatch runs only in the queue consumer
- Lock order everywhere: order row, then offer row, then rider row
- Expiry is judged with `clock_timestamp()`, never the app clock
- No secrets in git

## Review Focus

- Queue message lost or delivered twice: the order is still dispatched, once (Task 4)
- Order cancelled while an offer is open: the accept gets 409 and the rider's slot is freed (Task 4)
- Payment arriving for a cancelled order: recorded, order stays CANCELLED (Task 3)
- Tracking opened after delivery: one final event, then the stream closes (Task 5)
- Support question about someone else's order: refused without revealing its status (Task 6)

---

### Task 1: Foundation, auth and eval actors

**Files:** `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/{config,db,redis,errors,app}.ts`, `src/auth/{tokens,middleware,routes}.ts`, `src/eval/routes.ts`, `sql/schema.sql`, `scripts/migrate.ts`, `test/{global-setup,helpers}.ts`, `test/auth.test.ts`

**Produces:** `query(sql, params)`, `tx(fn)`, `redis`, `ApiError(status, code, message, details?)`, `requireRole(...roles)`, `c.get('actor'): {id, role}`, `createApp(): Hono`

- [ ] Tests: missing token 401, wrong role 403, malformed body 400, all in the error format; register refuses `admin`; eval returns the exact shape and is 404 when its flag is off
- [ ] Implement, run `npm test`, commit

### Task 2: Orders and state machine

**Files:** `src/orders/{state,service,routes}.ts`, `test/orders.test.ts`

**Produces:** `createOrder(actor, key, body)`, `transition(actor, orderId, to)`, `getOrderFor(actor, orderId)`, `serializeOrder(row)`

- [ ] Tests: 20 parallel creates with one key give one order; same key with a new body 409; missing key 400; ACCEPTED before payment 409; every illegal transition 409; cancellation rules by role; strangers get 403
- [ ] Implement, run, commit

### Task 3: Payment webhook

**Files:** `src/payments/{signature,routes}.ts`, `test/payments.test.ts`

**Produces:** `verifySignature(raw, header, secret, nowSec): boolean`

- [ ] Tests: forged, tampered, stale and missing signatures 401; same event 10 times in parallel has one effect; wrong amount 422; cancelled order stays CANCELLED
- [ ] Implement, run, commit

### Task 4: Locations and dispatch

**Files:** `src/locations/{store,routes}.ts`, `src/dispatch/{queue,worker,offers,ranking,routes}.ts`, `api/dispatch-worker.ts`, `test/{locations,dispatch,ranking}.test.ts`

**Produces:** `ping(riderId, lat, lng)`, `nearby(lat, lng, radiusM): {id, distanceM}[]`, `dispatchOrder(orderId)`, `acceptOffer(riderId, offerId)`, `sweep()`, `publishDispatch(orderId, delaySec)`

- [ ] Tests: nearest first; silent rider excluded; 50 parallel accepts give one success; late accept 409 `OFFER_EXPIRED` and the order moves on; load never exceeds capacity with 60 orders and 10 riders; 10 parallel dispatches create one offer; lost message recovered by sweep; cancel during offer; batching and surge ranking
- [ ] Implement, run, commit locations and dispatch separately

### Task 5: Tracking and ETA

**Files:** `src/tracking/{eta,routes}.ts`, `test/tracking.test.ts`

**Produces:** `computeEta(order, riderPos): {eta_seconds, eta_at} | null`

- [ ] Tests: snapshot on connect; status and location events arrive; ETA falls as the rider approaches; delivered order gets a final event and a closed stream; strangers 403
- [ ] Implement, run, commit

### Task 6: AI support and delay reasons

**Files:** `src/support/{delays,tools,gemini,service,routes}.ts`, `test/support.test.ts`

**Produces:** `classifyDelay(facts): {reason, late, detail}`, `ask(actor, question, orderId?)`

- [ ] Tests: each delay reason; an answer contradicting the database is replaced by the template; Gemini failure falls back; another customer's order refused; `GET /api/ops/delays` is admin only
- [ ] Implement, run, commit

### Task 7: Rate limits, docs, simulator, deployment

**Files:** `src/ratelimit.ts`, `src/docs.ts`, `scripts/simulate.ts`, `api/index.ts`, `vercel.json`, `.env.example`, `README.md`, `.github/workflows/ci.yml`

- [ ] Tests: 429 with `Retry-After`; `/docs` lists every contract path
- [ ] Simulator runs over HTTP with 100 riders and 200 orders (configurable to 300 in 2 minutes) and exits non-zero on any violation
- [ ] Deploy, run the simulator against the live URL, record the result in the README, commit
