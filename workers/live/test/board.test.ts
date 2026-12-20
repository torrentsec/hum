import { readFileSync } from 'node:fs';
import { loadNetwork, type Network, type Prediction } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { board, PER_PLATFORM, STALE_MS, stationOf, type LineBoard } from '../src/poll/board.ts';

const repo = new URL('../../../', import.meta.url);
const net: Network = loadNetwork(
  JSON.parse(
    readFileSync(new URL('apps/web/public/geo/network.v1.json', repo), 'utf8'),
  ) as NetworkFile,
);

const line = (id: string) => net.lineIdx.get(id) ?? -1;
const KX = stationOf(net, '940GZZLUKSX') ?? -1;
const OAK = stationOf(net, '940GZZLUOAK') ?? -1;
const COCKFOSTERS = stationOf(net, '940GZZLUCKS') ?? -1;
const NOW = Date.parse('2026-12-20T15:00:00Z');
const MIN = 60_000;

function pred(l: string, station: number, eta: number, more: Partial<Prediction> = {}): Prediction {
  return {
    line: line(l),
    vehicle: null,
    station,
    eta,
    dest: null,
    platform: 'Westbound - Platform 1',
    direction: null,
    loc: null,
    ...more,
  };
}

describe('station board', () => {
  it('finds stations by NaPTAN id', () => {
    expect(KX).toBeGreaterThanOrEqual(0);
    expect(net.stations[KX]?.lines.length).toBeGreaterThan(3);
    expect(stationOf(net, '940GZZNOWHERE')).toBeNull();
  });

  it("lists the station's next trains across its lines, soonest first", () => {
    const at = NOW - 20_000;
    const lines = new Map<number, LineBoard>([
      [
        line('piccadilly'),
        {
          at,
          preds: [
            pred('piccadilly', KX, NOW + 4 * MIN, {
              dest: COCKFOSTERS,
              platform: 'Eastbound - Platform 6',
            }),
            pred('piccadilly', OAK, NOW + MIN), // another station
            pred('piccadilly', KX, NOW + 2 * MIN, { platform: 'Westbound - Platform 5' }),
          ],
        },
      ],
      [line('victoria'), { at, preds: [pred('victoria', KX, NOW + 3 * MIN)] }],
    ]);
    const b = board(net, KX, lines, NOW);
    expect(b.id).toBe('940GZZLUKSX');
    expect(b.live).toBe(true);
    expect(b.trains.map((t) => [t.line, t.eta - NOW, t.dest])).toEqual([
      ['piccadilly', 2 * MIN, null],
      ['victoria', 3 * MIN, null],
      ['piccadilly', 4 * MIN, 'Cockfosters'],
    ]);
    expect(b.trains[0]?.platform).toBe('Westbound - Platform 5');
    expect(b.trains.every((t) => t.at === at)).toBe(true);
  });

  it('keeps a due train half a minute, drops older ones, and caps each platform', () => {
    const preds = [
      pred('victoria', KX, NOW - 40_000),
      pred('victoria', KX, NOW - 20_000),
      ...Array.from({ length: 6 }, (_, i) => pred('victoria', KX, NOW + (i + 1) * MIN)),
      pred('victoria', KX, NOW + 9 * MIN, { platform: 'Southbound - Platform 4' }),
    ];
    const b = board(net, KX, new Map([[line('victoria'), { at: NOW, preds }]]), NOW);
    expect(b.trains[0]?.eta).toBe(NOW - 20_000);
    expect(b.trains.filter((t) => t.platform === 'Westbound - Platform 1')).toHaveLength(
      PER_PLATFORM,
    );
    expect(b.trains.at(-1)?.platform).toBe('Southbound - Platform 4');
  });

  it('lists a train named twice at one platform once', () => {
    const preds = [
      pred('victoria', KX, NOW + MIN, { vehicle: '214' }),
      pred('victoria', KX, NOW + MIN + 5_000, { vehicle: '214' }),
      pred('victoria', KX, NOW + 2 * MIN, { vehicle: '215' }),
    ];
    const b = board(net, KX, new Map([[line('victoria'), { at: NOW, preds }]]), NOW);
    expect(b.trains.map((t) => t.eta - NOW)).toEqual([MIN, 2 * MIN]);
  });

  it('keeps the soonest entry of a train named at two platforms, whatever the feed order', () => {
    const preds = [
      pred('victoria', KX, NOW + 3 * MIN, { vehicle: '214', platform: 'Southbound - Platform 4' }),
      pred('victoria', KX, NOW + MIN, { vehicle: '214' }),
      pred('victoria', KX, NOW + 2 * MIN), // no vehicle id (as on the DLR): never matched
      pred('victoria', KX, NOW + 2 * MIN),
    ];
    const b = board(net, KX, new Map([[line('victoria'), { at: NOW, preds }]]), NOW);
    expect(b.trains.map((t) => [t.eta - NOW, t.platform])).toEqual([
      [MIN, 'Westbound - Platform 1'],
      [2 * MIN, 'Westbound - Platform 1'],
      [2 * MIN, 'Westbound - Platform 1'],
    ]);
  });

  it('does not show a line whose predictions are older than three minutes', () => {
    const preds = [pred('victoria', KX, NOW + MIN)];
    const old = new Map([[line('victoria'), { at: NOW - STALE_MS - 1, preds }]]);
    expect(board(net, KX, old, NOW)).toEqual({
      id: '940GZZLUKSX',
      now: NOW,
      live: false,
      trains: [],
      busy: null,
    });
    const recent = new Map([[line('victoria'), { at: NOW - STALE_MS, preds }]]);
    expect(board(net, KX, recent, NOW).trains).toHaveLength(1);
  });

  it('is not live until one of its lines has predictions', () => {
    const b = board(net, KX, new Map([[line('dlr'), { at: NOW, preds: [] }]]), NOW);
    expect(b).toEqual({ id: '940GZZLUKSX', now: NOW, live: false, trains: [], busy: null });
    expect(board(net, KX, new Map([[line('victoria'), { at: NOW, preds: [] }]]), NOW).live).toBe(
      true,
    );
  });

  it("lists a whole complex: Liverpool Street's three stops on one board", () => {
    const LVT = stationOf(net, '940GZZLULVT') ?? -1;
    const LL = stationOf(net, '910GLIVSTLL') ?? -1;
    const SHENFIELD_END = stationOf(net, '910GLIVST') ?? -1;
    const lines = new Map<number, LineBoard>([
      [line('central'), { at: NOW, preds: [pred('central', LVT, NOW + 2 * MIN)] }],
      [
        line('elizabeth'),
        {
          at: NOW,
          preds: [
            pred('elizabeth', LL, NOW + MIN, { platform: 'Platform A' }),
            pred('elizabeth', OAK, NOW + MIN), // elsewhere
          ],
        },
      ],
      [
        line('weaver'),
        { at: NOW, preds: [pred('weaver', SHENFIELD_END, NOW + 3 * MIN, { dest: SHENFIELD_END })] },
      ],
    ]);
    for (const asked of [LVT, LL, SHENFIELD_END]) {
      const b = board(net, asked, lines, NOW);
      expect(b.id).toBe(net.stations[asked]?.id);
      expect(b.trains.map((t) => [t.line, t.eta - NOW])).toEqual([
        ['elizabeth', MIN],
        ['central', 2 * MIN],
        ['weaver', 3 * MIN],
      ]);
      // Destinations by the complex's name, not "London Liverpool Street"; this one ends here.
      expect(b.trains[2]).toMatchObject({ dest: 'Liverpool Street', ends: true });
      expect(b.trains[0]?.ends).toBe(false);
    }
  });

  it("lists the Elizabeth line at Barbican, whose platforms reach it from Farringdon's", () => {
    const BBN = stationOf(net, '940GZZLUBBN') ?? -1;
    const FX = stationOf(net, '910GFRNDXR') ?? -1;
    const lines = new Map<number, LineBoard>([
      [line('elizabeth'), { at: NOW, preds: [pred('elizabeth', FX, NOW + MIN)] }],
      [line('circle'), { at: NOW, preds: [pred('circle', BBN, NOW + 2 * MIN)] }],
    ]);
    const b = board(net, BBN, lines, NOW);
    expect(b.id).toBe('940GZZLUBBN');
    expect(b.trains.map((t) => t.line)).toEqual(['elizabeth', 'circle']);
    // Farringdon's own board has it too, but not Barbican's Circle line.
    expect(board(net, FX, lines, NOW).trains.map((t) => t.line)).toEqual(['elizabeth']);
  });
});
