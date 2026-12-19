import { describe, expect, it } from 'vitest';
import { arrival, makeNetwork } from './helpers.ts';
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
        arrival({ destinationNaptanId: 'Y', direction: 'sideways', currentLocation: 'At B' }),
      ],
      0,
      NOW,
      net,
      dropped,
    );
    expect(dropped).toEqual({ garbage: 4, line: 1, station: 1, stale: 1, far: 1 });
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({ dest: null, direction: null, loc: 'At B' });
    expect(normalise({ not: 'an array' }, 0, NOW, net, dropped)).toEqual([]);
  });

  it('judges prediction age on our clock', () => {
    // 150 s old by TfL's clock, but TfL runs 60 s slow: 90 s old, kept.
    const old = arrival({ timestamp: '2026-12-19T11:58:00Z' });
    expect(normalise([old], 60_000, NOW, net, emptyDropped())).toHaveLength(1);
  });
});
