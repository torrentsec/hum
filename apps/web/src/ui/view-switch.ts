// The Diagram / Map button (docs/SPEC.md §11): switches the view, keeps the place
// looked at, and puts the choice in the address.

import type { DiagramFile, NetworkFile } from '@hum/geo';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { byId } from './dom.ts';
import { readDiagram, readView, Views, writeView, type View } from './view.ts';

/** Close enough on the diagram to see a stop and its neighbours, named. */
export const DIAGRAM_ZOOM = 12.2;
/** Zoomed out further than this, the switch shows the whole network rather than one place. */
const OVERVIEW: Record<View, number> = { map: 11, diagram: 10.4 };
/** The diagram spaces central stations out: a place shows as much of it this much further out. */
const CLOSER = 2;

export interface ViewSwitchOptions {
  url: string;
  status: (text: string) => void;
  /** The map's first view: where an overview of the real map goes. */
  fit: [[number, number], [number, number]];
  /** The network's coordinates have changed: draw it again. */
  onView: (view: View) => void;
}

export function startViewSwitch(
  map: MapLibreMap,
  net: NetworkFile,
  options: ViewSwitchOptions,
): void {
  const button = byId('view-button', HTMLButtonElement);
  const views = new Views(net);
  let diagram: DiagramFile | null = null;

  const load = async (): Promise<DiagramFile | null> => {
    if (diagram) return diagram;
    try {
      const res = await fetch(options.url);
      if (res.ok) diagram = readDiagram(await res.json(), net);
    } catch (error) {
      console.warn('diagram unavailable', error);
    }
    return diagram;
  };

  const show = async (view: View, place: boolean): Promise<void> => {
    if (view === views.view) return;
    button.disabled = true;
    const next = view === 'diagram' ? await load() : null;
    button.disabled = false;
    if (view === 'diagram' && !next) {
      options.status('The diagram could not be loaded. Try again in a moment.');
      return;
    }
    const { lng, lat } = map.getCenter();
    const zoom = map.getZoom();
    const overview = zoom < OVERVIEW[views.view];
    const station = views.nearest([lng, lat]);
    views.apply(next);
    options.onView(view);
    button.textContent = view === 'diagram' ? 'Map' : 'Diagram';
    const at = net.stations[station];
    if (place) {
      if (overview || !at)
        map.fitBounds(view === 'diagram' ? middle(views.bounds()) : options.fit, {
          padding: { top: 64, bottom: 48, left: 24, right: 24 },
          animate: false,
        });
      else
        map.jumpTo({
          center: [at.lon, at.lat],
          zoom: view === 'diagram' ? Math.max(zoom - CLOSER, OVERVIEW.diagram) : zoom + CLOSER,
        });
    }
    const { pathname, search, hash } = window.location;
    window.history.replaceState(
      window.history.state,
      '',
      pathname + search + writeView(hash, view),
    );
  };

  button.addEventListener('click', () => {
    void show(views.view === 'map' ? 'diagram' : 'map', true);
  });
  window.addEventListener('hashchange', () => {
    void show(readView(window.location.hash), false);
  });
  button.hidden = false;
  // A shared link opens on its own place; without one, the whole diagram.
  if (readView(window.location.hash) === 'diagram')
    void show('diagram', !/[#&]map=/.test(FIRST_HASH));
}

/** On a portrait screen the whole width would be a thin strip: the middle of it instead. */
function middle([[w, s], [e, n]]: ReturnType<Views['bounds']>): ReturnType<Views['bounds']> {
  if (window.innerWidth >= window.innerHeight)
    return [
      [w, s],
      [e, n],
    ];
  const x = (e - w) * 0.27;
  return [
    [w + x, s],
    [e - x, n],
  ];
}

/** The address as the page opened: the map writes its own place there soon after. */
const FIRST_HASH = window.location.hash;
