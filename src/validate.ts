import type { Context } from 'hono';
import { z } from 'zod';
import { ApiError } from './errors.js';

export const latSchema = z.number().min(-85).max(85);
export const lngSchema = z.number().min(-180).max(180);
export const pointSchema = z.object({ lat: latSchema, lng: lngSchema });
export type Point = z.infer<typeof pointSchema>;

export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Request validation failed',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return result.data;
}

export async function parseBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
  let body: unknown;
  try {
    body = JSON.parse(await c.req.text());
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
  return parse(schema, body);
}
