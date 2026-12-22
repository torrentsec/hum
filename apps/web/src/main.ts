// Hum web client: the dark map with every line, and the live trains from the
// live Worker over a WebSocket (docs/SPEC.md §11). The Worker's URL comes from
// VITE_LIVE_URL at build time (the web app is on Pages; SPEC §15 C2).

import 'maplibre-gl/dist/maplibre-gl.css';
import './app.css';
import type { TramTimetable } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import { AttributionControl, Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
// MapLibre looks for its worker next to its own module, which bundling moves:
// ship the (self-contained) worker file as an asset and point MapLibre at it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { liveBase } from './live/feed.ts';
import type { Heat } from './live/heat.ts';
import { startLive, type LiveHandle } from './live/live-layer.ts';
import { addNetworkLayers, drawView, setHeat, setHiddenLines, showHeat } from './map-layers.ts';
import { baseStyle } from './style.ts';
import { lightDismiss, polyfill, startHeatToggle, startLineFilter } from './ui/controls.ts';
import { startPicking } from './ui/pick.ts';
import { startSearch } from './ui/search.ts';
import type { View } from './ui/view.ts';
import { DIAGRAM_ZOOM, startViewSwitch } from './ui/view-switch.ts';
import { startStationSheet } from './ui/station.ts';
import { startTrainCard } from './ui/train.ts';

type Bounds = [[number, number], [number, number]];

/** Greater London (SPEC §6.2's bbox): the first view on wide screens. */
const LONDON: Bounds = [
  [-0.51, 51.28],
  [0.34, 51.7],
];
/** Roughly zones 1–4: the first view on portrait screens, where all of London is a thin strip. */
const INNER: Bounds = [
  [-0.3, 51.42],
  [0.08, 51.6],
];

/** Attributions per SPEC §9; the basemap's own come from its TileJSON. */
const ATTRIBUTION = [
  'Powered by TfL Open Data',
  '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>',
  'Contains public sector information licensed under the Open Government Licence v3.0.',
  'Hum is an independent project, not affiliated with or endorsed by any transport operator.',
];

/** The status line is a live region that is always present, so its new text is announced. */
let noticeUntil = 0;

function showStatus(text: string): void {
  const el = document.getElementById('status');
  if (el && Date.now() >= noticeUntil) el.textContent = text;
}

/** A message the live layer's status line does not replace for a few seconds. */
function showNotice(text: string): void {
  noticeUntil = 0;
  showStatus(text);
  noticeUntil = Date.now() + 6_000;
}

function failed(error: unknown): void {
  console.error(error);
  showStatus('The line map could not be loaded. Try again in a moment.');
}

async function loadNetwork(): Promise<NetworkFile> {
  const res = await fetch(`${import.meta.env.BASE_URL}geo/network.v1.json`);
  if (!res.ok) throw new Error(`network: HTTP ${String(res.status)}`);
  const body: unknown = await res.json();
  if (typeof body !== 'object' || body === null || (body as { v?: unknown }).v !== 1) {
    throw new Error('network: unsupported file version');
  }
  return body as NetworkFile;
}

setWorkerUrl(workerUrl);
polyfill();
const about = document.getElementById('about');
if (about instanceof HTMLDialogElement) lightDismiss(about);

// Fetch the network while the map starts; a failure is handled at once, as it may
// come before the style is ready.
const network = loadNetwork().catch((error: unknown) => {
  failed(error);
  return null;
});

function start(): void {
  const map = new MapLibreMap({
    container: 'map',
    style: baseStyle(),
    bounds: window.innerWidth < window.innerHeight ? INNER : LONDON,
    fitBoundsOptions: { padding: 12 },
    // The view lives in the URL as #map=zoom/lat/lon, leaving room for other
    // parameters (SPEC §11): a shared link opens on the same place.
    hash: 'map',
    minZoom: 8,
    maxZoom: 17.5,
    maxBounds: [
      [-1.4, 50.9],
      [1.2, 52.1],
    ],
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    attributionControl: false,
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  // Not `compact`: MapLibre then collapses the credits only on narrow screens.
  map.addControl(new AttributionControl({ customAttribution: ATTRIBUTION }), 'bottom-right');

  // Lines go on as soon as the style is parsed, not on 'load': if the basemap's
  // tiles can't be reached, the lines still show.
  map.once('style.load', () => {
    network
      .then((net) => {
        if (!net) return;
        addNetworkLayers(map, net);
        document.documentElement.dataset['network'] = net.hash;
        const shown = startLineFilter(net, (hidden) => {
          setHiddenLines(map, hidden);
        });
        startHeatToggle((on) => {
          showHeat(map, on);
        });
        const base = liveBase(import.meta.env.VITE_LIVE_URL, window.location.origin);
        let trams: TramTimetable | null = null;
        let live: LiveHandle | null = null;
        let lastHeat: Heat = [];
        let view = (): View => 'map';
        const sheet = startStationSheet(map, net, {
          base,
          trams: () => trams,
          ask: (id) => live?.askStation(id) ?? false,
        });
        const card = startTrainCard(map, net, {
          base,
          trams: () => trams,
          live: () => live,
          openStation: (i) => {
            card.close();
            sheet.open(i);
          },
        });
        startPicking(map, { live: () => live, sheet, card });
        startSearch(net, (i, zoom) => {
          card.close();
          sheet.open(i, view() === 'diagram' ? DIAGRAM_ZOOM : zoom);
        });
        live = startLive(map, net, {
          base,
          status: showStatus,
          tramsUrl: `${import.meta.env.BASE_URL}geo/trams.v1.json`,
          shown,
          onHeat: (heat) => {
            lastHeat = heat;
            setHeat(map, net, heat);
          },
          onTrams: (tt) => {
            trams = tt;
          },
          onTrain: (answer) => {
            card.received(answer);
          },
          onStation: (board) => {
            sheet.received(board);
          },
        });
        view = startViewSwitch(map, net, {
          url: `${import.meta.env.BASE_URL}geo/diagram.v1.json`,
          status: showNotice,
          fit: window.innerWidth < window.innerHeight ? INNER : LONDON,
          onView: (next) => {
            live.moved(next === 'diagram');
            drawView(map, net, next);
            setHeat(map, net, lastHeat);
          },
        });
      })
      .catch(failed);
  });
}

try {
  start();
} catch (error) {
  // MapLibre throws at once when WebGL is unavailable or turned off.
  console.error(error);
  showStatus('This map needs WebGL, which this browser has turned off or does not support.');
}
