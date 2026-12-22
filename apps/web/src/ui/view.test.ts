import type { DiagramFile, NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { readDiagram, readView, Views, writeView } from './view.ts';

const network = (): NetworkFile =>
  ({
    hash: 'abc',
    stations: [
      { id: 'a', lon: 0, lat: 51 },
      { id: 'b', lon: 1, lat: 51 },
    ],
    segments: [{ from: 0, to: 1, geom: 0, rev: false }],
    geoms: [[0, 51, 1, 51]],
  }) as unknown as NetworkFile;
const diagram: DiagramFile = {
  v: 1,
  net: 'abc',
  stations: [
    [5, 52],
    [6, 52],
  ],
  geoms: [[6, 52, 5, 52]],
  segs: [[0, 1]],
};

describe('the view in the address', () => {
  it('reads and writes view=diagram next to the rest', () => {
    expect(readView('#map=9/51/0&view=diagram')).toBe('diagram');
    expect(readView('#map=9/51/0')).toBe('map');
    expect(readView('')).toBe('map');
    expect(writeView('#map=9/51/0&lines=dlr', 'diagram')).toBe(
      '#map=9/51/0&lines=dlr&view=diagram',
    );
    expect(writeView('#map=9/51/0&view=diagram', 'map')).toBe('#map=9/51/0');
    expect(writeView('#view=diagram', 'map')).toBe('');
  });
});

describe('Views', () => {
  it('moves the network to the diagram and back exactly', () => {
    const net = network();
    const views = new Views(net);
    views.apply(diagram);
    expect(views.view).toBe('diagram');
    expect(net.stations[1]).toMatchObject({ lon: 6, lat: 52 });
    expect(net.segments[0]).toMatchObject({ geom: 0, rev: true });
    expect(views.nearest([5.9, 52])).toBe(1);
    expect(views.bounds()).toEqual([
      [5, 52],
      [6, 52],
    ]);
    views.apply(null);
    expect(net).toEqual(network());
  });

  it('refuses a diagram drawn for another network', () => {
    const net = network();
    expect(readDiagram(diagram, net)).toBe(diagram);
    expect(readDiagram({ ...diagram, net: 'old' }, net)).toBeNull();
    expect(readDiagram({ ...diagram, segs: [] }, net)).toBeNull();
    expect(readDiagram(null, net)).toBeNull();
  });
});
