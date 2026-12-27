import { describe, expect, it } from 'vitest';
import { rank, searchRadius, surgeRatio, type Candidate } from '../src/dispatch/ranking.js';

const pickup = { lat: 12.97, lng: 77.59 }, dropoff = { lat: 12.985, lng: 77.59 };
const order = { pickup, dropoff };
const rider = (id: string, distanceM: number, extra: Partial<Candidate> = {}): Candidate =>
  ({ id, distanceM, unresponsive: false, waitingPickups: [], ...extra });
const ids = (r: { id: string }[]) => r.map((x) => x.id);

describe('ranking', () => {
  it('puts the nearest rider first and unresponsive riders last', () => {
    expect(ids(rank([rider('far', 900), rider('near', 100), rider('ignores', 10, { unresponsive: true })], order, 0))).toEqual(['near', 'far', 'ignores']);
  });

  it('batches onto a rider on the same route when the detour is small', () => {
    const batch = rider('batch', 350, { waitingPickups: [{ pickup, dropoff: { lat: 12.986, lng: 77.591 } }] });
    expect(rank([rider('near', 100), batch], order, 0)[0]).toMatchObject({ id: 'batch', batched: true });
    expect(ids(rank([rider('near', 100), { ...batch, distanceM: 1200 }], order, 0))[0]).toBe('near');
  });

  it('does not batch when the drop-offs are far apart', () => {
    const other = rider('other', 350, { waitingPickups: [{ pickup, dropoff: { lat: 13.05, lng: 77.59 } }] });
    expect(ids(rank([rider('near', 100), other], order, 5))[0]).toBe('near');
  });

  it('accepts a longer detour and a wider radius in a surge', () => {
    const batch = rider('batch', 1200, { waitingPickups: [{ pickup, dropoff }] });
    expect(ids(rank([rider('near', 100), batch], order, 2))[0]).toBe('batch');
    expect(surgeRatio(6, 3)).toBe(2);
    expect(searchRadius(0, 2)).toBeGreaterThan(searchRadius(0, 0.5));
    expect(searchRadius(99, 2)).toBe(15_000);
  });
});
