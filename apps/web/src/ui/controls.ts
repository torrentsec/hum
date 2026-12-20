// The map's controls (docs/SPEC.md §11): the Lines panel, a non-modal
// `<dialog popover>`, and the About dialog, modal. Their markup is in index.html;
// this fills the line list and keeps the filter, the map and the URL in step.

import type { NetworkFile } from '@hum/geo';
import { glowColour } from '../lines.ts';
import { countText, groupRuns, maskOf, readShown, writeShown } from './filter.ts';

/** Loads the Popover and Invoker Commands polyfills, each only where the browser lacks it. */
export function polyfill(): void {
  if (!Object.hasOwn(HTMLElement.prototype, 'popover')) void import('@oddbird/popover-polyfill');
  if (!('commandForElement' in HTMLButtonElement.prototype)) void import('invokers-polyfill');
}

function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const el = document.getElementById(id);
  if (!(el instanceof type)) throw new Error(`controls: #${id} is missing`);
  return el;
}

/**
 * Light dismiss for the About dialog where `closedby` is unsupported (Safari):
 * a press and a release both outside the dialog's box close it. The pointer
 * position is tested, not the target, as the dialog is also the target of its
 * own padding.
 */
export function lightDismiss(dialog: HTMLDialogElement): void {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e: PointerEvent): boolean => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    pressedOutside = outside(e);
  });
  dialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && outside(e)) dialog.close();
  });
}

/** Where the long-gap checkbox is remembered on this device: "off" or nothing. */
const HEAT_KEY = 'hum.heat';

/**
 * The Lines panel's "Long gaps glow warm" checkbox (SPEC §5.8): on unless it
 * was turned off on this device. A preference, not part of a shared link.
 */
export function startHeatToggle(onChange: (on: boolean) => void): void {
  const box = byId('heat-toggle', HTMLInputElement);
  try {
    box.checked = localStorage.getItem(HEAT_KEY) !== 'off';
  } catch {
    // Storage can be blocked (private modes): the default stands.
  }
  onChange(box.checked);
  box.addEventListener('change', () => {
    try {
      if (box.checked) localStorage.removeItem(HEAT_KEY);
      else localStorage.setItem(HEAT_KEY, 'off');
    } catch {
      // Not remembered, but still applied.
    }
    onChange(box.checked);
  });
}

/**
 * Fills the Lines panel and starts the filter from the URL. Returns the shown
 * mask (one byte per line) that the live layer reads every frame; `onHidden`
 * gets the hidden line ids on every change, to fade their track.
 */
export function startLineFilter(
  net: NetworkFile,
  onHidden: (hidden: string[]) => void,
): Uint8Array {
  const ids = net.lines.map((l) => l.id);
  const button = byId('lines-button', HTMLButtonElement);
  const count = byId('lines-count', HTMLSpanElement);
  const list = byId('lines-list', HTMLDivElement);
  const boxes: HTMLInputElement[] = [];

  for (const run of groupRuns(net.lines)) {
    const ul = document.createElement('ul');
    for (const line of run) {
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.name = 'line';
      input.value = line.id;
      const bar = document.createElement('span');
      bar.className = 'bar';
      bar.style.setProperty('--line', glowColour(line.colour));
      const label = document.createElement('label');
      label.append(input, bar, line.name);
      const li = document.createElement('li');
      li.append(label);
      ul.append(li);
      boxes.push(input);
    }
    list.append(ul);
  }

  const mask = new Uint8Array(ids.length);
  let shown = readShown(window.location.hash, ids) ?? new Set(ids);
  const sync = (toUrl: boolean): void => {
    for (const box of boxes) box.checked = shown.has(box.value);
    count.textContent = countText(shown.size, ids.length);
    maskOf(shown, ids, mask);
    onHidden(ids.filter((id) => !shown.has(id)));
    if (toUrl) {
      // MapLibre keeps `map=` up to date by reading the hash it finds, so `lines=` stays.
      const { pathname, search, hash } = window.location;
      window.history.replaceState(
        window.history.state,
        '',
        pathname + search + writeShown(hash, shown, ids),
      );
    }
  };

  list.addEventListener('change', (e) => {
    if (!(e.target instanceof HTMLInputElement)) return;
    shown = new Set(shown);
    if (e.target.checked) shown.add(e.target.value);
    else shown.delete(e.target.value);
    sync(true);
  });
  byId('lines-all', HTMLButtonElement).addEventListener('click', () => {
    shown = new Set(ids);
    sync(true);
  });
  byId('lines-none', HTMLButtonElement).addEventListener('click', () => {
    shown = new Set();
    sync(true);
  });
  // A link pasted into the address bar of an open page.
  window.addEventListener('hashchange', () => {
    shown = readShown(window.location.hash, ids) ?? new Set(ids);
    sync(false);
  });

  sync(false);
  button.hidden = false;
  return mask;
}
