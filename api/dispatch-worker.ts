import { handleCallback } from '@vercel/queue';
import type { DispatchMessage } from '../src/dispatch/queue.js';
import { dispatchOrder } from '../src/dispatch/worker.js';

/** Invoked by Vercel Queues only. Throwing makes the queue deliver the message again. */
export const POST = handleCallback<DispatchMessage>(
  async (message) => {
    const result = await dispatchOrder(message.orderId);
    console.log(JSON.stringify({ msg: 'dispatch', order: message.orderId, ...result }));
  },
  { retry: () => ({ afterSeconds: 2 }) },
);
