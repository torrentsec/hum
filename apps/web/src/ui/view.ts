// The two ways to see the network (docs/SPEC.md §11): on the real map, or as
// Hum's own schematic diagram. The diagram swaps the network's coordinates in
// place, so everything that draws from them (lines, trains, heat, sheets) follows.

import type { DiagramFile, NetworkFile } from '@hum/geo';

export type View = 'map' | 'diagram';
type Place = [number, number];

const KEY = 'view';

/** `view=diagram` in a location hash; anything else is the map. */
export function readView(hash: string): View {
  return hash.replace(/^#/, '').split('&').includes(`${KEY}=diagram`) ? 'diagram' : 'map';
}

export function writeView(hash: string, view: View): string {
  const rest = hash
    .replace(/^#/, '')
    .split('&')
    .filter((p) => p !== '' && !p.startsWith(`${KEY}=`));
  if (view === 'diagram') rest.push(`${KEY}=diagram`);
  return rest.length > 0 ? `#${rest.join('&')}` : '';
}

/** A fetched diagram, if it was drawn for this network build. */
export function readDiagram(body: unknown, net: NetworkFile): DiagramFile | null {
  const d = body as DiagramFile | null;
  const fits =
    (d as { v?: unknown } | null)?.v === 1 &&
    d?.net === net.hash &&
    d.stations.length === net.stations.length &&
    d.segs.length === net.segments.length;
  return fits ? d : null;
}

/** Keeps the network's own coordinates, to go back to. */
export class Views {
  view: View = 'map';
  private readonly net: NetworkFile;
  private readonly real: DiagramFile;

  constructor(net: NetworkFile) {
    this.net = net;
    this.real = {
      v: 1,
      net: net.hash,
      stations: net.stations.map((s) => [s.lon, s.lat]),
      geoms: net.geoms,
      segs: net.segments.map((s) => [s.geom, Number(s.rev)]),
    };
  }

  /** Moves the network to a view; with no diagram, back to the map. */
  apply(diagram: DiagramFile | null): void {
    const to = diagram ?? this.real;
    this.view = diagram ? 'diagram' : 'map';
    this.net.stations.forEach((s, i) => {
      [s.lon, s.lat] = to.stations[i] ?? [s.lon, s.lat];
    });
    this.net.geoms = to.geoms;
    this.net.segments.forEach((s, i) => {
      const [geom, rev] = to.segs[i] ?? [s.geom, Number(s.rev)];
      s.geom = geom;
      s.rev = rev === 1;
    });
  }

  /** The station nearest a place, in the current view. */
  nearest([lon, lat]: Place): number {
    let best = 0;
    let bestD = Infinity;
    this.net.stations.forEach((s, i) => {
      const d = ((s.lon - lon) * 0.62) ** 2 + (s.lat - lat) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  /** The box round every station: [[west, south], [east, north]]. */
  bounds(): [Place, Place] {
    const lon = this.net.stations.map((s) => s.lon);
    const lat = this.net.stations.map((s) => s.lat);
    return [
      [Math.min(...lon), Math.min(...lat)],
      [Math.max(...lon), Math.max(...lat)],
    ];
  }
}
