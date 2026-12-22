// The train card (docs/SPEC.md §11): tap a train's dot for where it is going,
// where it is, its next stops and the gaps around it. A non-modal `<dialog>`
// like the station sheet; the dot is ringed while it is open. The journey is
// asked for on the live socket every 30 s; a tram's comes from the timetable
// already loaded.

import { tramJourney, type TramTimetable } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { LiveHandle, TrainRef } from '../live/live-layer.ts';
import type { TrainLook } from '../live/trains.ts';
import { Asker } from './ask.ts';
import { bar, byId, clock, closeOnEscape, el, reveal } from './dom.ts';
import { readJourney, trainView, type Journey, type StopRow } from './train-view.ts';

const REFRESH_MS = 30_000;
const TICK_MS = 5_000;

export interface TrainCardOptions {
  /** The live Worker's base URL. */
  base: string;
  trams: () => TramTimetable | null;
  live: () => LiveHandle | null;
  openStation: (station: number) => void;
}

export interface TrainCard {
  open: (ref: TrainRef) => void;
  close: () => void;
  /** A train's journey that arrived on the live socket, unchecked. */
  received: (body: unknown) => void;
}

export function startTrainCard(
  map: MapLibreMap,
  net: NetworkFile,
  options: TrainCardOptions,
): TrainCard {
  const dialog = byId('train', HTMLDialogElement);
  const title = byId('train-title', HTMLHeadingElement);
  const lineEl = byId('train-line', HTMLParagraphElement);
  const where = byId('train-where', HTMLParagraphElement);
  const list = byId('train-stops', HTMLOListElement);
  const gaps = byId('train-gaps', HTMLParagraphElement);
  const note = byId('train-note', HTMLParagraphElement);
  const index = new Map(net.stations.map((s, i) => [s.id, i]));

  let ref: TrainRef | null = null;
  /** The last seen state, kept (as gone) once the dot has faded. */
  let look: TrainLook | null = null;
  /** The line it was opened on. */
  let line = -1;
  let journey: Journey | null = null;
  let failed = false;
  let drawn = '';
  let timer: ReturnType<typeof setInterval> | null = null;

  const accept = (next: Journey | null): void => {
    failed = next === null;
    // Ids can start over after a server reset: another line's train is not this one.
    if (next && (next.line === null || next.line === net.lines[line]?.id)) journey = next;
    render();
  };
  const asker = new Asker<number>(
    (id) => options.live()?.askTrain(id) ?? false,
    (id) => `${options.base}/train/${String(id)}`,
    (body, id) => {
      const next = body === null ? null : readJourney(body);
      if (next && next.id !== id) return;
      accept(next);
    },
  );

  /** Text only when it changed, so nothing is announced or redrawn for no reason. */
  const set = (node: HTMLElement, text: string): void => {
    if (node.textContent !== text) node.textContent = text;
    node.hidden = text === '';
  };

  const drawStops = (stops: readonly StopRow[]): void => {
    const key = JSON.stringify(stops);
    if (key === drawn) return;
    drawn = key;
    // The list is rebuilt under a keyboard user: keep the focus on the same station.
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && list.contains(active) ? active : null;
    const station = focused?.dataset['station'];
    list.replaceChildren(
      ...stops.map((s) => {
        const b = el('button', '');
        b.type = 'button';
        b.dataset['station'] = String(s.station);
        const label = el('span', '', s.name);
        if (s.detail) label.append(el('small', '', s.detail));
        b.append(label, el('span', 'when', s.when));
        const li = el('li', '');
        li.append(b);
        return li;
      }),
    );
    if (focused)
      (
        list.querySelector<HTMLElement>(`[data-station="${station ?? ''}"]`) ??
        list.querySelector('button') ??
        closeButton
      ).focus();
  };

  const render = (): void => {
    if (!ref) return;
    const seen = options.live()?.look(ref) ?? null;
    look = seen?.line === line ? seen : look && { ...look, gone: true };
    if (!look) return;
    const tt = options.trams();
    const now = Date.now() + (ref.scheduled ? 0 : (options.live()?.offset() ?? 0));
    const view = trainView(
      net,
      index,
      {
        look,
        journey,
        failed,
        tram: ref.scheduled && tt ? tramJourney(tt, net.segments, ref.id, now) : null,
        scheduled: ref.scheduled,
        now,
      },
      (ms) => clock.format(ms),
    );
    // A finished train keeps the title it had.
    if (!look.gone || title.textContent === '') set(title, view.title);
    set(where, view.where);
    drawStops(view.stops);
    set(gaps, view.gaps);
    set(note, view.note);
  };

  const tick = (): void => {
    if (document.hidden || !ref) return;
    if (!ref.scheduled && look?.gone !== true && asker.age() >= REFRESH_MS) asker.ask(ref.id);
    render();
  };

  const close = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    asker.stop();
    ref = null;
    options.live()?.select(null);
    if (dialog.open) dialog.close();
  };

  const open = (next: TrainRef): void => {
    const live = options.live();
    const seen = live?.look(next);
    if (!live || !seen) return;
    asker.stop();
    ref = next;
    look = seen;
    line = seen.line;
    journey = null;
    failed = false;
    drawn = '';
    live.select(next);
    const on = net.lines[line];
    lineEl.replaceChildren(...(on ? [bar(on.colour), el('span', '', on.name)] : []));
    title.textContent = '';
    render();
    if (!dialog.open) dialog.show();
    reveal(map, dialog, seen.at);
    if (!next.scheduled) asker.ask(next.id);
    timer ??= setInterval(tick, TICK_MS);
  };

  const closeButton = byId('train-close', HTMLButtonElement);
  closeButton.addEventListener('click', close);
  dialog.addEventListener('close', () => {
    if (ref) close();
  });
  closeOnEscape(dialog, close);
  document.addEventListener('visibilitychange', tick);
  list.addEventListener('click', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button') : null;
    const station = Number(b?.dataset['station'] ?? NaN);
    if (Number.isInteger(station)) options.openStation(station);
  });

  return {
    open,
    close,
    received: (body) => {
      const next = ref && !ref.scheduled ? readJourney(body) : null;
      if (!next || next.id !== ref?.id) return; // late, for a train since closed
      asker.settle();
      accept(next);
    },
  };
}
