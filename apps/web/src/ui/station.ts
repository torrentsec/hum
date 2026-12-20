// The station sheet (docs/SPEC.md §11): tap or click a station dot for its next
// trains. A non-modal `<dialog>` (markup in index.html), so the map stays
// usable. A dot opens its whole station complex: Liverpool Street's three stops
// are one sheet. Live times every 30 s while it is open and the tab visible,
// asked for on the live socket (`GET /station/:naptan` when the socket is down
// or does not answer); trams from the timetable already loaded.

import { complexOf, tramsAt, type TramCall, type TramTimetable } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl';
import {
  boardGroups,
  busyText,
  linesAt,
  readBoard,
  stationNote,
  type Board,
  type BoardGroup,
} from './board.ts';

/** A tap this close to a station dot (px) picks it. */
const HIT_PX = 12;
const REFRESH_MS = 30_000;
const TICK_MS = 15_000;
/** No answer on the socket this soon: ask over HTTP instead. */
const SOCKET_WAIT_MS = 5_000;

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const el = document.getElementById(id);
  if (!(el instanceof type)) throw new Error(`station: #${id} is missing`);
  return el;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function bar(colour: string): HTMLSpanElement {
  const b = el('span', 'bar');
  b.style.setProperty('--line', colour);
  b.setAttribute('aria-hidden', 'true');
  return b;
}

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
}

/** True when a popover (the Lines panel) is open: Escape is its to handle. */
function popoverOpen(): boolean {
  try {
    return document.querySelector(':popover-open') !== null;
  } catch {
    return false; // a browser without popovers
  }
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
  let askedAt = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let abort: AbortController | null = null;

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
    clearTimeout(waiting);
    failed = next === null;
    if (next) {
      board = next;
      offset = next.now - Date.now();
    }
    render();
  };

  const fetchBoard = async (id: string): Promise<void> => {
    abort?.abort();
    const ctrl = new AbortController();
    abort = ctrl;
    try {
      const res = await fetch(`${options.base}/station/${encodeURIComponent(id)}`, {
        signal: ctrl.signal,
      });
      const next = res.ok ? readBoard(await res.json()) : null;
      if (ctrl.signal.aborted || openId() !== id || (next && next.id !== id)) return;
      accept(next);
    } catch (error) {
      if (ctrl.signal.aborted) return;
      console.warn('station: live times unavailable', error);
      failed = true;
      render();
    }
  };

  /** Asks for the open station's live times; a tram stop only needs drawing again. */
  const load = (): void => {
    const id = openId();
    if (!liveLines() || id === undefined) {
      render();
      return;
    }
    askedAt = Date.now();
    clearTimeout(waiting);
    if (options.ask(id)) {
      waiting = setTimeout(() => void fetchBoard(id), SOCKET_WAIT_MS);
    } else void fetchBoard(id);
  };

  const tick = (): void => {
    if (document.hidden) return;
    if (Date.now() - askedAt >= REFRESH_MS) load();
    else render();
  };

  const close = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    clearTimeout(waiting);
    abort?.abort();
    members = [];
    if (dialog.open) dialog.close();
  };

  const open = (i: number): void => {
    const st = net.stations[i];
    if (!st) return;
    const complex = complexOf(net.stations, i);
    members = complex?.members ?? [i];
    board = null;
    failed = false;
    askedAt = 0;
    clearTimeout(waiting);
    abort?.abort();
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
    reveal(st.lon, st.lat);
    load();
    if (timer === null) timer = setInterval(tick, TICK_MS);
  };

  /** Where the sheet covers the station (along the bottom), slides the map to show it above. */
  const reveal = (lon: number, lat: number): void => {
    const sheet = dialog.getBoundingClientRect();
    const mapBox = map.getContainer().getBoundingClientRect();
    if (sheet.left > mapBox.left + 8) return; // a panel at the side: nothing covered
    const p = map.project([lon, lat]);
    const top = sheet.top - mapBox.top;
    if (p.y < top - 24) return;
    map.easeTo({ center: [lon, lat], offset: [0, -(mapBox.height - top) / 2], duration: 400 });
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
  document.addEventListener('keydown', (e) => {
    // A modal (About) or a popover (Lines) on top handles its own Escape.
    if (e.key !== 'Escape' || !dialog.open) return;
    if (document.querySelector('dialog:modal') || popoverOpen()) return;
    close();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && dialog.open) tick();
  });

  map.on('click', (e: MapMouseEvent) => {
    const { x, y } = e.point;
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
    if (best !== null) open(best);
  });
  map.on('mouseenter', 'station', () => {
    map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', 'station', () => {
    map.getCanvas().style.cursor = '';
  });

  return {
    received: (body) => {
      const next = members.length === 0 ? null : readBoard(body);
      if (!next || next.id !== openId()) return; // late, for a station since closed
      abort?.abort(); // an HTTP request in flight is not needed now
      accept(next);
    },
  };
}
