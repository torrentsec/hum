// Small pieces the station sheet, the train card and the search share.

import type { Map as MapLibreMap } from 'maplibre-gl';
import { edgeColour } from '../lines.ts';

/** London time with seconds: "as of 16:05:30". */
export const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const node = document.getElementById(id);
  if (!(node instanceof type)) throw new Error(`#${id} is missing`);
  return node;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A line's colour as a short stroke. */
export function bar(colour: string): HTMLSpanElement {
  const b = el('span', 'bar');
  b.style.setProperty('--line', colour);
  const edge = edgeColour(colour);
  if (edge) b.style.setProperty('--edge-line', edge);
  b.setAttribute('aria-hidden', 'true');
  return b;
}

/** True when a popover (Lines, Search) is open: Escape is its to handle. */
function popoverOpen(): boolean {
  try {
    return document.querySelector(':popover-open') !== null;
  } catch {
    return false; // a browser without popovers
  }
}

/** Escape closes a non-modal dialog, unless a modal (About) or a popover is on top. */
export function closeOnEscape(dialog: HTMLDialogElement, close: () => void): void {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !dialog.open) return;
    if (document.querySelector('dialog:modal') || popoverOpen()) return;
    close();
  });
}

/**
 * Where the open sheet covers a place (along the bottom), slides the map to show
 * it above. With `zoom`, flies there whatever the sheet covers.
 */
export function reveal(
  map: MapLibreMap,
  sheet: HTMLElement,
  center: [number, number],
  zoom?: number,
): void {
  const box = sheet.getBoundingClientRect();
  const mapBox = map.getContainer().getBoundingClientRect();
  const top = box.top - mapBox.top;
  const side = box.left > mapBox.left + 8; // a panel at the side: nothing covered
  const offset: [number, number] = side ? [0, 0] : [0, -(mapBox.height - top) / 2];
  if (zoom !== undefined) {
    map.flyTo({ center, zoom, offset, maxDuration: 1_500 });
    return;
  }
  if (side || map.project(center).y < top - 24) return;
  map.easeTo({ center, offset, duration: 400 });
}
