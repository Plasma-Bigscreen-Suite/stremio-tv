// For You: recommendations for the active profile, from what it watched and
// how it rated it (see recommend.js). "Top picks" mixes the profile's
// favourite genres; each genre chip shows that genre alone, best fit first.

import { el, metaCard } from '../ui.js';
import { Storage, Profiles } from '../storage.js';
import { browsableCatalogs, getCatalog, catalogSupportsExtra, catalogRequiredExtra, genreOptions } from '../addons.js';
import { cachedMeta } from '../art.js';
import { tasteProfile, likedGenres, rank } from '../recommend.js';
import { Nav } from '../nav.js';

const TOP_GENRES = 3;    // genres mixed into Top picks
const MAX_CHIPS = 8;
const BACKFILL_MAX = 40; // titles saved without genres that are looked up

// Catalogs that can list a genre without anything else being chosen.
function genreCatalogs(genre) {
  return browsableCatalogs().filter(({ catalog }) =>
    catalogSupportsExtra(catalog, 'genre')
    && genreOptions(catalog).includes(genre)
    && catalogRequiredExtra(catalog).every((name) => name === 'genre'));
}

const genreCache = new Map(); // genre -> Promise<metas>, for the session

function titlesFor(genre) {
  if (!genreCache.has(genre)) {
    genreCache.set(genre, Promise.all(genreCatalogs(genre).map(({ addon, catalog }) =>
      getCatalog(addon, catalog.type, catalog.id, { genre })
        .then((metas) => metas.map((m) => ({ ...m, type: m.type || catalog.type })))
        .catch(() => []))).then((lists) => lists.flat()));
  }
  return genreCache.get(genre);
}

export async function render({ router }) {
  const root = el('div', { class: 'screen foryou-screen' });
  root.append(el('h1', { class: 'screen-title', text: 'For You' }));
  const note = (text) => el('div', { class: 'empty-note', text });
  if (Profiles.isGuest()) {
    root.append(note('Guest has no recommendations: nothing it watches is remembered.'));
    return root;
  }

  const library = Storage.getLibrary();
  const ratings = Storage.getRatings();
  // Progress saved before genres were kept with it: look those titles up.
  const looked = new Map();
  await Promise.all(Object.entries(library)
    .filter(([key, e]) => !(e.genres && e.genres.length) && !ratings[key])
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, BACKFILL_MAX)
    .map(async ([key, e]) => { looked.set(key, (await cachedMeta(e.type, e.id))?.genres || null); }));
  const taste = tasteProfile(library, ratings, (key) => looked.get(key));
  const genres = likedGenres(taste).filter((g) => genreCatalogs(g).length).slice(0, MAX_CHIPS);

  if (!genres.length) {
    root.append(note(taste.titles
      ? 'Nothing to go on yet: like a few titles you enjoyed (the thumbs on a title’s page).'
      : 'Watch something, or like a few titles (the thumbs on a title’s page), and recommendations show up here.'));
    return root;
  }

  const liked = Object.values(ratings).filter((r) => r.value > 0).length;
  root.append(el('div', { class: 'foryou-basis',
    text: `For ${Profiles.active().name}, from ${taste.titles} title${taste.titles === 1 ? '' : 's'} watched or rated${liked ? ` (${liked} liked)` : ''}.` }));

  const chips = el('div', { class: 'season-chips foryou-chips' });
  const grid = el('div', { class: 'meta-grid', 'data-nav-stop': 'down' });
  root.append(chips, grid);
  const seen = new Set([...Object.keys(library), ...Object.keys(ratings)]);
  let current = null;
  let seq = 0;

  async function show(genre) {
    if (current === genre) return;
    current = genre;
    const mine = ++seq;
    chips.querySelectorAll('.season-chip').forEach((c) => c.classList.toggle('active', c._genre === genre));
    grid.replaceChildren(note('Finding titles…'));
    const metas = genre
      ? rank(await titlesFor(genre), taste, { seen, genre })
      : rank((await Promise.all(genres.slice(0, TOP_GENRES).map(titlesFor))).flat(), taste, { seen });
    if (mine !== seq) return;
    grid.replaceChildren(...(metas.length
      ? metas.map((meta) => metaCard(meta, {
        onSelect: () => router.push('detail', { type: meta.type, id: meta.id, preview: meta }),
      }))
      : [note('Nothing new here: you have seen what these catalogs list.')]));
  }

  [null, ...genres].forEach((genre, i) => {
    const chip = el('button', { class: 'focusable season-chip', text: genre || 'Top picks' });
    chip._genre = genre;
    if (i === 0) chip.setAttribute('data-nav-default', '');
    chip.addEventListener('click', () => show(genre));
    chips.append(chip);
  });
  current = undefined;
  await show(null);
  // Arriving on the screen: start on the titles when there are some.
  if (grid.querySelector('.meta-card')) {
    chips.querySelector('[data-nav-default]').removeAttribute('data-nav-default');
    grid.querySelector('.meta-card').setAttribute('data-nav-default', '');
  }
  return root;
}
