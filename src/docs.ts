import { Hono } from 'hono';
import { z } from 'zod';
import { loginSchema, registerSchema } from './auth/routes.js';
import { actorsSchema } from './eval/routes.js';
import { createOrderSchema, statusSchema } from './orders/service.js';
import { STATUSES } from './orders/state.js';
import { webhookSchema } from './payments/routes.js';
import { DELAY_REASONS } from './support/delays.js';
import { askSchema } from './support/service.js';
import { pointSchema } from './validate.js';

// Request bodies come from the same schemas that validate them, so the docs cannot drift.
const body = (schema: z.ZodType) => ({ required: true, content: { 'application/json': { schema: z.toJSONSchema(schema, { io: 'input', target: 'openapi-3.0' }) } } });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const ok = (description: string, schema: object = { type: 'object' }) => ({ description, content: { 'application/json': { schema } } });
const ERRORS: Record<number, string> = {
  400: 'Invalid request', 401: 'Missing or invalid token', 403: 'Wrong role or not your resource',
  404: 'Not found', 409: 'Conflicts with the current state', 422: 'Amount mismatch', 429: 'Rate limited',
};
const fail = (...codes: number[]) => Object.fromEntries(codes.map((c) => [c, ok(ERRORS[c]!, ref('Error'))]));
const param = (name: string) => ({ name, in: 'path', required: true, schema: { type: 'string' } });
const str = { type: 'string' }, num = { type: 'number' }, int = { type: 'integer' }, time = { type: 'string', format: 'date-time', nullable: true };
const obj = (properties: object) => ({ type: 'object', properties });
const list = (items: object) => ({ type: 'array', items });
const open: never[] = [];

export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live', version: '1.0.0',
    description: 'Order dispatch and live rider tracking. Get tokens from `POST /api/eval/actors` or `POST /api/auth/register`, then use **Authorize**.\n\nFlow: place order → payment webhook → restaurant ACCEPTED → READY → a rider is offered the order within seconds → accept → PICKED_UP → DELIVERED.',
  },
  servers: [{ url: '/' }],
  security: [{ bearer: [] }],
  tags: ['Orders', 'Riders', 'Payments', 'Support', 'Ops', 'Auth', 'Test hooks'].map((name) => ({ name })),
  paths: {
    '/api/orders': {
      post: {
        tags: ['Orders'], summary: 'Place an order (customer)',
        description: 'Repeating a request with the same Idempotency-Key returns the original order with 200. The same key with a different body gives 409.',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 255 } }],
        requestBody: body(createOrderSchema), responses: { 201: ok('Created', ref('Order')), 200: ok('Replayed', ref('Order')), ...fail(400, 401, 403, 404, 409) },
      },
      get: { tags: ['Orders'], summary: 'Your 50 latest orders', responses: { 200: ok('Orders', obj({ orders: list(ref('Order')) })), ...fail(401) } },
    },
    '/api/orders/{id}': { get: { tags: ['Orders'], summary: 'Order with rider location and ETA', parameters: [param('id')], responses: { 200: ok('Order', ref('Order')), ...fail(401, 403, 404) } } },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'], summary: 'Move an order to its next status', parameters: [param('id')],
        description: 'Restaurant: ACCEPTED (only once paid), READY. Assigned rider: PICKED_UP, DELIVERED. CANCELLED: customer until accepted, restaurant until ready, admin until pickup.',
        requestBody: body(statusSchema), responses: { 200: ok('Updated', ref('Order')), ...fail(400, 401, 403, 404, 409) },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Orders'], summary: 'Live tracking (Server-Sent Events)',
        description: 'Each `data:` line is a TrackEvent holding the full current state. The stream closes after the final status, and after about 280 s otherwise; EventSource reconnects by itself.',
        parameters: [param('id'), { name: 'token', in: 'query', description: 'For browsers, which cannot set headers on EventSource', schema: str }],
        responses: { 200: { description: 'Event stream', content: { 'text/event-stream': { schema: ref('TrackEvent') } } }, ...fail(401, 403, 404) },
      },
    },
    '/api/riders/{id}/location': { post: { tags: ['Riders'], summary: 'Location ping, every 5 s', description: 'A rider silent for 60 s is offline and gets no offers.', parameters: [param('id')], requestBody: body(pointSchema), responses: { 200: ok('Stored'), ...fail(400, 401, 403, 429) } } },
    '/api/riders/{id}/offers': { get: { tags: ['Riders'], summary: 'Open offers for this rider', parameters: [param('id')], responses: { 200: ok('Offers', obj({ offers: list(ref('Offer')) })), ...fail(401, 403) } } },
    '/api/riders/{id}/offers/{offerId}/accept': { post: { tags: ['Riders'], summary: 'Accept an offer within 30 s', description: 'After 30 s the answer is 409 OFFER_EXPIRED, even if the next rider has not been offered the order yet.', parameters: [param('id'), param('offerId')], responses: { 200: ok('Assigned'), ...fail(401, 403, 404, 409) } } },
    '/api/riders/{id}/offers/{offerId}/decline': { post: { tags: ['Riders'], summary: 'Decline an offer so it moves on at once', parameters: [param('id'), param('offerId')], responses: { 200: ok('Declined'), ...fail(401, 403, 404, 409) } } },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'], summary: 'Signed payment event', security: open,
        description: '`v1` is hex HMAC-SHA256(secret, "<t>.<raw body>"). Events more than 300 s old are rejected. Repeating an event id returns 200 with `duplicate: true` and changes nothing.',
        parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: str, example: 't=1767000000,v1=<hex>' }],
        requestBody: body(webhookSchema), responses: { 200: ok('Processed'), ...fail(400, 401, 404, 422) },
      },
    },
    '/api/support/ask': { post: { tags: ['Support'], summary: 'Ask about an order', description: 'Answers "where is my order?" and "why is it late?". `status`, `eta_minutes` and `delay` always come from the database.', requestBody: body(askSchema), responses: { 200: ok('Answer', ref('Answer')), ...fail(400, 401, 403, 404, 429) } } },
    '/api/ops/delays': { get: { tags: ['Ops'], summary: 'Late orders by reason (admin)', responses: { 200: ok('Report'), ...fail(401, 403) } } },
    '/api/ops/surge': { get: { tags: ['Ops'], summary: 'Current demand and supply (admin)', responses: { 200: ok('Surge'), ...fail(401, 403) } } },
    '/api/ops/orders/{id}/redispatch': { post: { tags: ['Ops'], summary: 'Restart dispatch that gave up (admin)', parameters: [param('id')], responses: { 200: ok('Restarted'), ...fail(401, 403, 409) } } },
    '/api/auth/register': { post: { tags: ['Auth'], summary: 'Create an account', security: open, requestBody: body(registerSchema), responses: { 201: ok('Account and token'), ...fail(400, 409, 429) } } },
    '/api/auth/login': { post: { tags: ['Auth'], summary: 'Get a token', security: open, requestBody: body(loginSchema), responses: { 200: ok('Token'), ...fail(400, 401, 429) } } },
    '/api/auth/me': { get: { tags: ['Auth'], summary: 'Who am I', responses: { 200: ok('Caller'), ...fail(401) } } },
    '/api/eval/actors': { post: { tags: ['Test hooks'], summary: 'Create test actors with tokens', description: 'Works only when EVAL_ENABLED=true. Restaurants are placed exactly at `near`. Riders are offline until their first ping.', security: open, requestBody: body(actorsSchema), responses: { 201: ok('Actors'), ...fail(400, 404, 429) } } },
    '/api/health': { get: { tags: ['Ops'], summary: 'Database and Redis health', security: open, responses: { 200: ok('Healthy'), 503: ok('Unhealthy') } } },
  },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: obj({ error: obj({ code: { ...str, example: 'ILLEGAL_TRANSITION' }, message: str, details: { nullable: true } }) }),
      Point: obj({ lat: num, lng: num }),
      Order: obj({
        id: str, status: { ...str, enum: STATUSES }, total: { ...num, description: 'Rupees' }, currency: str, payment_status: { ...str, enum: ['PENDING', 'PAID', 'REFUND_DUE'] },
        items: list({ type: 'object' }), customer_id: str, restaurant_id: str, rider_id: { ...str, nullable: true }, pickup: ref('Point'), dropoff: ref('Point'),
        eta_seconds: { ...int, nullable: true }, eta_minutes: { ...int, nullable: true }, eta_at: time, created_at: time, delivered_at: time,
      }),
      Offer: obj({ offer_id: str, order_id: str, distance_m: int, batched: { type: 'boolean' }, expires_at: time, pickup: ref('Point'), dropoff: ref('Point') }),
      TrackEvent: obj({
        type: { ...str, enum: ['snapshot', 'status', 'location', 'eta'] }, order_id: str, status: { ...str, enum: STATUSES }, rider_id: { ...str, nullable: true },
        rider_location: { nullable: true, ...obj({ lat: num, lng: num, last_seen_at: time, online: { type: 'boolean' } }) },
        eta_seconds: { ...int, nullable: true }, eta_minutes: { ...int, nullable: true }, eta_at: time, at: time,
      }),
      Answer: obj({
        answer: str, order_id: str, status: { ...str, enum: STATUSES }, eta_minutes: { ...int, nullable: true },
        delay: obj({ reason: { ...str, enum: DELAY_REASONS }, late: { type: 'boolean' }, delay_minutes: int, detail: str }),
        source: { ...str, enum: ['gemini', 'template'] }, tools_called: list(str),
      }),
    },
  },
};

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tomato Live API</title><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div><script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: '/openapi.json', dom_id: '#ui', persistAuthorization: true })</script></body></html>`;

export const docsRoutes = new Hono()
  .get('/', (c) => c.redirect('/docs'))
  .get('/docs', (c) => c.html(page))
  .get('/openapi.json', (c) => c.json(openapi));
