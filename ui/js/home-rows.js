// Which rows Home shows, and in what order: the built-in Continue Watching
// row and the catalogs of the installed addons. The choice is a list of row
// keys in settings, so it belongs to the box (like the addons themselves), not
// to a profile, and survives an addon's URL changing.
//
// No choice (a missing or empty list) keeps Home as it always was: Continue
// Watching, then the first eight browsable catalogs in addon and manifest order,
// then the genre rows.

import { Storage } from './storage.js';
import {
  browsableCatalogs, catalogKey, parseCatalogKey, catalogSupportsExtra, catalogRequiredExtra, genreOptions,
} from './addons.js';

export const CONTINUE_WATCHING = 'builtin:continue-watching';
const DEFAULT_CATALOG_ROWS = 8; // the old Home cap; Discover still browses them all
export const GENRE_ROWS = ['Drama', 'Comedy', 'Action', 'Thriller', 'Sci-Fi']; // when the catalog offers them

const BUILTIN_ROWS = [{
  key: CONTINUE_WATCHING,
  kind: 'builtin',
  title: 'Continue Watching',
  sub: 'Built-in · appears when you have progress',
}];

// A catalog the genre rows can query: a movie catalog that can filter by genre
// and needs nothing else.
const canBeGenreSource = ({ catalog }) => catalog.type === 'movie'
  && catalogSupportsExtra(catalog, 'genre') && !catalogRequiredExtra(catalog).length;

const genreKey = (sourceKey, genre) => `genre:${encodeURIComponent(sourceKey)}:${encodeURIComponent(genre)}`;

// { sourceKey, genre } from a genre row's key, or null for anything else.
function parseGenreKey(key) {
  if (typeof key !== 'string' || !key.startsWith('genre:')) return null;
  const parts = key.slice('genre:'.length).split(':');
  if (parts.length !== 2) return null;
  try {
    const [sourceKey, genre] = parts.map((part) => decodeURIComponent(part));
    return parseCatalogKey(sourceKey) && genre ? { sourceKey, genre } : null;
  } catch {
    return null;
  }
}

// A catalog as a Home row. A catalog that needs a genre (Cinemeta's "New" by
// year) opens on its first option, the newest year; one that needs a genre and
// offers none can never be fetched, so it is not a row at all.
function catalogRow({ addon, catalog }) {
  const needsGenre = catalogRequiredExtra(catalog).includes('genre');
  const genre = needsGenre ? genreOptions(catalog)[0] : undefined;
  if (needsGenre && !genre) return null;
  return {
    key: catalogKey(addon, catalog),
    kind: 'catalog',
    addon,
    catalog,
    genre,
    title: catalog.name || catalog.id,
    sub: [catalog.type, addon.manifest.name].filter(Boolean).join(' · '),
    homeSub: [catalog.type, genre, addon.manifest.name].filter(Boolean).join(' · '),
  };
}

// Every row Home could show for a list of chosen keys: the built-in rows, then
// each catalog that can be fetched, in addon and manifest order, then the genre
// rows. `sub` describes a row in Settings, `homeSub` beside its title on Home.
// A manifest that lists the same catalog twice gets one row.
//
// Genre rows come from the first catalog that can be their source, as they
// always did. A chosen genre row keeps the catalog it was chosen from: when
// another addon's catalog becomes the first (addons change places when one is
// installed again), the rows from the old one stay available too.
function availableRows(chosenKeys) {
  const rows = [...BUILTIN_ROWS];
  const keys = new Set(rows.map((row) => row.key));
  const sources = [];
  for (const entry of browsableCatalogs()) {
    const row = catalogRow(entry);
    if (!row || keys.has(row.key)) continue;
    keys.add(row.key);
    rows.push(row);
    if (canBeGenreSource(entry)) sources.push(row);
  }
  const named = new Set(chosenKeys.map((key) => parseGenreKey(key)?.sourceKey));
  for (const source of sources.filter((row, i) => i === 0 || named.has(row.key))) {
    const offered = genreOptions(source.catalog);
    for (const genre of GENRE_ROWS.filter((name) => offered.includes(name))) {
      rows.push({
        key: genreKey(source.key, genre),
        kind: 'genre',
        sourceKey: source.key,
        addon: source.addon,
        catalog: source.catalog,
        genre,
        title: genre,
        sub: `${source.sub} · from ${source.title}`,
        homeSub: source.sub,
      });
    }
  }
  return rows;
}

// Every row Home could show right now, given the stored choice.
export function availableHomeRows() {
  return availableRows(chosenHomeRowKeys() || []);
}

// The stored choice, or null when there is none. Only text can be a key: a
// list of anything else is no choice.
export function chosenHomeRowKeys() {
  const stored = Storage.getSettings().homeRows;
  const keys = Array.isArray(stored) ? stored.filter((key) => typeof key === 'string') : [];
  return keys.length ? keys : null;
}

// What Home showed before this setting existed: Continue Watching, the first
// eight catalogs, then the genre rows.
export function defaultHomeRowKeys() {
  const rows = availableRows([]);
  return [
    CONTINUE_WATCHING,
    ...rows.filter((row) => row.kind === 'catalog').slice(0, DEFAULT_CATALOG_ROWS).map((row) => row.key),
    ...rows.filter((row) => row.kind === 'genre').map((row) => row.key),
  ];
}

// The rows a list of keys stands for, in its order. Keys that do not resolve
// (the addon was removed, the catalog left its manifest, a hand-edited typo)
// and repeats are skipped. In a chosen list a genre row also needs the catalog
// it queries: without that catalog it is skipped, wherever the two sit.
function resolveRows(keys, chosen) {
  const byKey = new Map(availableRows(keys).map((row) => [row.key, row]));
  const rows = new Map();
  for (const key of keys) {
    const row = byKey.get(key);
    if (row && !rows.has(row.key)) rows.set(row.key, row);
  }
  return [...rows.values()].filter((row) => !chosen || row.kind !== 'genre' || rows.has(row.sourceKey));
}

// Home's rows, in order. With no choice the genre rows show whether or not
// their catalog is among the first eight, as they always did.
export function homeRows() {
  const chosen = chosenHomeRowKeys();
  return chosen ? resolveRows(chosen, true) : resolveRows(defaultHomeRowKeys(), false);
}

// What Home would show if these keys were the stored choice.
export function chosenHomeRows(keys) {
  return resolveRows(keys, true);
}

// Stores a choice made in Settings → Home catalogs. Rows chosen earlier whose
// addon or catalog is not installed right now cannot be listed there, so they
// are kept where they were: when the addon comes back, so do its rows.
export function saveHomeRowKeys(keys) {
  const here = new Set(availableRows(keys).map((row) => row.key));
  const away = (key) => {
    const sourceKey = parseCatalogKey(key) ? key : parseGenreKey(key)?.sourceKey;
    return !!sourceKey && !here.has(sourceKey);
  };
  const out = [...keys];
  let at = -1; // where in `out` the stored list has got to
  for (const key of chosenHomeRowKeys() || []) {
    const i = out.indexOf(key);
    if (i >= 0) at = i;
    else if (away(key)) out.splice(++at, 0, key);
  }
  setHomeRowKeys(out);
}

// True when a choice is stored and none of this addon's catalogs is in it: a
// newly installed addon, whose rows stay off Home until they are turned on.
export function addonIsOffHome(addon) {
  const chosen = chosenHomeRowKeys();
  if (!chosen) return false;
  const rows = availableHomeRows().filter((row) => row.kind === 'catalog' && row.addon.manifest.id === addon.manifest.id);
  return rows.length > 0 && !rows.some((row) => chosen.includes(row.key));
}

export function setHomeRowKeys(keys) {
  Storage.setSettings({ homeRows: keys });
}
