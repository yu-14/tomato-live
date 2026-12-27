import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { ApiError, unauthorized } from '../errors.js';
import { parseBody, pointSchema } from '../validate.js';
import { requireRole, type Env } from './middleware.js';
import { checkPassword, hashPassword, issueToken, type Role } from './tokens.js';

const email = z.string().trim().toLowerCase().pipe(z.email());

export const registerSchema = z.object({
  role: z.enum(['customer', 'restaurant', 'rider']),
  name: z.string().trim().min(1).max(100),
  email,
  password: z.string().min(8).max(200),
  location: pointSchema.optional(),
  capacity: z.int().min(1).max(10).default(2),
}).refine((b) => b.role !== 'restaurant' || b.location, { path: ['location'], message: 'Restaurants need a location' });

export const loginSchema = z.object({ email, password: z.string().min(1).max(200) });

// Compared against when the email is unknown, so response time does not reveal accounts.
const dummyHash = hashPassword(randomUUID());

export const authRoutes = new Hono<Env>()
  .post('/register', async (c) => {
    const body = await parseBody(c, registerSchema);
    const id = randomUUID();
    const hash = await hashPassword(body.password);
    await tx(async (t) => {
      const rows = await t.query(
        `INSERT INTO actors (id, role, name, email, password_hash, lat, lng)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (email) DO NOTHING RETURNING id`,
        [id, body.role, body.name, body.email, hash, body.location?.lat ?? null, body.location?.lng ?? null]);
      if (!rows.length) throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
      if (body.role === 'rider') await t.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [id, body.capacity]);
    });
    return c.json({ id, role: body.role, token: await issueToken({ id, role: body.role }) }, 201);
  })
  .post('/login', async (c) => {
    const body = await parseBody(c, loginSchema);
    const [actor] = await query('SELECT id, role, password_hash FROM actors WHERE email = $1', [body.email]);
    const ok = await checkPassword(body.password, actor?.password_hash ?? (await dummyHash));
    if (!actor || !ok) throw unauthorized('Incorrect email or password');
    return c.json({ id: actor.id, role: actor.role, token: await issueToken({ id: actor.id, role: actor.role as Role }) });
  })
  .get('/me', requireRole(), (c) => c.json(c.get('actor')));
