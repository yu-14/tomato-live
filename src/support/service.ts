import { z } from 'zod';
import type { Actor } from '../auth/tokens.js';
import { config } from '../config.js';
import { ApiError } from '../errors.js';
import type { Status } from '../orders/state.js';
import { askGemini } from './gemini.js';
import { orderFacts, recentOrders, type Facts } from './tools.js';

export const askSchema = z.object({
  question: z.string().trim().min(1).max(1000),
  order_id: z.string().min(1).max(100).optional().describe('Defaults to your current order'),
});

const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;

const STATUS_TEXT: Record<Status, (f: Facts) => string> = {
  PLACED: (f) => (f.payment_status === 'PAID' ? 'Your order is placed and paid, and is waiting for the restaurant to accept it.' : 'Your order is placed and is waiting for payment to be confirmed.'),
  ACCEPTED: () => 'The restaurant has accepted your order and is preparing it.',
  READY: (f) => (f.rider_assigned ? 'Your food is ready and a rider is assigned to collect it.' : 'Your food is ready and we are finding a rider for it.'),
  PICKED_UP: () => 'Your rider has picked up your order and is on the way to you.',
  DELIVERED: () => 'Your order has been delivered.',
  CANCELLED: (f) => `Your order was cancelled.${f.payment_status === 'REFUND_DUE' ? ' A refund is due.' : ''}`,
};

export function templateAnswer(f: Facts, question: string): string {
  const parts = [STATUS_TEXT[f.status](f)];
  const active = f.eta_minutes !== null;
  if (f.delay.late) parts.push(`It ${active ? 'is' : 'was'} running about ${f.delay.delay_minutes} min late because ${f.delay.detail}.`);
  else if (active && /late|delay|long|slow/i.test(question)) parts.push('It is not running late right now.');
  if (active) parts.push(`It should arrive in about ${f.eta_minutes} min.`);
  return parts.join(' ');
}

const REACHED: Record<Status, Status[]> = {
  PLACED: ['PLACED'], ACCEPTED: ['PLACED', 'ACCEPTED'], READY: ['PLACED', 'ACCEPTED', 'READY'],
  PICKED_UP: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'], DELIVERED: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'], CANCELLED: ['PLACED', 'CANCELLED'],
};
const CLAIMS: [Status, RegExp][] = [
  ['DELIVERED', /\bdelivered\b|\bhas arrived\b/i],
  ['CANCELLED', /\bcancell?ed\b/i],
  ['PICKED_UP', /\bpicked up\b|\bout for delivery\b|\bon (?:the|its|their) way to you\b/i],
  ['READY', /\b(?:is|food is|now) ready\b/i],
];
const HYPOTHETICAL = /\b(?:not|never|once|when|until|after|before|will|soon|if|yet|to be|waiting)\b|n't\b/i;

/** Rejects text that claims a status the order has not reached, or a number of minutes no tool returned. */
export function isGrounded(answer: string, facts: Facts[], toolOutput: string): boolean {
  if (!facts.length) return false;
  const allowed = new Set(facts.flatMap((f) => REACHED[f.status]));
  for (const sentence of answer.split(/(?<=[.!?])\s+/)) {
    if (HYPOTHETICAL.test(sentence)) continue;
    if (CLAIMS.some(([status, pattern]) => pattern.test(sentence) && !allowed.has(status))) return false;
  }
  return [...answer.matchAll(/(\d+)\s*-?\s*min/gi)].every(([, n]) => new RegExp(`\\b${n}\\b`).test(toolOutput));
}

export async function ask(actor: Actor, question: string, orderId?: string) {
  const id = orderId ?? UUID.exec(question)?.[0].toLowerCase() ?? (await recentOrders(actor))[0]?.order_id;
  if (!id) throw new ApiError(404, 'NO_ORDERS', 'You have no orders to ask about');
  const facts = await orderFacts(actor, id); // throws for an order the caller may not see

  let answer = templateAnswer(facts, question);
  let source: 'gemini' | 'template' = 'template';
  let toolsCalled: string[] = [];
  if (config.geminiKey) {
    const seen: Facts[] = [];
    const outputs: unknown[] = [];
    try {
      const { text, tools } = await askGemini(question, async (name, args) => {
        const run = async () => {
          if (name === 'list_recent_orders') return recentOrders(actor);
          // Models sometimes make up an id like "12345" when the user gave none; only a real-looking id counts.
          const target = typeof args.order_id === 'string' ? UUID.exec(args.order_id)?.[0].toLowerCase() ?? id : id;
          const f = target === id ? facts : await orderFacts(actor, target);
          seen.push(f);
          return name === 'get_delay_reason' ? { order_id: f.order_id, status: f.status, eta_minutes: f.eta_minutes, delay: f.delay } : f;
        };
        const output = await run().catch(() => ({ error: 'Order not found for this user' }));
        outputs.push(output);
        return output;
      });
      toolsCalled = tools;
      if (isGrounded(text, seen, JSON.stringify(outputs))) [answer, source] = [text, 'gemini'];
      else console.warn('ungrounded support answer replaced', { order: id });
    } catch (err) {
      console.error('gemini unavailable, using template', (err as Error).message);
    }
  }
  // These fields always come from the database, whichever way the sentence was written.
  return { answer, order_id: facts.order_id, status: facts.status, eta_minutes: facts.eta_minutes, delay: facts.delay, source, tools_called: toolsCalled };
}
