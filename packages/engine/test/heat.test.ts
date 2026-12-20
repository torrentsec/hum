import { readFileSync } from 'node:fs';
import type { HeadwayFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import {
  bytes,
  GapHeat,
  heatLevel,
  loadHeadways,
  serviceTime,
  type Headways,
} from '../src/heat.ts';
import { loadNetwork } from '../src/network.ts';
import { makeNetwork, realNetworkFile } from './helpers.ts';

const MIN = 60_000;

describe('bytes', () => {
  it('decodes standard base64, padded or not', () => {
    const raw = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 7]);
    const b64 = Buffer.from(raw).toString('base64');
    expect([...bytes(b64)]).toEqual([...raw]);
    expect([...bytes('AAE')]).toEqual([0, 1]);
    expect(() => bytes('a*b')).toThrow(/base64/);
  });
});

describe('serviceTime', () => {
  it('counts the day from 04:00 London time, in winter and summer', () => {
    // Monday 21 Dec 2026, 08:30 GMT.
    expect(serviceTime(Date.parse('2026-12-21T08:30:00Z'))).toEqual({ day: 'monThu', min: 510 });
    // Saturday 19 Dec, 01:30: still Friday's service day.
    expect(serviceTime(Date.parse('2026-12-19T01:30:00Z'))).toEqual({ day: 'fri', min: 1530 });
    // Sunday 20 Dec 03:59 belongs to Saturday; 04:00 starts Sunday.
    expect(serviceTime(Date.parse('2026-12-20T03:59:00Z')).day).toBe('sat');
    expect(serviceTime(Date.parse('2026-12-20T04:00:00Z'))).toEqual({ day: 'sun', min: 240 });
    // Wednesday 1 July 2026, 08:30 BST.
    expect(serviceTime(Date.parse('2026-07-01T07:30:00Z'))).toEqual({ day: 'monThu', min: 510 });
  });
});

describe('heatLevel', () => {
  it('needs both the ratio and the excess over the headway', () => {
    const two = 2 * MIN;
    expect(heatLevel(3 * MIN, two)).toBe(0); // 1.5× but only 1 min over
    expect(heatLevel(4 * MIN, two)).toBe(1);
    expect(heatLevel(6 * MIN, two)).toBe(2);
    expect(heatLevel(10 * MIN, two)).toBe(3);
    const ten = 10 * MIN;
    expect(heatLevel(14 * MIN, ten)).toBe(0);
    expect(heatLevel(15 * MIN, ten)).toBe(1);
    expect(heatLevel(20 * MIN, ten)).toBe(2);
    expect(heatLevel(30 * MIN, ten)).toBe(3);
  });
});

describe('GapHeat', () => {
  // One line A–B–C both ways: segments 0 A>B, 1 B>C, 2 C>B, 3 B>A.
  const net = loadNetwork(
    makeNetwork([{ id: 'l', patterns: [{ stops: ['A', 'B', 'C'] }, { stops: ['C', 'B', 'A'] }] }]),
  );
  const segs = net.segments.length;
  /** 30 trains an hour (2 min) on every segment, 05:00–00:30 every day. */
  const hw = (): Headways => {
    const tph = new Uint8Array(segs * 24).fill(30);
    const first = new Float64Array(segs).fill(300);
    const last = new Float64Array(segs).fill(1470);
    return {
      tph: { monThu: tph, fri: tph, sat: tph, sun: tph },
      first: { monThu: first, fri: first, sat: first, sun: first },
      last: { monThu: last, fri: last, sat: last, sun: last },
    };
  };
  // Monday 21 Dec 2026, 08:00 London.
  const T = Date.parse('2026-12-21T08:00:00Z');
  const fine = () => ({ fresh: true, trains: 5 });
  const arrive = (seg: number, at: number) => ({ train: 1, line: 0, station: 0, seg, at });

  /**
   * Half an hour of merges every 30 s up to `until`, every segment completed
   * every 2 min as planned: the segment guard has seen enough of each.
   */
  function warm(h: GapHeat, until: number): void {
    h.answered(0, until - 30 * MIN);
    for (let k = 0; k <= 60; k++) {
      const t = until - 30 * MIN + k * 30_000;
      if (k % 4 === 0) h.arrived([0, 1, 2, 3].map((s) => arrive(s, t)));
      h.levels(t, fine);
    }
  }

  it('heats a segment by the time since its last train', () => {
    const h = new GapHeat(net, hw());
    warm(h, T - 13 * MIN);
    h.arrived([
      arrive(0, T - 1 * MIN),
      arrive(1, T - 5 * MIN),
      arrive(2, T - 7 * MIN),
      arrive(3, T - 12 * MIN),
    ]);
    expect(h.levels(T, fine)).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
  });

  it('never goes back to an older arrival', () => {
    const h = new GapHeat(net, hw());
    warm(h, T - 21 * MIN);
    h.arrived([arrive(0, T - 1 * MIN)]);
    h.arrived([arrive(0, T - 20 * MIN)]);
    for (const s of [1, 2, 3]) h.arrived([arrive(s, T)]);
    expect(h.levels(T, fine)).toEqual([]);
  });

  it('shows nothing before the line answered or a segment was seen', () => {
    const h = new GapHeat(net, hw());
    expect(h.levels(T, fine)).toEqual([]); // never answered
    h.answered(0, T);
    h.answered(0, T + MIN); // only the first answer counts
    // Twenty minutes of merges; trains complete segments 0–2 until T + 12 min, 3 never.
    for (let k = 0; k <= 40; k++) {
      const t = T + k * 30_000;
      if (k % 4 === 0 && k <= 24) h.arrived([0, 1, 2].map((s) => arrive(s, t)));
      h.levels(t, fine);
    }
    // 10 planned each by T + 20 min: 0–2 were seen 7 times, 3 never.
    expect(h.blind()).toEqual([3]);
    // 21 of 40 seen on the line stretches 2 min to 3.8: 8½ min is level 2.
    expect(h.levels(T + 20 * MIN + 30_000, fine)).toEqual([
      [0, 2],
      [1, 2],
      [2, 2],
    ]);
  });

  it('is calm for a stale line or one with few trains', () => {
    const h = new GapHeat(net, hw());
    warm(h, T - 20 * MIN);
    expect(h.levels(T, () => ({ fresh: false, trains: 5 }))).toEqual([]);
    expect(h.levels(T, () => ({ fresh: true, trains: 2 }))).toEqual([]);
    expect(h.levels(T, fine)).toHaveLength(4);
  });

  it('is calm outside the timetable and in an hour with no trains', () => {
    const table = hw();
    const h = new GapHeat(net, table);
    h.answered(0, T - 600 * MIN);
    warm(h, T - 20 * MIN);
    // 04:30: before the first train (05:00).
    expect(h.levels(Date.parse('2026-12-21T04:30:00Z'), fine)).toEqual([]);
    // 01:00 the next morning: after the last train (00:30).
    expect(h.levels(Date.parse('2026-12-22T01:00:00Z'), fine)).toEqual([]);
    // No trains at 08:00 on segment 1.
    table.tph.monThu[1 * 24 + 4] = 0;
    expect(h.levels(T, fine).map(([s]) => s)).toEqual([0, 2, 3]);
  });

  it('counts from the first timetabled train, not from the night before', () => {
    const h = new GapHeat(net, hw());
    warm(h, Date.parse('2026-12-21T00:20:00Z')); // Sunday's service, to 00:30
    // 05:03: three minutes after Monday's first train.
    expect(h.levels(Date.parse('2026-12-21T05:03:00Z'), fine)).toEqual([]);
    expect(h.levels(Date.parse('2026-12-21T05:08:00Z'), fine).map(([, l]) => l)).toEqual([
      2, 2, 2, 2,
    ]);
  });
});

describe('GapHeat segment guard', () => {
  const net = loadNetwork(
    makeNetwork([{ id: 'l', patterns: [{ stops: ['A', 'B', 'C'] }, { stops: ['C', 'B', 'A'] }] }]),
  );
  const segs = net.segments.length;
  const hw = (): Headways => {
    const tph = new Uint8Array(segs * 24).fill(30);
    const first = new Float64Array(segs).fill(300);
    const last = new Float64Array(segs).fill(1470);
    return {
      tph: { monThu: tph, fri: tph, sat: tph, sun: tph },
      first: { monThu: first, fri: first, sat: first, sun: first },
      last: { monThu: last, fri: last, sat: last, sun: last },
    };
  };
  const start = Date.parse('2026-12-21T06:00:00Z');
  const fine = () => ({ fresh: true, trains: 5 });
  const arrive = (seg: number, at: number) => ({ train: 1, line: 0, station: 0, seg, at });

  /** Merges every minute from 06:00 for `minutes`; `seen(seg, t)` says whether a train completes it then. */
  function run(minutes: number, seen: (seg: number, t: number) => boolean): GapHeat {
    const h = new GapHeat(net, hw());
    h.answered(0, start);
    for (let k = 0; k <= minutes; k++) {
      const t = start + k * MIN;
      const done = [0, 1, 2, 3].filter((s) => k % 2 === 0 && seen(s, t));
      if (done.length > 0) h.arrived(done.map((s) => arrive(s, t)));
      h.levels(t, fine);
    }
    return h;
  }

  it('keeps a segment the feed never shows calm all day', () => {
    // Segment 0 is never seen (a train leaving a terminus), the rest every 2 min.
    const h = run(120, (s) => s !== 0);
    expect(h.blind()).toEqual([0]);
    expect(h.observed(1)).toBe(true);
    expect(h.levels(start + 130 * MIN, fine).map(([s]) => s)).toEqual([1, 2, 3]);
  });

  it('keeps a real gap on a well-seen segment glowing', () => {
    // All seen for two hours, then segment 3 stops at 08:00: still glowing at 09:30.
    const stop = start + 120 * MIN;
    const h = run(120 + 90, (s, t) => s !== 3 || t <= stop);
    expect(h.blind()).toEqual([]);
    expect(h.levels(start + 211 * MIN, fine)).toEqual([[3, 3]]);
  });

  it('fades a segment out once it has gone unseen long enough', () => {
    // Two hours seen, then nothing: below 40 % about 1¾ hours later (2¾ after a full day).
    const stop = start + 120 * MIN;
    const h = run(120 + 120, (s, t) => s !== 3 || t <= stop);
    expect(h.blind()).toEqual([3]);
    expect(h.levels(start + 241 * MIN, fine)).toEqual([]);
  });
});

describe('GapHeat line calibration', () => {
  const net = loadNetwork(
    makeNetwork([{ id: 'l', patterns: [{ stops: ['A', 'B', 'C'] }, { stops: ['C', 'B', 'A'] }] }]),
  );
  const segs = net.segments.length;
  /** 30 trains an hour on each of the 4 segments: 1 planned arrival on the line every 30 s. */
  const hw = (): Headways => {
    const tph = new Uint8Array(segs * 24).fill(30);
    const first = new Float64Array(segs).fill(300);
    const last = new Float64Array(segs).fill(1470);
    return {
      tph: { monThu: tph, fri: tph, sat: tph, sun: tph },
      first: { monThu: first, fri: first, sat: first, sun: first },
      last: { monThu: last, fri: last, sat: last, sun: last },
    };
  };
  const T = Date.parse('2026-12-21T08:00:00Z');
  const fine = () => ({ fresh: true, trains: 5 });
  const arrive = (seg: number, at: number) => ({ train: 1, line: 0, station: 0, seg, at });

  /**
   * An hour of merges every 30 s to T, with `perCall` arrivals at each (cycling
   * over the segments; ½ = one every other merge).
   */
  function history(perCall: number, fresh = true): GapHeat {
    const h = new GapHeat(net, hw());
    h.answered(0, T - 60 * MIN);
    let n = 0;
    for (let k = 0; k <= 120; k++) {
      const t = T - 60 * MIN + k * 30_000;
      if (k > 0)
        for (let due = k * perCall; n < Math.floor(due); n++) h.arrived([arrive(n % 4, t)]);
      h.levels(t, () => ({ fresh, trains: 5 }));
    }
    return h;
  }

  it('stretches the expected gaps of a line seen at half strength', () => {
    const h = history(0.5);
    // The last arrivals: segment 3 at T, then 2, 1 and 0 a minute apart. At
    // T + 7 min the gaps are 10, 9, 8 and 7 min: on the timetable's 2 min they
    // would be levels 3, 2, 2, 2; at half strength (≈ 4 min), 2, 2, 1, 1.
    const at = T + 7 * MIN;
    expect(h.levels(at, fine)).toEqual([
      [0, 2],
      [1, 2],
      [2, 1],
      [3, 1],
    ]);
    // Seen 51 of 103 planned in the last hour's buckets (the newest call counts 1 min).
    expect(h.coverage(0, at)).toBeCloseTo(51 / 103, 6);
  });

  it('is never stricter than the timetable', () => {
    const h = history(2);
    expect(h.coverage(0, T)).toBeGreaterThan(1.5);
    // Last arrivals: segments 2 and 3 at T, 0 and 1 half a minute before. At
    // T + 7 min, gaps of 7 and 7½ min on the timetable's 2 min: level 2 each.
    expect(h.levels(T + 7 * MIN, fine)).toEqual([
      [0, 2],
      [1, 2],
      [2, 2],
      [3, 2],
    ]);
  });

  it('shows no heat on a line where too little of the plan is seen', () => {
    const h = history(0.3);
    expect(h.coverage(0, T)).toBeLessThan(0.4);
    expect(h.levels(T + 30 * MIN, fine)).toEqual([]);
  });

  it('plans nothing while the line is not fresh, and has no coverage before enough is planned', () => {
    expect(history(0, false).coverage(0, T)).toBeNull();
    const h = new GapHeat(net, hw());
    h.answered(0, T - MIN);
    h.levels(T - MIN, fine);
    h.levels(T, fine);
    expect(h.coverage(0, T)).toBeNull();
  });
});

describe('loadHeadways', () => {
  const file = JSON.parse(
    readFileSync(new URL('../../../apps/web/public/geo/headways.v1.json', import.meta.url), 'utf8'),
  ) as HeadwayFile;
  const net = loadNetwork(realNetworkFile());

  it('decodes the real file for the real network', () => {
    const hw = loadHeadways(file, net);
    expect(hw).not.toBeNull();
    if (!hw) return;
    const victoria = net.lines.findIndex((l) => l.id === 'victoria');
    // Some Victoria line segment has 30+ trains an hour in the 08:00 Mon–Thu peak.
    const peak = net.segments.reduce(
      (most, s, i) => (s.line === victoria ? Math.max(most, hw.tph.monThu[i * 24 + 4] ?? 0) : most),
      0,
    );
    expect(peak).toBeGreaterThanOrEqual(30);
    expect(hw.first.monThu.some((m) => m >= 300 && m < 420)).toBe(true);
  });

  it('refuses a file built for another network', () => {
    expect(loadHeadways({ ...file, net: 'other' }, net)).toBeNull();
  });
});
