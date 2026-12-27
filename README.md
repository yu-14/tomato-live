# Tomato Live

Order dispatch and live rider tracking for a city doing 50,000 orders a day. When food is ready, the nearest free rider is offered the order within seconds. No order goes to two riders, no rider carries more than they can, and the customer watches the rider move with an ETA.

**Live:** https://tomato-live-pink.vercel.app

**API docs:** [`/docs`](https://tomato-live-pink.vercel.app/docs) · **OpenAPI:** `/openapi.json` · **Health:** `/api/health`

## How it fits together

```
 customer / restaurant / rider / payment provider
                     │ HTTPS
        ┌────────────▼─────────────┐   READY    ┌───────────────┐
        │  API (api/index.ts)      ├───────────►│ Vercel Queues │
        │  orders · payments       │            └──────┬────────┘
        │  locations · tracking    │                   │ now, or after 30 s
        │  support · ops           │      ┌────────────▼─────────────┐
        └───┬──────────────────┬───┘      │ dispatch worker          │
            │                  │          │ (api/dispatch-worker.ts) │
   orders,  │                  │ pings    └───┬──────────────────┬───┘
   offers   │                  │              │ reserve, offer   │ nearest
        ┌───▼──────────────────┼──────────────▼───┐   ┌──────────▼───┐
        │ Postgres             └──────────────────┼──►│ Redis GEO    │
        └─────────────────────────────────────────┘   └──────────────┘
```

| Folder | Job |
|---|---|
| `src/orders` | Idempotent creation and the state machine |
| `src/dispatch` | Queue, worker, rider ranking, offers |
| `src/locations` | Rider pings and nearest-rider search |
| `src/tracking` | SSE stream and ETA |
| `src/payments` | Signed webhook |
| `src/support` | AI answers, delay reasons, ops endpoints |

## Order rules

```
PLACED ──► ACCEPTED ──► READY ──► PICKED_UP ──► DELIVERED
   └───────────┴──────────┴──► CANCELLED
```

| Step | Who | Condition |
|---|---|---|
| ACCEPTED | restaurant | payment has succeeded, otherwise 409 `PAYMENT_REQUIRED` |
| READY | restaurant | starts dispatch |
| PICKED_UP, DELIVERED | the assigned rider | |
| CANCELLED | customer | until the restaurant accepts |
| CANCELLED | restaurant | until the food is ready |
| CANCELLED | admin | until pickup |

Anything else returns 409 `ILLEGAL_TRANSITION`. An admin can also perform any legal step. All errors look like `{"error": {"code", "message", "details"}}`.

## Design questions

### How is double assignment prevented?

There is one function that assigns riders (`respondToOffer`), and it runs in one transaction:

1. Lock the order row, then the offer, then the rider. Every code path uses this order, so they cannot deadlock.
2. Check that the offer is still pending and in time, and that the order has no rider.
3. Turn the rider's reserved slot into an active order.

An offer reserves a slot when it is made, so a rider is never offered more than they can carry. If the code were ever wrong, the database would still refuse: unique indexes allow one pending and one accepted offer per order, and a `CHECK` keeps `active_orders + pending_offers <= capacity`.

### What happens when a rider accepts after the timeout?

They get 409 `OFFER_EXPIRED`. The check uses the database clock after the lock is held, so it is right even if the queue's timeout message is running late. That request also expires the offer and sends the order to the next rider, so a late tap speeds things up.

### How do location writes scale?

A ping is one Redis script call and never touches Postgres; the JWT alone identifies the rider. Each rider has one entry that is overwritten, so storage depends on riders and not on pings. 3,000 riders pinging every 5 s is 600 writes a second, which is small for one Redis node. Beyond that, split the GEO key by city. The trade-off is that there is no location history.

### What if a queue message is lost or delivered twice?

`next_dispatch_at` is saved in the same transaction as READY, so the queue message is only a hint. A sweep, triggered by rider pings at most every 2 s, republishes anything overdue. A duplicate message finds the order not due and does nothing.

### Why can the AI not invent a status?

Gemini must call a tool before it answers, and the tools only read orders the caller may see. The reply is then checked: if it claims a status the order has not reached, or a number of minutes no tool returned, a template built from the same data replaces it. The template also covers Gemini being down or out of quota. `status`, `eta_minutes` and `delay` in the response always come from the database.

## Tracking

`GET /api/orders/:id/track` is Server-Sent Events. Browsers pass the token as `?token=`.

```js
const live = new EventSource(`/api/orders/${id}/track?token=${token}`);
live.onmessage = (e) => {
  const { type, status, rider_location, eta_minutes } = JSON.parse(e.data);
  if (status === 'DELIVERED' || status === 'CANCELLED') live.close();
};
```

`type` is `snapshot`, `status`, `location` or `eta`, and every event has the full current state. Streams end after about 280 s because Vercel limits functions to 300 s; `EventSource` reconnects and gets a new snapshot.

## Extras

- **Batching:** a rider already heading to the same restaurant, with a drop-off within 2 km, is preferred over a slightly closer rider. Offers show `batched: true`.
- **Surge:** when waiting orders outnumber free slots, dispatch searches 1.5 times wider and batches more readily. See `GET /api/ops/surge`.
- **Rate limits:** support 30/min per user, login 20/min per IP, pings 100 per 10 s. Exceeding one returns 429 with `Retry-After`. Ping and order limits are counted per server instance to save Redis commands.
- **Delay reasons:** `GET /api/ops/delays` groups late orders by cause.

## Run it

Needs Node 22, `gcc` and `make`. The first install compiles Redis, which can take several minutes.

```bash
npm install
npm run dev:local   # real Postgres and Redis, no setup: http://localhost:3000/docs
npm test            # includes the dispatch race tests
npm run simulate    # 200 orders, 100 moving riders, against localhost:3000
```

Against a deployment, at the evaluation load:

```bash
BASE_URL=https://tomato-live-pink.vercel.app ORDERS=300 RIDERS=100 DURATION=120 npm run simulate
```

The simulator double-clicks every order, sends repeated and forged accepts, ignores some offers, and exits 1 on any double assignment, capacity breach or undelivered order.

| Run | Orders | Riders | Delivered | Violations | Requests p95 |
|---|---|---|---|---|---|
| Local, 40 s of arrivals | 300 | 100 | 300 | 0 | 16 ms |
| **Live on Vercel, 45 s of arrivals** | 300 | 100 | 300 | 0 | 297 ms |

## Deploy to Vercel

1. Import the repo, then add **Neon** (Postgres) and **Upstash** (Redis) from the Storage tab, both in US East.
2. Set the variables from `.env.example`. `PAYMENT_WEBHOOK_SECRET` must be `whsec_aiopen_r2_test` for the evaluation tests.
3. Deploy. The build applies `sql/schema.sql`, which is safe to repeat.

`EVAL_ENABLED=true` lets anyone create test actors, though never admins. Turn it off after the evaluation.

## Known limits

- Distances are straight lines with a road factor, not routed.
- The contract has no menu, so item prices come from the request. An item without a price costs ₹199.
- After 60 failed attempts dispatch stops, and an admin can restart it with `POST /api/ops/orders/:id/redispatch`.
- Vercel Queues is in beta.
