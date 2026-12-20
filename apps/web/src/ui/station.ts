// The station sheet (docs/SPEC.md §11): tap or click a station dot for its next
// trains. A non-modal `<dialog>` (markup in index.html), so the map stays
// usable; live times from `GET /station/:naptan` every 30 s while it is open
// and the tab visible, trams from the timetable already loaded.

import { tramsAt, type TramTimetable } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl';
import { asOf, boardGroups, readBoard, type Board, type BoardGroup } from './board.ts';

/** A tap this close to a station dot (px) picks it. */
const HIT_PX = 12;
const REFRESH_MS = 30_000;
const TICK_MS = 15_000;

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
}

export function startStationSheet(
  map: MapLibreMap,
  net: NetworkFile,
  options: StationOptions,
): void {
  const dialog = byId('station', HTMLDialogElement);
  const title = byId('station-title', HTMLHeadingElement);
  const linesList = byId('station-lines', HTMLUListElement);
  const boardEl = byId('station-board', HTMLDivElement);
  const note = byId('station-note', HTMLParagraphElement);
  const index = new Map(net.stations.map((s, i) => [s.id, i]));
  const tram = net.lines.findIndex((l) => l.id === 'tram');

  let station = -1;
  let board: Board | null = null;
  let offset = 0; // server clock − client clock, from the last board
  let failed = false;
  let fetchedAt = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let abort: AbortController | null = null;

  const liveLines = (): boolean => (net.stations[station]?.lines ?? []).some((l) => l !== tram);

  const render = (): void => {
    const now = Date.now();
    const tt = options.trams();
    const calls =
      tt && net.stations[station]?.lines.includes(tram)
        ? tramsAt(tt, net.segments, station, now)
        : null;
    // Live times are on the server's clock; the timetable's on ours.
    const groups = boardGroups(net, station, board, null, now + offset).concat(
      boardGroups(net, station, null, calls, now).filter((g) => g.scheduled),
    );
    boardEl.replaceChildren(...groups.map(renderGroup));
    const parts: string[] = [];
    const at = asOf(board);
    if (liveLines()) {
      if (failed) parts.push('Live times are unavailable right now.');
      else if (!board && fetchedAt === 0) parts.push('Loading live times…');
      else if (!board?.live) parts.push('No live times for this station right now.');
      else if (at === null) parts.push('No trains due in the next 30 minutes.');
      else parts.push(`Live predictions as of ${clock.format(at)}.`);
    }
    if (groups.some((g) => g.scheduled)) parts.push('Trams are from the timetable.');
    else if (calls) parts.push('No trams due in the next 30 minutes.');
    note.textContent = parts.join(' ');
  };

  const load = async (): Promise<void> => {
    if (!liveLines()) return;
    abort?.abort();
    const ctrl = new AbortController();
    abort = ctrl;
    const id = net.stations[station]?.id ?? '';
    fetchedAt = Date.now();
    try {
      const res = await fetch(`${options.base}/station/${encodeURIComponent(id)}`, {
        signal: ctrl.signal,
      });
      const next = res.ok ? readBoard(await res.json()) : null;
      if (ctrl.signal.aborted) return;
      failed = next === null;
      if (next && next.id === id) {
        board = next;
        offset = next.now - Date.now();
      }
    } catch (error) {
      if (ctrl.signal.aborted) return;
      console.warn('station: live times unavailable', error);
      failed = true;
    }
    render();
  };

  const tick = (): void => {
    if (document.hidden) return;
    if (Date.now() - fetchedAt >= REFRESH_MS) void load();
    else render();
  };

  const close = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    abort?.abort();
    station = -1;
    if (dialog.open) dialog.close();
  };

  const open = (i: number): void => {
    const st = net.stations[i];
    if (!st) return;
    station = i;
    board = null;
    failed = false;
    fetchedAt = 0;
    title.textContent = st.name;
    linesList.replaceChildren(
      ...[...st.lines]
        .sort((a, b) => a - b)
        .map((li) => {
          const line = net.lines[li];
          const item = el('li', '');
          if (line) item.append(bar(line.colour), el('span', '', line.name));
          return item;
        }),
    );
    render();
    if (!dialog.open) dialog.show();
    reveal(st.lon, st.lat);
    void load();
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
    if (station >= 0) close();
  });
  document.addEventListener('keydown', (e) => {
    // A modal (About) on top handles its own Escape.
    if (e.key !== 'Escape' || !dialog.open || document.querySelector('dialog:modal')) return;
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
}
