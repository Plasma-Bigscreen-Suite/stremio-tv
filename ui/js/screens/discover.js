// Discover: pick a catalog + genre, browse a paginated grid. OK on a title
// asks what to do with it: Play (the default), its trailer when it has one,
// or its details. Down always goes to the next row.

import { el, metaCard, toast, pickerModal } from '../ui.js';
import { browsableCatalogs, getCatalog, genreOptions } from '../addons.js';
import { Nav } from '../nav.js';
import { icon } from '../icons.js';
import { cachedMeta, trailerIds } from '../art.js';
import { playTrailer } from '../trailer.js';
import { playFlow, resumeFlow } from '../streams.js';
import { Storage } from '../storage.js';

const META_WAIT_MS = 1500; // how long OK waits for a title's full details

const PAGE = 50;

export async function render({ router }) {
  const root = el('div', { class: 'screen' });
  root.append(el('h1', { class: 'screen-title', text: 'Discover' }));

  const catalogs = browsableCatalogs();
  if (!catalogs.length) {
    root.append(el('div', { class: 'empty-note', text: 'No browsable catalogs. Install a catalog addon (e.g. Cinemeta) in Add-ons.' }));
    return root;
  }

  const state = { index: 0, genre: '', skip: 0, loading: false, exhausted: false };

  const catalogLabelEl = el('span');
  const genreLabelEl = el('span');
  const catalogBtn = el('button', { class: 'focusable btn', 'data-nav-default': '' }, catalogLabelEl, icon('chevronDown'));
  const genreBtn = el('button', { class: 'focusable btn' }, genreLabelEl, icon('chevronDown'));
  const grid = el('div', { class: 'meta-grid', 'data-nav-stop': 'down' });
  root.append(el('div', { class: 'selector-bar' }, catalogBtn, genreBtn), grid);
  const cards = () => grid.querySelectorAll('.meta-card');

  // Whether a title has a trailer is in its full details: fetched when the
  // title is focused, so the answer is there by the time OK is pressed.
  grid.addEventListener('focusin', (e) => {
    const card = e.target.closest?.('.meta-card');
    if (card) cachedMeta(card._type, card._meta.id);
  });

  async function choose(card) {
    if (card._choosing) return; // a second OK while the details load
    card._choosing = true;
    const type = card._type;
    const openDetail = () => router.push('detail', { type, id: card._meta.id, preview: card._meta });
    const full = await Promise.race([
      cachedMeta(type, card._meta.id),
      new Promise((r) => setTimeout(() => r(null), META_WAIT_MS)),
    ]);
    card._choosing = false;
    if (!root.isConnected || document.activeElement !== card) return;
    const meta = { ...card._meta, ...full, type };
    const entry = Storage.getLibraryEntry(type, meta.id);
    const resuming = entry && entry.time > 10;
    const series = type === 'series';
    const options = [{
      value: 'play',
      label: resuming ? `Resume${entry.videoLabel ? ' ' + entry.videoLabel.split(' — ')[0] : ''}` : series ? 'Episodes' : 'Play',
      sub: resuming ? 'Continue where you left off' : series ? 'Choose an episode' : 'Find streams and start watching',
    }];
    if (trailerIds(meta).length) options.push({ value: 'trailer', label: 'Play trailer' });
    options.push({ value: 'details', label: 'Details', sub: 'Synopsis, seasons and more' });
    const chosen = await pickerModal(meta.name || 'Title', options, { selectedValue: 'play' });
    try {
      if (chosen === 'trailer') playTrailer(meta);
      else if (chosen === 'details' || (chosen === 'play' && series && !resuming)) openDetail();
      else if (chosen === 'play') await (resuming ? resumeFlow(meta, entry) : playFlow(meta, null));
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  function current() { return catalogs[state.index]; }

  function catalogLabel({ addon, catalog }) {
    return `${catalog.name || catalog.id} · ${catalog.type} (${addon.manifest.name})`;
  }

  function refreshButtons() {
    catalogLabelEl.textContent = catalogLabel(current());
    const genres = genreOptions(current().catalog);
    genreLabelEl.textContent = state.genre || 'All genres';
    genreBtn.style.display = genres.length ? '' : 'none';
  }

  async function loadMore() {
    if (state.loading || state.exhausted) return;
    state.loading = true;
    const { addon, catalog } = current();
    const extra = {};
    if (state.genre) extra.genre = state.genre;
    if (state.skip) extra.skip = state.skip;
    try {
      const metas = await getCatalog(addon, catalog.type, catalog.id, extra);
      if (!metas.length) state.exhausted = true;
      metas.forEach((meta) => {
        const card = metaCard(meta, {
          onSelect: () => choose(card),
        });
        card._type = meta.type || catalog.type;
        card.addEventListener('focus', () => {
          // infinite scroll: nearing the end loads the next page
          const all = [...cards()];
          if (all.indexOf(card) >= all.length - 10) loadMore();
        });
        grid.append(card);
      });
      state.skip += metas.length;
      if (metas.length < 20) state.exhausted = true;
    } catch (e) {
      toast('Catalog failed: ' + e.message, 'error');
      state.exhausted = true;
    } finally {
      state.loading = false;
      if (!cards().length) grid.append(el('div', { class: 'empty-note', text: 'Nothing here.' }));
    }
  }

  function reset() {
    grid.replaceChildren();
    state.skip = 0;
    state.exhausted = false;
    refreshButtons();
    loadMore();
  }

  catalogBtn.addEventListener('click', async () => {
    const chosen = await pickerModal('Choose a catalog',
      catalogs.map((c, i) => ({ label: catalogLabel(c), value: i })),
      { selectedValue: state.index });
    if (chosen !== null && chosen !== state.index) {
      state.index = chosen;
      state.genre = '';
      reset();
      Nav.focus(catalogBtn);
    }
  });

  genreBtn.addEventListener('click', async () => {
    const genres = genreOptions(current().catalog);
    const chosen = await pickerModal('Genre',
      [{ label: 'All genres', value: '' }, ...genres.map((g) => ({ label: g, value: g }))],
      { selectedValue: state.genre });
    if (chosen !== null && chosen !== state.genre) {
      state.genre = chosen;
      reset();
      Nav.focus(genreBtn);
    }
  });

  reset();
  return root;
}
