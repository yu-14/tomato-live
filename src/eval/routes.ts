import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { config } from '../config.js';
import { tx } from '../db.js';
import { notFound } from '../errors.js';
import { issueToken, type Role } from '../auth/tokens.js';
import { parseBody, pointSchema } from '../validate.js';

const count = z.int().min(0).max(500).default(0);
export const actorsSchema = z.object({
  riders: count, restaurants: count, customers: count,
  near: pointSchema.default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.int().min(1).max(10).default(2),
});

/** Test hook. Creates throwaway actors with tokens; never admins. */
export const evalRoutes = new Hono().post('/actors', async (c) => {
  if (!config.evalEnabled) throw notFound('Route');
  const body = await parseBody(c, actorsSchema);
  const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
  const riders = ids(body.riders), restaurants = ids(body.restaurants), customers = ids(body.customers);

  await tx(async (t) => {
    const insert = (role: Role, list: string[], lat: number | null, lng: number | null) => list.length
      ? t.query(`INSERT INTO actors (id, role, name, lat, lng)
                 SELECT id, $2, 'eval ' || $2, $3, $4 FROM unnest($1::text[]) AS id`, [list, role, lat, lng])
      : Promise.resolve([]);
    // Restaurants sit exactly at `near`, so "nearest rider" is predictable for the caller.
    // Riders get no position: like real ones, they are offline until their first ping.
    await insert('rider', riders, null, null);
    await insert('restaurant', restaurants, body.near.lat, body.near.lng);
    await insert('customer', customers, Math.min(85, body.near.lat + 0.015), body.near.lng);
    await t.query('INSERT INTO riders (id, capacity) SELECT id, $2 FROM unnest($1::text[]) AS id', [riders, body.rider_capacity]);
  });

  const withToken = (role: Role) => async (id: string) => ({ id, token: await issueToken({ id, role }) });
  return c.json({
    riders: (await Promise.all(riders.map(withToken('rider')))).map((r) => ({ ...r, capacity: body.rider_capacity })),
    restaurants: await Promise.all(restaurants.map(withToken('restaurant'))),
    customers: await Promise.all(customers.map(withToken('customer'))),
  }, 201);
});
