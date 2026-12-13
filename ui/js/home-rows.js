// Which rows Home shows, and in what order: the built-in Continue Watching
// row and the catalogs of the installed addons. The choice is a list of row
// keys in settings, so it belongs to the box (like the addons themselves), not
// to a profile, and survives an addon's URL changing.
//
// No choice (a missing or empty list) keeps Home as it always was: Continue
// Watching, then the first eight browsable catalogs in addon and manifest order.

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

// Every row Home could show right now: the built-in rows, then each browsable
// catalog in addon and manifest order, then the genre rows of the catalog above.
export function availableHomeRows() {
  const rows = [
    ...BUILTIN_ROWS,
    ...browsableCatalogs().map(({ addon, catalog }) => ({
      key: catalogKey(addon, catalog),
      kind: 'catalog',
      addon,
      catalog,
      title: catalog.name || catalog.id,
      sub: `${catalog.type} · ${addon.manifest.name}`,
    })),
  ];
  const source = genreSource();
  if (source) {
    const sourceKey = catalogKey(source.addon, source.catalog);
    const offered = genreOptions(source.catalog);
    for (const genre of GENRE_ROWS.filter((name) => offered.includes(name))) {
      rows.push({
        key: `genre:${encodeURIComponent(sourceKey)}:${encodeURIComponent(genre)}`,
        kind: 'genre',
        sourceKey,
        addon: source.addon,
        catalog: source.catalog,
        genre,
        title: genre,
        sub: `${source.catalog.type} · ${source.addon.manifest.name} · from ${source.catalog.name || source.catalog.id}`,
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

// Home's rows, in order. Keys that no longer resolve (the addon was removed,
// the catalog left its manifest, a hand-edited typo) are skipped; the rest keep
// the chosen order. Settings → Home catalogs turns a genre row off with the
// catalog it queries.
export function homeRows() {
  const byKey = new Map(availableHomeRows().map((row) => [row.key, row]));
  const rows = [];
  for (const key of chosenHomeRowKeys() || defaultHomeRowKeys()) {
    const row = byKey.get(key);
    if (row && !rows.some((r) => r.key === row.key)) rows.push(row);
  }
  return rows;
}

export function setHomeRowKeys(keys) {
  Storage.setSettings({ homeRows: keys });
}
