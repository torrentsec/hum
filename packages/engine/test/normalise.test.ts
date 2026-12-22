import { describe, expect, it } from 'vitest';
import { arrival, loadFixture, makeNetwork, realNetworkFile, ticks } from './helpers.ts';
import { loadNetwork } from '../src/network.ts';
import { clockOffset, emptyDropped, normalise } from '../src/normalise.ts';

const net = loadNetwork(
  makeNetwork([
    { id: 'l', patterns: [{ stops: ['A', 'B', 'C', 'D'] }] },
    { id: 'other', patterns: [{ stops: ['X', 'Y'] }] },
  ]),
);
const NOW = Date.parse('2026-12-19T12:00:30Z');

describe('clockOffset', () => {
  it('is the median of receivedAt − Date, clamped to ±120 s', () => {
    const r = (receivedAt: number, date: number | null) => ({ receivedAt, date, body: [] });
    expect(clockOffset([r(1000, 900), r(2000, 1700), r(3000, 2950)])).toBe(100);
    expect(clockOffset([r(1000, 900), r(2000, 1700)])).toBe(200);
    expect(clockOffset([r(1000, null)])).toBe(0);
    expect(clockOffset([r(500_000, 0)])).toBe(120_000);
    expect(clockOffset([r(0, 500_000)])).toBe(-120_000);
  });
});

describe('normalise', () => {
  it('maps a prediction onto the network, on our clock', () => {
    const dropped = emptyDropped();
    const [p] = normalise([arrival({})], 2000, NOW, net, dropped);
    expect(p).toEqual({
      line: 0,
      vehicle: '101',
      station: 1,
      eta: Date.parse('2026-12-19T12:01:00Z') + 2000,
      dest: 3,
      platform: 'Eastbound - Platform 1',
      direction: 'outbound',
      loc: null,
    });
    expect(dropped).toEqual(emptyDropped());
  });

  it('keeps the branch when the feed names one', () => {
    const via = (towards: string) =>
      normalise([arrival({ towards })], 0, NOW, net, emptyDropped())[0]?.via;
    expect(via('Morden via Bank')).toBe('Bank');
    expect(via('Edgware via CX')).toBe('Charing Cross');
    expect(via('Morden')).toBeUndefined();
    expect(via('Check Front of Train')).toBeUndefined();
  });

  it('treats blank and all-zero vehicle ids as missing', () => {
    const ps = normalise(
      [arrival({ vehicleId: '' }), arrival({ vehicleId: '000' }), arrival({ vehicleId: ' 007 ' })],
      0,
      NOW,
      net,
      emptyDropped(),
    );
    expect(ps.map((p) => p.vehicle)).toEqual([null, null, '007']);
  });

  it('drops and counts what it cannot place, and never throws on garbage', () => {
    const dropped = emptyDropped();
    const ps = normalise(
      [
        null,
        42,
        arrival({ expectedArrival: 'soon' }),
        arrival({ naptanId: null }),
        arrival({ lineId: 'nope' }),
        arrival({ naptanId: 'X' }), // on another line
        arrival({ timestamp: '2026-12-19T11:58:00Z' }), // 150 s old
        arrival({ expectedArrival: '2026-12-19T12:31:00Z' }), // 30.5 min ahead
        arrival({ expectedArrival: '2026-12-19T11:58:00Z' }), // due 150 s ago: passed
        arrival({ expectedArrival: '2026-12-19T11:59:00Z' }), // due 90 s ago: kept
        arrival({ destinationNaptanId: 'Y', direction: 'sideways', currentLocation: 'At B' }),
      ],
      0,
      NOW,
      net,
      dropped,
    );
    expect(dropped).toEqual({ garbage: 4, line: 1, station: 1, stale: 1, far: 1, past: 1 });
    expect(ps).toHaveLength(2);
    expect(ps[1]).toMatchObject({ dest: null, direction: null, loc: 'At B' });
    expect(normalise({ not: 'an array' }, 0, NOW, net, dropped)).toEqual([]);
  });

  it('judges prediction age on our clock', () => {
    // 150 s old by TfL's clock, but TfL runs 60 s slow: 90 s old, kept.
    const old = arrival({ timestamp: '2026-12-19T11:58:00Z' });
    expect(normalise([old], 60_000, NOW, net, emptyDropped())).toHaveLength(1);
  });
});

describe('normalise on a recorded whole-London tick', () => {
  const real = loadNetwork(realNetworkFile());
  const [tick] = ticks(loadFixture('tfl-arrivals/london-all-modes--20261219T1542Z.json.gz'));

  it('places nearly every prediction on the network', () => {
    if (!tick) throw new Error('fixture has no tick');
    const responses = tick.frames.map((f) => ({
      receivedAt: Date.parse(f.receivedAt),
      date: Date.parse(f.date),
      body: f.data,
    }));
    const offset = clockOffset(responses);
    expect(Math.abs(offset)).toBeLessThan(5000);
    const dropped = emptyDropped();
    const ps = responses.flatMap((r) => normalise(r.body, offset, tick.t, real, dropped));
    const total = tick.frames.reduce((n, f) => n + f.data.length, 0);
    // A third of the feed is more than 30 min ahead (dropped by design). Of the rest,
    // the misses are the Elizabeth line's second stop ids at Whitechapel, Farringdon
    // and Abbey Wood (each prediction is listed under both ids) and trains reported
    // at stations off their line (H&C on Circle tracks during works).
    expect(ps.length / (total - dropped.far - dropped.past)).toBeGreaterThan(0.95);
    expect(dropped.garbage).toBe(0);
    expect(dropped.stale).toBe(0);
  });
});
