import type { Delta, Snapshot, TrainTuple } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { backoff, liveBase, readFrame, socketUrl } from './feed.ts';
import { dotScale, paintDots } from './live-layer.ts';
import { Tracks } from './tracks.ts';
import { FADE_IN_MS, FADE_OUT_MS, makeFrame, nearestDot, targetF, TrainStore } from './trains.ts';

/**
 * A straight line A–B–C–D along the equator, 1000 m per segment, both ways:
 * segments 0 A>B, 1 B>C, 2 C>D, 3 D>C, 4 C>B, 5 B>A.
 */
function network(): NetworkFile {
  const lon = (i: number) => i * 0.009;
  const stations = ['A', 'B', 'C', 'D'].map((id, i) => ({ id, name: id, lon: lon(i), lat: 0 }));
  const pairs: [number, number][] = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 2],
    [2, 1],
    [1, 0],
  ];
  return {
    v: 1,
    hash: 'abc123def456',
    sources: [],
    licence: 'ODbL-1.0',
    attribution: [],
    lines: [{ id: 'x', mode: 'tube', name: 'X', colour: '#ff0000' }],
    stations,
    segments: pairs.map(([from, to]) => ({
      line: 0,
      from,
      to,
      geom: Math.min(from, to),
      rev: from > to,
      m: 1000,
      runS: 100,
    })),
    geoms: [0, 1, 2].map((i) => [lon(i), 0, lon(i + 1), 0]),
    patterns: [],
    aliases: {},
  } as unknown as NetworkFile;
}

const tuple = (id: number, seg: number, f: number, eta: number, flags = 0): TrainTuple => [
  id,
  0,
  seg,
  f,
  eta,
  0,
  flags,
  -1,
];
const snap = (ts: number, t: TrainTuple[]): Snapshot => ({
  v: 1,
  seq: 1,
  ts,
  net: 'abc123def456',
  t,
  locs: [],
  heat: [],
});
const delta = (ts: number, t: TrainTuple[], gone: number[] = []): Delta => ({
  v: 1,
  seq: 2,
  ts,
  t,
  locs: [],
  gone,
  heat: [],
});

describe('Tracks', () => {
  const tracks = new Tracks(network());
  const at = (seg: number, f: number): [number, number] => {
    const out = new Float32Array(2);
    tracks.pointAt(seg, f, out, 0);
    return [out[0] ?? NaN, out[1] ?? NaN];
  };

  it('places a point along a segment, reversed geometry included', () => {
    expect(at(0, 0.5)[0]).toBeCloseTo(0.0045, 6);
    expect(at(5, 0.25)[0]).toBeCloseTo(0.00675, 6);
    expect(at(1, 1)[0]).toBeCloseTo(0.018, 6);
  });

  it('finds forward paths, never turning straight back', () => {
    expect(tracks.forwardPath(0, 2)).toEqual([0, 1, 2]);
    expect(tracks.forwardPath(1, 1)).toEqual([1]);
    expect(tracks.forwardPath(1, 0)).toBeNull();
    expect(tracks.forwardPath(2, 4)).toBeNull();
  });
});

describe('targetF', () => {
  it('runs linearly to the end of the segment over eta, and holds when eta ≤ 0', () => {
    expect(targetF(tuple(1, 0, 200, 40), 0, 20_000)).toBeCloseTo(0.6);
    expect(targetF(tuple(1, 0, 200, 40), 0, 90_000)).toBe(1);
    expect(targetF(tuple(1, 0, 200, -1), 0, 90_000)).toBe(0.2);
    expect(targetF(tuple(1, 0, 200, 0), 0, 90_000)).toBe(0.2);
  });
});

describe('TrainStore', () => {
  const run = (
    store: TrainStore,
    from: number,
    to: number,
    stepMs = 16,
  ): ReturnType<typeof makeFrame> => {
    let frame = makeFrame(4);
    for (let t = from; t <= to; t += stepMs) frame = store.frame(t, t, frame);
    return frame;
  };

  it('fades a new train in and chases its target smoothly', () => {
    const store = new TrainStore(new Tracks(network()));
    store.reset(snap(0, [tuple(1, 0, 0, 100)]), 0);
    let frame = store.frame(0, 0, makeFrame(4));
    expect(frame.count).toBe(1);
    expect(frame.alpha[0]).toBe(0);
    frame = run(store, 16, FADE_IN_MS + 50_000);
    expect(frame.alpha[0]).toBe(1);
    // Target at 51 s: f ≈ 0.51 of 0.009°; the dot lags by about τ.
    const x = frame.positions[0] ?? 0;
    expect(x).toBeGreaterThan(0.0043);
    expect(x).toBeLessThanOrEqual(0.0046);
  });

  it('never moves a dot backwards', () => {
    const store = new TrainStore(new Tracks(network()));
    store.reset(snap(0, [tuple(1, 1, 600, -1)]), 0);
    let frame = run(store, 0, 5_000);
    const before = frame.positions[0] ?? 0;
    store.apply(delta(5_000, [tuple(1, 1, 300, -1)]), 5_000);
    frame = run(store, 5_016, 10_000);
    expect(frame.positions[0]).toBe(before);
  });

  it('glides forward through intermediate segments instead of jumping', () => {
    const store = new TrainStore(new Tracks(network()));
    store.reset(snap(0, [tuple(1, 0, 900, -1)]), 0);
    run(store, 0, 3_000);
    store.apply(delta(3_000, [tuple(1, 2, 100, -1)]), 3_000);
    let frame = makeFrame(4);
    let last = 0;
    let count = 0;
    for (let t = 3_016; t <= 12_000; t += 16) {
      frame = store.frame(t, t, frame);
      const x = frame.positions[0] ?? 0;
      expect(x).toBeGreaterThanOrEqual(last - 1e-9);
      last = x;
      count = Math.max(count, frame.count);
    }
    expect(count).toBe(1);
    expect(last).toBeCloseTo(0.018 + 0.0009, 4);
  });

  it('cross-fades when the new segment is not reachable going forward', () => {
    const store = new TrainStore(new Tracks(network()));
    store.reset(snap(0, [tuple(1, 1, 500, -1)]), 0);
    run(store, 0, 3_000);
    store.apply(delta(3_000, [tuple(1, 4, 500, -1)]), 3_000);
    const frame = store.frame(3_016, 3_016, makeFrame(4));
    expect(frame.count).toBe(2);
    const after = run(store, 3_032, 3_032 + FADE_IN_MS + 100);
    expect(after.count).toBe(1);
  });

  it('fades out a gone train and then forgets it', () => {
    const store = new TrainStore(new Tracks(network()));
    store.reset(snap(0, [tuple(1, 0, 0, -1), tuple(2, 1, 0, -1)]), 0);
    run(store, 0, 2_000);
    store.apply(delta(2_000, [], [1]), 2_000);
    expect(run(store, 2_016, 2_000 + FADE_OUT_MS - 100).count).toBe(2);
    expect(run(store, 2_000 + FADE_OUT_MS, 2_000 + FADE_OUT_MS + 100).count).toBe(1);
    expect(store.size).toBe(1);
  });

  it('fades out trains a new snapshot leaves out', () => {
    const store = new TrainStore(new Tracks(network()));
    store.reset(snap(0, [tuple(1, 0, 0, -1), tuple(2, 1, 0, -1)]), 0);
    store.reset(snap(30_000, [tuple(2, 1, 100, -1)]), 30_000);
    run(store, 30_000, 30_000 + FADE_OUT_MS + 100);
    expect(store.size).toBe(1);
  });

  it('dims stale, scheduled and uncertain trains', () => {
    const store = new TrainStore(new Tracks(network()));
    store.reset(
      snap(0, [tuple(1, 0, 0, -1, 4), tuple(2, 1, 0, -1, 2), tuple(3, 2, 0, -1, 16 | 2)]),
      0,
    );
    const frame = run(store, 0, FADE_IN_MS + 100);
    expect([...frame.alpha.slice(0, 3)].map((a) => Math.round(a * 100))).toEqual([35, 60, 55]);
  });

  it('draws a second store after the first, keeping the first one’s dots (trams)', () => {
    const tracks = new Tracks(network());
    const live = new TrainStore(tracks);
    const trams = new TrainStore(tracks);
    live.reset(snap(0, [tuple(1, 0, 0, -1), tuple(2, 1, 0, -1)]), 0);
    trams.replace([tuple(1, 2, 500, -1, 16), tuple(9, 0, 0, -1, 16)], 0, 0);
    // A frame too small for both: it grows and keeps the live dots.
    let frame = live.frame(0, 0, makeFrame(1));
    expect(frame.count).toBe(2);
    const first = [...frame.positions.slice(0, 4)];
    frame = trams.frame(0, 0, frame, frame.count);
    expect(frame.count).toBe(4);
    expect([...frame.positions.slice(0, 4)]).toEqual(first);
    // The same id in both stores is two dots: the stores never touch.
    expect(frame.positions[4]).toBeCloseTo(0.018 + 0.0045, 6);
    // A live snapshot does not remove the trams.
    live.reset(snap(30_000, []), 30_000);
    expect(trams.size).toBe(2);
  });

  it('snaps to the target after a long gap (a hidden tab)', () => {
    const store = new TrainStore(new Tracks(network()));
    store.reset(snap(0, [tuple(1, 0, 0, 100)]), 0);
    store.frame(0, 0, makeFrame(4));
    const frame = store.frame(60_000, 60_000, makeFrame(4));
    expect(frame.positions[0]).toBeCloseTo(0.6 * 0.009, 6);
  });
});

describe('feed', () => {
  it('reads hello and delta frames and spots seq gaps', () => {
    const hello = readFrame(
      JSON.stringify({ type: 'hello', v: 1, sent: 5, net: 'n', snap: snap(1, []) }),
      null,
    );
    expect(hello).toMatchObject({
      seq: 1,
      resync: false,
      event: { type: 'snapshot', net: 'n', sent: 5 },
    });
    const next = readFrame(JSON.stringify({ type: 'delta', sent: 6, ...delta(2, []) }), 1);
    expect(next).toMatchObject({ seq: 2, resync: false, event: { type: 'delta', sent: 6 } });
    const gap = readFrame(JSON.stringify({ type: 'delta', sent: 6, ...delta(2, []) }), 0);
    expect(gap?.resync).toBe(true);
    expect(readFrame('pong', 1)).toBeNull();
    expect(readFrame('{"type":"other"}', 1)).toBeNull();
    const station = readFrame('{"type":"station","id":"S0","now":5,"live":false,"trains":[]}', 1);
    expect(station).toMatchObject({
      seq: null,
      resync: false,
      event: { type: 'station', sent: null },
    });
  });

  it('builds the live URLs', () => {
    expect(liveBase(undefined, 'https://x.example')).toBe('https://x.example');
    expect(liveBase(' https://live.example/ ', 'https://x.example')).toBe('https://live.example');
    expect(socketUrl('https://live.example')).toBe('wss://live.example/ws');
    expect(socketUrl('http://localhost:8787')).toBe('ws://localhost:8787/ws');
  });

  it('backs off from 1 s to 30 s with jitter', () => {
    expect(backoff(0, () => 0.5)).toBe(1_000);
    expect(backoff(3, () => 0.5)).toBe(8_000);
    expect(backoff(10, () => 0.5)).toBe(30_000);
    expect(backoff(10, () => 0)).toBe(22_500);
    expect(backoff(10, () => 1)).toBe(37_500);
  });

  it('scales dots gently with zoom', () => {
    expect(dotScale(8)).toBe(0.7);
    expect(dotScale(12)).toBeCloseTo(1.06);
    expect(dotScale(18)).toBe(1.6);
  });
});

describe('paintDots', () => {
  const frame = makeFrame(4);
  frame.count = 3;
  frame.lines.set([0, 1, 1]);
  frame.alpha.set([1, 1, 0.5]);
  const palette = [
    [255, 0, 0],
    [0, 0, 255],
  ] as const;
  const alphas = (bytes: Uint8Array) => [bytes[3], bytes[7], bytes[11]];

  it('colours each dot by its line, the halo fainter', () => {
    const core = new Uint8Array(16);
    const halo = new Uint8Array(16);
    paintDots(frame, { palette, live: 3, paused: false }, core, halo);
    expect([...core.subarray(0, 8)]).toEqual([255, 0, 0, 255, 0, 0, 255, 255]);
    expect(alphas(core)).toEqual([255, 255, 128]);
    expect(alphas(halo)).toEqual([70, 70, 35]);
  });

  it('dims only the live dots when the feed is paused', () => {
    const core = new Uint8Array(16);
    paintDots(frame, { palette, live: 2, paused: true }, core, new Uint8Array(16));
    expect(alphas(core)).toEqual([128, 128, 128]);
  });

  it('leaves out the dots of hidden lines', () => {
    const core = new Uint8Array(16);
    const halo = new Uint8Array(16);
    const shown = Uint8Array.of(1, 0);
    paintDots(frame, { palette, live: 3, paused: false, shown }, core, halo);
    expect(alphas(core)).toEqual([255, 0, 0]);
    expect(alphas(halo)).toEqual([70, 0, 0]);
  });
});

describe('picking a train', () => {
  it('finds the nearest visible dot within reach, and says where the train is', () => {
    const store = new TrainStore(new Tracks(network()));
    const locs = ['Between A and B'];
    const first: TrainTuple = [1, 0, 0, 500, 60, 0, 0, 0];
    store.reset({ ...snap(0, [first, tuple(2, 1, 500, -1)]), locs }, 0);
    store.frame(0, 0, makeFrame(4));
    const frame = store.frame(FADE_IN_MS, 0, makeFrame(4));
    const zoom = 14; // 1 px ≈ 0.0000429°
    const hit = nearestDot(frame, { lng: 0.0046, lat: 0 }, zoom, 14);
    expect(frame.ids[hit?.index ?? -1]).toBe(1);
    expect(hit?.distance).toBeLessThan(5);
    expect(nearestDot(frame, { lng: 0.007, lat: 0 }, zoom, 14)).toBeNull();
    expect(nearestDot(frame, { lng: 0.0046, lat: 0 }, zoom, 14, new Uint8Array(1))).toBeNull();
    expect(store.look(1)).toMatchObject({ seg: 0, loc: 'Between A and B', arrive: 60_000 });
    expect(store.look(2)).toMatchObject({ seg: 1, loc: null, arrive: null, gone: false });
    store.apply(delta(1_000, [], [1]), 1_000);
    expect(store.look(1)?.gone).toBe(true);
    expect(store.look(3)).toBeNull();
  });
});
