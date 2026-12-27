-- Idempotent: safe to run on every deploy.
CREATE TABLE IF NOT EXISTS actors (
  id            text PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS riders (
  id             text PRIMARY KEY REFERENCES actors(id),
  capacity       int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders  int NOT NULL DEFAULT 0 CHECK (active_orders >= 0),
  pending_offers int NOT NULL DEFAULT 0 CHECK (pending_offers >= 0),
  -- The last line of defence for M4: no code path can overload a rider.
  CONSTRAINT rider_within_capacity CHECK (active_orders + pending_offers <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id                text PRIMARY KEY,
  customer_id       text NOT NULL REFERENCES actors(id),
  restaurant_id     text NOT NULL REFERENCES actors(id),
  rider_id          text REFERENCES riders(id),
  status            text NOT NULL DEFAULT 'PLACED'
                    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status    text NOT NULL DEFAULT 'PENDING'
                    CHECK (payment_status IN ('PENDING','PAID','REFUND_DUE')),
  items             jsonb NOT NULL,
  total_paise       bigint NOT NULL CHECK (total_paise > 0),
  pickup_lat        double precision NOT NULL,
  pickup_lng        double precision NOT NULL,
  dropoff_lat       double precision NOT NULL,
  dropoff_lng       double precision NOT NULL,
  idempotency_key   text NOT NULL,
  request_hash      text NOT NULL,
  -- Durable record that dispatch is due. Commits together with READY.
  next_dispatch_at  timestamptz,
  dispatch_attempts int NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  paid_at           timestamptz,
  accepted_at       timestamptz,
  ready_at          timestamptz,
  assigned_at       timestamptz,
  picked_up_at      timestamptz,
  delivered_at      timestamptz,
  cancelled_at      timestamptz,
  UNIQUE (customer_id, idempotency_key),
  CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS orders_dispatch_due ON orders (next_dispatch_at)
  WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders (rider_id)
  WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS offers (
  id           text PRIMARY KEY,
  order_id     text NOT NULL REFERENCES orders(id),
  rider_id     text NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','DECLINED','REVOKED')),
  distance_m   int NOT NULL,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- One open offer and one winner per order, whatever the application does.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider ON offers (rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  order_id    text NOT NULL REFERENCES orders(id),
  amount_paise bigint NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
