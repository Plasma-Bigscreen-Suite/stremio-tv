// Settings → Home catalogs: choose which rows appear on Home, and in what
// order. The built-in Continue Watching row and the genre rows are listed
// alongside every catalog of the installed addons. OK turns the focused row on
// or off; the arrows move it. Rows turned off are not deleted: they wait at the
// bottom of the list. A genre row belongs to the catalog it queries, so turning
// that catalog off takes the genre rows with it.

import { el, toast } from '../ui.js';
import { Nav } from '../nav.js';
import { icon } from '../icons.js';
import {
  availableHomeRows, homeRows, setHomeRowKeys,
} from '../home-rows.js';

export async function render() {
  const root = el('div', { class: 'screen' });
  const introCount = el('span');
  root.append(
    el('h1', { class: 'screen-title', text: 'Home catalogs' }),
    el('p', { class: 'screen-intro' },
      'Choose which rows appear on Home, and in what order. OK turns the focused row on or off; ' +
      'the arrows move it. Rows turned off wait at the bottom, ready to come back. ',
      introCount)
  );

  const list = el('div', { class: 'settings-list home-catalog-list' });
  root.append(list);

  const available = availableHomeRows();

  // Rows on Home in their chosen order, then every other row in addon order.
  // With no choice stored this starts from what Home shows today.
  function orderedRows() {
    const shown = homeRows();
    const shownKeys = new Set(shown.map((row) => row.key));
    return [...shown, ...available.filter((row) => !shownKeys.has(row.key))];
  }

  function save(keys) {
    if (!keys.length) {
      toast('Home needs at least one row', 'error');
      return false;
    }
    setHomeRowKeys(keys);
    return true;
  }

  // Moving or turning a row on sends it somewhere else in the list. Focus stays
  // on the button the user worked with (the same arrow, or the next row), never
  // follows the moved row to the far end.
  let pendingFocus = null; // { key, part: 'main' | 'up' | 'down', index }

  function focusPending() {
    if (!pendingFocus) return;
    const { key, part, index = 0 } = pendingFocus;
    pendingFocus = null;
    const mains = [...list.querySelectorAll('.home-row-main')];
    if (!mains.length) return;
    const main = mains.find((node) => node.dataset.key === key)
      || mains[Math.max(0, Math.min(index, mains.length - 1))];
    if (part === 'main') { Nav.focus(main); return; }
    const item = main.closest('.home-row-item');
    const other = part === 'up' ? 'down' : 'up';
    const button = item.querySelector(`button[title="Move ${part}"]`);
    const fallback = item.querySelector(`button[title="Move ${other}"]`);
    // At the top or bottom the pressed arrow is gone from the nav order: land
    // on the other one so the row can be moved back.
    Nav.focus([button, fallback].find((b) => b && b.classList.contains('focusable')) || main);
  }

  function draw() {
    const shown = homeRows();
    const shownKeys = new Set(shown.map((row) => row.key));
    introCount.textContent = `${shown.length} of ${available.length} rows on Home.`;
    list.replaceChildren();
    for (const row of orderedRows()) {
      const on = shownKeys.has(row.key);
      const pill = el('span', { class: on ? 'toggle-pill on' : 'toggle-pill', text: on ? 'On' : 'Off' });
      const main = el('button', { class: 'focusable home-row-main', 'data-key': row.key },
        el('div', { class: 'setting-text' },
          el('div', { class: 'li-title', text: row.title }),
          el('div', { class: 'li-sub', text: row.sub })),
        pill);
      main.addEventListener('click', () => {
        const keys = homeRows().map((r) => r.key);
        const order = orderedRows();
        const at = order.findIndex((r) => r.key === row.key);
        const next = at >= 0 ? (order[at + 1] || order[at - 1]) || row : row;
        let after;
        if (on) {
          // A genre row cannot outlive the catalog it queries.
          const derived = new Set(available
            .filter((r) => r.kind === 'genre' && r.sourceKey === row.key)
            .map((r) => r.key));
          after = keys.filter((key) => key !== row.key && !derived.has(key));
        } else {
          if (row.kind === 'genre' && !keys.includes(row.sourceKey)) {
            const source = available.find((r) => r.key === row.sourceKey);
            toast(source ? `Turn on ${source.title} first` : 'The catalog this row comes from is gone', 'error');
            return;
          }
          after = [...keys, row.key];
        }
        if (!save(after)) return;
        pendingFocus = { key: next.key, part: 'main', index: Math.max(0, at) };
        draw();
      });

      const item = el('div', { class: 'list-item home-row-item', 'data-key': row.key }, main);
      if (on) {
        const index = shown.findIndex((r) => r.key === row.key);
        const move = (delta) => {
          const keys = homeRows().map((r) => r.key);
          const to = index + delta;
          if (index < 0 || to < 0 || to >= keys.length) return;
          [keys[index], keys[to]] = [keys[to], keys[index]];
          setHomeRowKeys(keys);
          pendingFocus = { key: row.key, part: delta < 0 ? 'up' : 'down', index };
          draw();
        };
        const up = el('button', { class: 'focusable btn icon-btn', 'data-key': row.key, 'aria-label': `Move ${row.title} up`, title: 'Move up' }, icon('chevronUp'));
        const down = el('button', { class: 'focusable btn icon-btn', 'data-key': row.key, 'aria-label': `Move ${row.title} down`, title: 'Move down' }, icon('chevronDown'));
        up.addEventListener('click', () => move(-1));
        down.addEventListener('click', () => move(1));
        // The ends have nowhere to go: leave their arrow out of the nav order.
        if (index === 0) { up.disabled = true; up.classList.remove('focusable'); }
        if (index === shown.length - 1) { down.disabled = true; down.classList.remove('focusable'); }
        item.append(up, down);
      }
      list.append(item);
    }
    focusPending();
  }

  draw();
  return root;
}
