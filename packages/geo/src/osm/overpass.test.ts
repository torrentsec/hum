import { describe, expect, it } from 'vitest';
import { parseOverpass } from './overpass.ts';

describe('parseOverpass', () => {
  it('reads track ways and route relations, and counts what it drops', () => {
    const rail = parseOverpass({
      version: 0.6,
      elements: [
        {
          type: 'way',
          id: 10,
          nodes: [1, 2],
          geometry: [
            { lat: 51.5, lon: -0.1 },
            { lat: 51.51, lon: -0.1 },
          ],
          tags: { railway: 'subway', tunnel: 'yes' },
        },
        // Not track: a platform way.
        { type: 'way', id: 11, nodes: [3, 4], geometry: [], tags: { railway: 'platform' } },
        // Geometry missing a node.
        {
          type: 'way',
          id: 12,
          nodes: [5, 6],
          geometry: [{ lat: 51.5, lon: -0.1 }],
          tags: { railway: 'rail' },
        },
        {
          type: 'relation',
          id: 20,
          members: [
            { type: 'node', ref: 1, role: 'stop' },
            { type: 'way', ref: 10, role: '' },
          ],
          tags: { type: 'route', route: 'subway', ref: 'Victoria', name: 'Victoria line: A → B' },
        },
        { type: 'node', id: 1, lat: 51.5, lon: -0.1 },
      ],
    });
    expect(rail.ways).toEqual([
      {
        id: 10,
        kind: 'subway',
        nodes: [1, 2],
        geometry: [
          [-0.1, 51.5],
          [-0.1, 51.51],
        ],
      },
    ]);
    expect(rail.routes).toEqual([
      {
        id: 20,
        route: 'subway',
        ref: 'Victoria',
        name: 'Victoria line: A → B',
        network: '',
        ways: [10],
      },
    ]);
    expect(rail.skipped).toBe(2);
  });

  it('rejects a body without elements', () => {
    expect(() => parseOverpass({ remark: 'runtime error' })).toThrow(/elements/);
  });
});
