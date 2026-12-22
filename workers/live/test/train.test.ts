import { readFileSync } from 'node:fs';
import { loadNetwork, type Prediction, type Train } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { stationOf } from '../src/poll/board.ts';
import { trainCard } from '../src/poll/train.ts';

const net = loadNetwork(
  JSON.parse(
    readFileSync(new URL('../../../apps/web/public/geo/network.v1.json', import.meta.url), 'utf8'),
  ) as NetworkFile,
);
const NOW = Date.parse('2026-12-20T15:00:00Z');
const MIN = 60_000;
const victoria = net.lineIdx.get('victoria') ?? -1;
const at = (id: string) => stationOf(net, id) ?? -1;
const [EUSTON, WARREN, OXFORD, BRIXTON] = ['EUS', 'WRR', 'OXC', 'BXN'].map((x) =>
  at(`940GZZLU${x}`),
) as [number, number, number, number];
const SOUTH = 'Southbound - Platform 5';

const pred = (vehicle: string, station: number, mins: number, more: Partial<Prediction> = {}) => ({
  line: victoria,
  vehicle,
  station,
  eta: NOW + mins * MIN,
  dest: BRIXTON,
  platform: SOUTH,
  direction: 'outbound' as const,
  loc: null,
  ...more,
});
const train = {
  id: 7,
  line: victoria,
  key: 'victoria:201:940GZZLUBXN',
  vehicle: '201',
  dest: BRIXTON,
  n: EUSTON,
} as Train;

describe('trainCard', () => {
  const preds = [
    pred('201', EUSTON, 1, { via: 'Somewhere' }),
    pred('201', WARREN, 2),
    pred('201', OXFORD, 4),
    pred('202', EUSTON, 4), // behind
    pred('203', EUSTON, 9), // further behind
    pred('200', OXFORD, 1.5), // in front: already past Euston and Warren Street
    pred('301', EUSTON, 2, { platform: 'Northbound - Platform 4' }), // the other way
  ];

  it('gives the destination, the stops and the gaps in front and behind', () => {
    const c = trainCard(net, train, { at: NOW - 5_000, preds }, NOW);
    expect(c).toMatchObject({
      id: 7,
      live: true,
      line: 'victoria',
      at: NOW - 5_000,
      dest: '940GZZLUBXN',
      via: 'Somewhere',
      behind: 180,
      ahead: 150,
    });
    expect(c.stops).toEqual([
      { id: '940GZZLUEUS', platform: SOUTH, eta: NOW + MIN },
      { id: '940GZZLUWRR', platform: SOUTH, eta: NOW + 2 * MIN },
      { id: '940GZZLUOXC', platform: SOUTH, eta: NOW + 4 * MIN },
    ]);
  });

  it('does not take the same train listed twice for one in front or behind', () => {
    const twice = [pred('201', EUSTON, 1), pred('202', EUSTON, 1.2)];
    expect(trainCard(net, train, { at: NOW, preds: twice }, NOW)).toMatchObject({
      ahead: null,
      behind: null,
    });
  });

  it('keeps the destination but no times without recent predictions', () => {
    const gone = { live: false, dest: '940GZZLUBXN', stops: [], at: null };
    expect(trainCard(net, train, undefined, NOW)).toMatchObject(gone);
    expect(trainCard(net, train, { at: NOW - 4 * MIN, preds }, NOW)).toMatchObject(gone);
  });
});
