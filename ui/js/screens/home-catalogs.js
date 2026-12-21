// Settings → Home catalogs: choose which rows appear on Home, and in what
// order. The built-in Continue Watching row and the genre rows are listed
// alongside every catalog of the installed addons. OK turns the focused row on
// or off; the arrows move it. Rows turned off are not deleted: they wait at the
// bottom of the list. Reset to default forgets the choice. A genre row belongs to the catalog it queries, so turning
// that catalog off takes the genre rows with it.

import { el, toast, confirmModal } from '../ui.js';
import { Nav } from '../nav.js';
import { icon } from '../icons.js';
import {
  availableHomeRows, homeRows, chosenHomeRows, chosenHomeRowKeys, saveHomeRowKeys, setHomeRowKeys,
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

  // Back to no choice: Home as it is before anyone arranges it. Only offered
  // once there is a choice to undo.
  const resetBtn = el('button', { class: 'focusable btn', 'data-action': 'reset-home-rows' }, icon('restore'), 'Reset to default');
  const resetRow = el('div', { class: 'btn-row' }, resetBtn);
  const list = el('div', { class: 'settings-list home-catalog-list' });
  root.append(resetRow, list);

  let available = availableHomeRows();

  resetBtn.addEventListener('click', async () => {
    if (!await confirmModal('Reset Home to its default rows?', { okLabel: 'Reset' })) return;
    setHomeRowKeys([]);
    available = availableHomeRows(); // the genre rows on offer follow the choice
    draw();
    Nav.focusFirst(root);
    toast('Home is back to its default rows');
  });

  // Stores a choice as Home will show it and returns it, or null when it would
  // leave Home empty. The first change to a Home nobody
  // has arranged can leave genre rows without their catalog (the default shows
  // them even when that catalog is past the first eight): they go off, and the
  // screen says so.
  function save(keys) {
    const kept = chosenHomeRows(keys).map((row) => row.key);
    if (!kept.length) {
      toast('Home needs at least one row', 'error');
      return null;
    }
    if (kept.length < keys.length) {
      const orphan = available.find((row) => row.kind === 'genre' && keys.includes(row.key) && !kept.includes(row.key));
      const source = orphan && available.find((row) => row.key === orphan.sourceKey);
      if (source) toast(`Genre rows are off: turn on ${source.title} to show them`);
    }
    saveHomeRowKeys(kept);
    return kept;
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
    // Rows on Home in their chosen order, then every other row in addon order.
    // With no choice stored this starts from what Home shows today.
    const shown = homeRows();
    const shownKeys = new Set(shown.map((row) => row.key));
    const order = [...shown, ...available.filter((row) => !shownKeys.has(row.key))];
    introCount.textContent = `${shown.length} of ${available.length} rows on Home.`;
    resetRow.style.display = chosenHomeRowKeys() ? '' : 'none';
    list.replaceChildren();
    for (const row of order) {
      const on = shownKeys.has(row.key);
      const pill = el('span', { class: on ? 'toggle-pill on' : 'toggle-pill', text: on ? 'On' : 'Off' });
      const main = el('button', { class: 'focusable home-row-main', 'data-key': row.key, ...(row === order[0] ? { 'data-nav-default': '' } : {}) },
        el('div', { class: 'setting-text' },
          el('div', { class: 'li-title', text: row.title }),
          el('div', { class: 'li-sub', text: row.sub })),
        pill);
      main.addEventListener('click', () => {
        const keys = shown.map((r) => r.key);
        // A genre row cannot outlive the catalog it queries.
        const derived = new Set(on ? available
          .filter((r) => r.kind === 'genre' && r.sourceKey === row.key)
          .map((r) => r.key) : []);
        let after;
        if (on) {
          after = keys.filter((key) => key !== row.key && !derived.has(key));
        } else {
          if (row.kind === 'genre' && !keys.includes(row.sourceKey)) {
            const source = available.find((r) => r.key === row.sourceKey);
            toast(source ? `Turn on ${source.title} first` : 'The catalog this row comes from is gone', 'error');
            return;
          }
          after = [...keys, row.key];
        }
        const kept = save(after);
        if (!kept) return;
        // Focus goes to the next row that stays where it is: not to a genre
        // row that went off along with this one.
        const at = order.findIndex((r) => r.key === row.key);
        const stays = (r) => shownKeys.has(r.key) === kept.includes(r.key);
        const next = order.slice(at + 1).find(stays) || order.slice(0, at).reverse().find(stays) || row;
        pendingFocus = { key: next.key, part: 'main', index: at };
        draw();
      });

      // Right stays on this row: past its last button there is nothing, and
      // the nearest button of another row is not where Right should go.
      const item = el('div', { class: 'list-item home-row-item', 'data-key': row.key, 'data-nav-stop': 'right' }, main);
      if (on) {
        const index = shown.findIndex((r) => r.key === row.key);
        const move = (delta) => {
          const keys = shown.map((r) => r.key);
          const to = index + delta;
          if (index < 0 || to < 0 || to >= keys.length) return;
          [keys[index], keys[to]] = [keys[to], keys[index]];
          if (!save(keys)) return;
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
