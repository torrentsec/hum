// Search (docs/SPEC.md §11): a popover with a station name box and the matches
// under it (a combobox: arrow keys, Enter, or a tap). A match flies the map there
// and opens the station's sheet. "/" opens it from the keyboard.

import type { NetworkFile } from '@hum/geo';
import { bar, byId, el } from './dom.ts';
import { find, places, type Place } from './find.ts';

/** Close enough to see the station's name and its dots. */
const ZOOM = 14.5;

export function startSearch(
  net: NetworkFile,
  onPick: (station: number, zoom: number) => void,
): void {
  const button = byId('search-button', HTMLButtonElement);
  const panel = byId('search-panel', HTMLDialogElement);
  const input = byId('search-input', HTMLInputElement);
  const list = byId('search-results', HTMLUListElement);
  const none = byId('search-none', HTMLParagraphElement);
  const all = places(net);
  let results: Place[] = [];
  let active = 0;

  const mark = (): void => {
    [...list.children].forEach((li, i) => {
      li.setAttribute('aria-selected', String(i === active));
      if (i === active) li.scrollIntoView({ block: 'nearest' });
    });
    if (results.length > 0) input.setAttribute('aria-activedescendant', `found-${String(active)}`);
    else input.removeAttribute('aria-activedescendant');
  };

  const update = (): void => {
    results = find(all, input.value);
    active = 0;
    list.replaceChildren(
      ...results.map((p, i) => {
        const li = el('li', '');
        li.id = `found-${String(i)}`;
        li.setAttribute('role', 'option');
        const ticks = el('span', 'ticks');
        ticks.append(...p.lines.map((l) => bar(net.lines[l]?.colour ?? '#888')));
        li.append(el('span', '', p.name), ticks);
        return li;
      }),
    );
    input.setAttribute('aria-expanded', String(results.length > 0));
    none.textContent =
      results.length === 0 && input.value.trim() !== '' ? 'No station by that name.' : '';
    mark();
  };

  const pick = (i: number): void => {
    const p = results[i];
    if (!p) return;
    panel.hidePopover();
    onPick(p.station, ZOOM);
  };

  input.addEventListener('input', update);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      pick(active);
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && results.length > 0) {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      mark();
    }
  });
  list.addEventListener('click', (e) => {
    const li = e.target instanceof Element ? e.target.closest('li') : null;
    if (li) pick([...list.children].indexOf(li));
  });
  panel.addEventListener('toggle', (e) => {
    if (e.newState !== 'open') return;
    input.focus();
    input.select();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof HTMLInputElement || document.querySelector('dialog:modal')) return;
    e.preventDefault();
    panel.showPopover();
  });
  button.hidden = false;
}
