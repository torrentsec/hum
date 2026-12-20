// Live trains on the map (docs/SPEC.md §11): the feed fills the train store,
// and each animation frame redraws the dots as two deck.gl scatterplot layers,
// a soft additive halo under a small core, from reused typed arrays.

import { ScatterplotLayer } from '@deck.gl/layers';
import { MapboxOverlay } from '@deck.gl/mapbox';
import type { TramTimetable } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { glowColour } from '../lines.ts';
import { LiveFeed } from './feed.ts';
import { type Heat, readHeat, sameHeat } from './heat.ts';
import { Tracks } from './tracks.ts';
import { type Frame, makeFrame, TrainStore } from './trains.ts';
import { fetchTrams, placeTrams, TRAM_REFRESH_MS } from './trams.ts';

/** No message for this long: "Live feed paused" and the dots dim (SPEC §4.3). */
const PAUSED_MS = 90_000;

const rgb = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];

/** Dot size follows the zoom a little: small over all of London, larger close in. */
export function dotScale(zoom: number): number {
  return Math.min(1.6, Math.max(0.7, 0.7 + (zoom - 10) * 0.18));
}

export interface LiveOptions {
  base: string;
  status: (text: string) => void;
  /** The tram timetable file (SPEC §5.6); trams are drawn from it, dimmer. */
  tramsUrl?: string;
  /** One byte per line (1 shown, 0 hidden), read every frame: the line filter's (SPEC §11). */
  shown?: Uint8Array;
  /** Long gaps changed (SPEC §5.8): each message's whole list, or none while the feed is paused. */
  onHeat?: (heat: Heat) => void;
  /** The tram timetable, once loaded: the station sheet lists scheduled trams from it (§11). */
  onTrams?: (tt: TramTimetable) => void;
  /** A station's next trains arrived on the socket (§11), unchecked. */
  onStation?: (board: unknown) => void;
}

export interface LiveHandle {
  stop: () => void;
  /** Asks for a station's next trains on the live socket; false when it is not open. */
  askStation: (id: string) => boolean;
}

export interface Paint {
  palette: readonly (readonly [number, number, number])[];
  /** Dots before this index are live; the rest are the timetable's trams. */
  live: number;
  /** The live feed is paused: its dots dim, the timetable's don't. */
  paused: boolean;
  shown?: Uint8Array | undefined;
}

/**
 * Fills the core and halo colours (RGBA bytes) for the frame's dots. A hidden
 * line's dots get alpha 0: the halo blends additively, so they add nothing.
 */
export function paintDots(frame: Frame, p: Paint, colours: Uint8Array, halos: Uint8Array): void {
  for (let i = 0; i < frame.count; i++) {
    const line = frame.lines[i] ?? 0;
    const [r, g, b] = p.palette[line] ?? [200, 200, 200];
    const hidden = p.shown !== undefined && p.shown[line] === 0;
    const a = hidden ? 0 : (frame.alpha[i] ?? 0) * (p.paused && i < p.live ? 0.5 : 1);
    const j = 4 * i;
    colours[j] = halos[j] = r;
    colours[j + 1] = halos[j + 1] = g;
    colours[j + 2] = halos[j + 2] = b;
    colours[j + 3] = Math.round(255 * a);
    halos[j + 3] = Math.round(70 * a);
  }
}

/** Starts the feed and the render loop. */
export function startLive(map: MapLibreMap, net: NetworkFile, options: LiveOptions): LiveHandle {
  const tracks = new Tracks(net);
  const store = new TrainStore(tracks);
  const palette = net.lines.map((l) => rgb(glowColour(l.colour)));
  const overlay = new MapboxOverlay({ interleaved: false, layers: [] });
  map.addControl(overlay);

  let frame = makeFrame(1024);
  let colours = new Uint8Array(frame.lines.length * 4);
  let haloColours = new Uint8Array(frame.lines.length * 4);
  /** Server clock minus ours, from each frame's `sent`. */
  let offset: number | null = null;
  let lastMessage = 0;
  let mismatch = false;
  let quiet = false;
  let state: 'connecting' | 'live' | 'polling' = 'connecting';
  let heat: Heat = [];
  const setHeat = (next: Heat): void => {
    if (sameHeat(heat, next)) return;
    heat = next;
    options.onHeat?.(next);
  };

  const showStatus = (): void => {
    const now = Date.now();
    // Old gaps are not news: a paused or mismatched feed shows none.
    if (mismatch || (lastMessage > 0 && now - lastMessage > PAUSED_MS)) setHeat([]);
    if (mismatch) options.status('The map has been updated. Reload the page to see live trains.');
    else if (lastMessage === 0)
      options.status(state === 'polling' ? 'Live trains are unavailable right now.' : '');
    else if (now - lastMessage > PAUSED_MS)
      options.status('Live feed paused. Trains will return shortly.');
    else if (quiet) options.status('All quiet: no trains are running right now.');
    else options.status('');
  };

  const feed = new LiveFeed(options.base, {
    onState: (s) => {
      state = s;
      showStatus();
    },
    onEvent: (event) => {
      if (event.type === 'station') {
        options.onStation?.(event.board);
        return;
      }
      const now = Date.now();
      if (event.sent !== null) {
        const sample = event.sent - now;
        offset = offset === null ? sample : offset + 0.2 * (sample - offset);
      }
      if (event.type === 'snapshot') {
        mismatch = event.net !== net.hash;
        if (mismatch) {
          showStatus();
          return;
        }
        store.reset(event.snap, now);
        quiet = event.snap.quiet === true;
        setHeat(readHeat(event.snap.heat, net));
      } else {
        if (mismatch) return;
        store.apply(event.delta, now);
        quiet = event.delta.quiet === true;
        setHeat(readHeat(event.delta.heat, net));
      }
      lastMessage = now;
      showStatus();
    },
  });
  feed.start();
  const statusTimer = setInterval(showStatus, 10_000);

  // Scheduled trams in a store of their own: live snapshots never remove them.
  const trams = new TrainStore(tracks);
  let tramTimer: ReturnType<typeof setInterval> | null = null;
  const life = { stopped: false };
  if (options.tramsUrl) {
    fetchTrams(options.tramsUrl, net)
      .then((tt) => {
        if (!tt || life.stopped) return;
        options.onTrams?.(tt);
        placeTrams(trams, tt, Date.now());
        tramTimer = setInterval(() => {
          placeTrams(trams, tt, Date.now());
        }, TRAM_REFRESH_MS);
      })
      .catch((error: unknown) => {
        console.warn('trams: timetable unavailable', error);
      });
  }

  let raf = 0;
  const draw = (): void => {
    raf = requestAnimationFrame(draw);
    const now = Date.now();
    frame = store.frame(now, now + (offset ?? 0), frame);
    const live = frame.count;
    frame = trams.frame(now, now, frame, live);
    if (colours.length < frame.lines.length * 4) {
      colours = new Uint8Array(frame.lines.length * 4);
      haloColours = new Uint8Array(frame.lines.length * 4);
    }
    // A paused feed dims the live dots; the timetable's trams don't depend on it.
    const paused = lastMessage > 0 && now - lastMessage > PAUSED_MS;
    paintDots(frame, { palette, live, paused, shown: options.shown }, colours, haloColours);
    const scale = dotScale(map.getZoom());
    const data = (fill: Uint8Array) => ({
      length: frame.count,
      attributes: {
        getPosition: { value: frame.positions, size: 2 },
        getFillColor: { value: fill, size: 4, normalized: true },
      },
    });
    overlay.setProps({
      layers: [
        new ScatterplotLayer({
          id: 'train-halo',
          data: data(haloColours),
          radiusUnits: 'pixels',
          getRadius: 9 * scale,
          stroked: false,
          parameters: {
            depthCompare: 'always',
            blendColorOperation: 'add',
            blendColorSrcFactor: 'src-alpha',
            blendColorDstFactor: 'one',
          },
        }),
        new ScatterplotLayer({
          id: 'train-core',
          data: data(colours),
          radiusUnits: 'pixels',
          getRadius: 2.8 * scale,
          stroked: false,
          parameters: { depthCompare: 'always' },
        }),
      ],
    });
  };
  raf = requestAnimationFrame(draw);

  return {
    stop: () => {
      life.stopped = true;
      cancelAnimationFrame(raf);
      clearInterval(statusTimer);
      if (tramTimer !== null) clearInterval(tramTimer);
      feed.stop();
      map.removeControl(overlay);
    },
    askStation: (id) => feed.askStation(id),
  };
}
