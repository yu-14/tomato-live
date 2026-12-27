import type { Role } from '../auth/tokens.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

type Edge = { from: Status; to: Status; roles: Role[] };

/** The whole state machine. Anything not listed here is illegal. */
export const EDGES: Edge[] = [
  { from: 'PLACED', to: 'ACCEPTED', roles: ['restaurant', 'admin'] },
  { from: 'ACCEPTED', to: 'READY', roles: ['restaurant', 'admin'] },
  { from: 'READY', to: 'PICKED_UP', roles: ['rider', 'admin'] },
  { from: 'PICKED_UP', to: 'DELIVERED', roles: ['rider', 'admin'] },
  { from: 'PLACED', to: 'CANCELLED', roles: ['customer', 'restaurant', 'admin'] },
  { from: 'ACCEPTED', to: 'CANCELLED', roles: ['restaurant', 'admin'] },
  { from: 'READY', to: 'CANCELLED', roles: ['admin'] },
];

export type Verdict = 'ok' | 'illegal' | 'forbidden';

export function checkTransition(from: Status, to: Status, role: Role): Verdict {
  // A role that can never perform this step is a permission problem, whatever the current status.
  if (EDGES.some((e) => e.to === to) && !EDGES.some((e) => e.to === to && e.roles.includes(role))) return 'forbidden';
  return EDGES.some((e) => e.from === from && e.to === to && e.roles.includes(role)) ? 'ok' : 'illegal';
}

export const nextStatuses = (from: Status) => EDGES.filter((e) => e.from === from).map((e) => e.to);
export const isTerminal = (s: Status) => s === 'DELIVERED' || s === 'CANCELLED';
