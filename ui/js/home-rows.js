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
  browsableCatalogs, catalogKey, catalogSupportsExtra, catalogRequiredExtra, genreOptions,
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

// The catalog the genre rows query: the first movie catalog that can filter by
// genre and needs nothing else.
function genreSource() {
  return browsableCatalogs().find(({ catalog }) => catalog.type === 'movie'
    && catalogSupportsExtra(catalog, 'genre') && !catalogRequiredExtra(catalog).length) || null;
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

// Every row Home could show right now: the built-in rows, then each catalog
// that can be fetched, in addon and manifest order, then the genre rows of the
// catalog above. `sub` describes a row in Settings, `homeSub` beside its title
// on Home. A manifest that lists the same catalog twice gets one row.
export function availableHomeRows() {
  const rows = [...BUILTIN_ROWS];
  const keys = new Set(rows.map((row) => row.key));
  for (const entry of browsableCatalogs()) {
    const row = catalogRow(entry);
    if (!row || keys.has(row.key)) continue;
    keys.add(row.key);
    rows.push(row);
  }
  const source = genreSource();
  if (source) {
    const sourceKey = catalogKey(source.addon, source.catalog);
    const offered = genreOptions(source.catalog);
    const where = [source.catalog.type, source.addon.manifest.name].filter(Boolean).join(' · ');
    for (const genre of GENRE_ROWS.filter((name) => offered.includes(name))) {
      rows.push({
        key: `genre:${encodeURIComponent(sourceKey)}:${encodeURIComponent(genre)}`,
        kind: 'genre',
        sourceKey,
        addon: source.addon,
        catalog: source.catalog,
        genre,
        title: genre,
        sub: `${where} · from ${source.catalog.name || source.catalog.id}`,
        homeSub: where,
      });
    }
  }
  return rows;
}

// The stored choice, or null when there is none.
export function chosenHomeRowKeys() {
  const keys = Storage.getSettings().homeRows;
  return Array.isArray(keys) && keys.length ? keys : null;
}

// What Home showed before this setting existed: Continue Watching, the first
// eight catalogs, then the genre rows.
export function defaultHomeRowKeys() {
  const rows = availableHomeRows();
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
  const byKey = new Map(availableHomeRows().map((row) => [row.key, row]));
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

export function setHomeRowKeys(keys) {
  Storage.setSettings({ homeRows: keys });
}
