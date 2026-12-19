import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildTflNetwork } from './build.ts';
import { TFL_LINES } from './lines.ts';
import { parseRouteSequence } from './route-sequence.ts';

// Recorded 2026-12-19 (Route/Sequence/all, Regular + Night), trimmed to the fields we read.
const fixture: unknown = JSON.parse(
  readFileSync(
    new URL('../../test/fixtures/route-sequence-waterloo-city.json', import.meta.url),
    'utf8',
  ),
);

describe('parseRouteSequence', () => {
  it('reads a recorded response', () => {
    const data = parseRouteSequence(fixture);
    expect(data.lineId).toBe('waterloo-city');
    expect(data.lineStrings).toHaveLength(2);
    expect(data.sequences.map((s) => s.stops.map((p) => p.id))).toEqual([
      ['940GZZLUBNK', '940GZZLUWLO'],
      ['940GZZLUWLO', '940GZZLUBNK'],
    ]);
    expect(data.routes.every((r) => r.serviceType === 'Regular')).toBe(true);
  });

  it('builds the line from the recorded lineStrings, with no straight fallbacks', () => {
    const line = TFL_LINES.find((l) => l.id === 'waterloo-city');
    if (!line) throw new Error('no waterloo-city line');
    const net = buildTflNetwork([{ line, data: parseRouteSequence(fixture) }]);
    expect(net.stations.map((s) => s.name)).toEqual(['Bank', 'Waterloo']);
    expect(net.segments).toHaveLength(2);
    expect(net.report.straight).toEqual([]);
    // TfL's lineStrings only join the stations (✅ 2026-12-19, every line), so the
    // cut is the straight line between Bank and Waterloo, ≈ 2.1 km.
    expect(net.segments[0]?.m).toBe(2112);
    expect(net.geoms[0]).toHaveLength(4);
  });

  it('fails loudly on a body of the wrong shape', () => {
    expect(() => parseRouteSequence({ lineId: 'x', lineStrings: 'nope' })).toThrow(
      'route sequence x: lineStrings is not an array',
    );
    expect(() => parseRouteSequence([])).toThrow('route sequence: not an object');
  });
});
