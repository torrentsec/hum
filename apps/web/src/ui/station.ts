// The station sheet (docs/SPEC.md §11): tap or click a station dot for its next
// trains. A non-modal `<dialog>` (markup in index.html), so the map stays
// usable. A dot opens its whole station complex: Liverpool Street's three stops
// are one sheet. Live times every 30 s while it is open and the tab visible,
// asked for on the live socket (`GET /station/:naptan` when the socket is down
// or does not answer); trams from the timetable already loaded.

import { complexOf, tramsAt, type TramCall, type TramTimetable } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import type { Map as MapLibreMap, Point } from 'maplibre-gl';
import { Asker } from './ask.ts';
import {
  boardGroups,
  busyText,
  linesAt,
  readBoard,
  stationNote,
  type Board,
  type BoardGroup,
} from './board.ts';
import { bar, byId, clock, closeOnEscape, el, reveal } from './dom.ts';

/** A tap this close to a station dot (px) picks it. */
const HIT_PX = 12;
const REFRESH_MS = 30_000;
const TICK_MS = 15_000;

function renderGroup(g: BoardGroup): HTMLElement {
  const section = el('section', g.scheduled ? 'group scheduled' : 'group');
  const head = el('h3', '');
  head.append(bar(g.colour), el('span', '', g.name));
  if (g.heading) head.append(el('span', 'platform', g.heading));
  const list = el('ol', '');
  for (const r of g.rows) {
    const li = el('li', '');
    li.append(el('span', 'dest', r.dest), el('span', 'when', r.when));
    list.append(li);
  }
  section.append(head, list);
  return section;
}

export interface StationOptions {
  /** The live Worker's base URL. */
  base: string;
  /** The tram timetable, once loaded (null before, or when unavailable). */
  trams: () => TramTimetable | null;
  /** Asks the live socket for a station's next trains; false when it is not open. */
  ask: (id: string) => boolean;
}

export interface StationSheet {
  /** A station's next trains that arrived on the live socket, unchecked. */
  received: (body: unknown) => void;
  /** Opens a station's sheet; with `zoom`, flies there first (a search result). */
  open: (station: number, zoom?: number) => void;
  close: () => void;
  /** The station dot nearest a point on the map, and how far off it is (px). */
  at: (point: Point) => { station: number; distance: number } | null;
}

export function startStationSheet(
  map: MapLibreMap,
  net: NetworkFile,
  options: StationOptions,
): StationSheet {
  const dialog = byId('station', HTMLDialogElement);
  const title = byId('station-title', HTMLHeadingElement);
  const linesList = byId('station-lines', HTMLUListElement);
  const boardEl = byId('station-board', HTMLDivElement);
  const note = byId('station-note', HTMLParagraphElement);
  const busyEl = byId('station-busy', HTMLParagraphElement);
  const index = new Map(net.stations.map((s, i) => [s.id, i]));
  const tram = net.lines.findIndex((l) => l.id === 'tram');

  /** The open complex's stops, primary first; empty when closed. */
  let members: readonly number[] = [];
  let board: Board | null = null;
  let offset = 0; // server clock − client clock, from the last board
  let failed = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const liveLines = (): boolean => linesAt(net, members).some((l) => l !== tram);
  const tramStops = (): number[] =>
    members.filter((m) => net.stations[m]?.lines.includes(tram) ?? false);
  /** The id the server knows the complex by: its primary's. */
  const openId = (): string | undefined => net.stations[members[0] ?? -1]?.id;

  const render = (): void => {
    const now = Date.now();
    const tt = options.trams();
    const stops = tramStops();
    const hasTram = stops.length > 0;
    let calls: TramCall[] | null = null;
    if (tt && hasTram) {
      calls = stops.flatMap((m) => tramsAt(tt, net.segments, m, now)).sort((a, b) => a.at - b.at);
    }
    // Live times are on the server's clock; the timetable's on ours.
    const groups = boardGroups(net, members, board, null, now + offset).concat(
      boardGroups(net, members, null, calls, now).filter((g) => g.scheduled),
    );
    boardEl.replaceChildren(...groups.map(renderGroup));
    const busy = busyText(board?.busy ?? null);
    busyEl.textContent = busy ?? '';
    busyEl.hidden = busy === null;
    note.textContent = stationNote(
      {
        live: liveLines(),
        tram: hasTram,
        timetable: tt !== null,
        trams: groups.some((g) => g.scheduled),
        failed,
        board,
      },
      (ms) => clock.format(ms),
    );
  };

  /** A board for the open station (null: the request failed). */
  const accept = (next: Board | null): void => {
    failed = next === null;
    if (next) {
      board = next;
      offset = next.now - Date.now();
    }
    render();
  };

  const asker = new Asker<string>(
    options.ask,
    (id) => `${options.base}/station/${encodeURIComponent(id)}`,
    (body, id) => {
      const next = body === null ? null : readBoard(body);
      if (next && next.id !== id) return;
      accept(next);
    },
  );

  /** Asks for the open station's live times; a tram stop only needs drawing again. */
  const load = (): void => {
    const id = openId();
    if (!liveLines() || id === undefined) {
      render();
      return;
    }
    asker.ask(id);
  };

  const tick = (): void => {
    if (document.hidden) return;
    if (asker.age() >= REFRESH_MS) load();
    else render();
  };

  const close = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    asker.stop();
    members = [];
    if (dialog.open) dialog.close();
  };

  const open = (i: number, zoom?: number): void => {
    const st = net.stations[i];
    if (!st) return;
    const complex = complexOf(net.stations, i);
    members = complex?.members ?? [i];
    board = null;
    failed = false;
    asker.stop();
    title.textContent = complex?.name ?? st.name;
    linesList.replaceChildren(
      ...linesAt(net, members).map((li) => {
        const line = net.lines[li];
        const item = el('li', '');
        if (line) item.append(bar(line.colour), el('span', '', line.name));
        return item;
      }),
    );
    render();
    if (!dialog.open) dialog.show();
    reveal(map, dialog, [st.lon, st.lat], zoom);
    load();
    if (timer === null) timer = setInterval(tick, TICK_MS);
  };

  // The credits' height, so the sheet sits above them on narrow screens.
  const credits = map.getContainer().querySelector('.maplibregl-ctrl-bottom-right');
  if (credits) {
    new ResizeObserver(() => {
      document.documentElement.style.setProperty(
        '--credits',
        `${String(Math.ceil(credits.getBoundingClientRect().height))}px`,
      );
    }).observe(credits);
  }

  byId('station-close', HTMLButtonElement).addEventListener('click', close);
  dialog.addEventListener('close', () => {
    if (members.length > 0) close();
  });
  closeOnEscape(dialog, close);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && dialog.open) tick();
  });

  const at = ({ x, y }: Point): { station: number; distance: number } | null => {
    if (!map.getLayer('station')) return null;
    const hits = map.queryRenderedFeatures(
      [
        [x - HIT_PX, y - HIT_PX],
        [x + HIT_PX, y + HIT_PX],
      ],
      { layers: ['station'] },
    );
    let best: number | null = null;
    let bestD = Infinity;
    for (const f of hits) {
      const id: unknown = f.properties['id'];
      const i = typeof id === 'string' ? index.get(id) : undefined;
      const s = i === undefined ? undefined : net.stations[i];
      if (i === undefined || !s) continue;
      const p = map.project([s.lon, s.lat]);
      const d = (p.x - x) ** 2 + (p.y - y) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best === null ? null : { station: best, distance: Math.sqrt(bestD) };
  };
  return {
    received: (body) => {
      const next = members.length === 0 ? null : readBoard(body);
      if (!next || next.id !== openId()) return; // late, for a station since closed
      asker.settle();
      accept(next);
    },
    open,
    close,
    at,
  };
}
