// home-rows.js: which rows Home shows and in what order, from the stored choice
// (or its absence), with rows whose addon or catalog has gone away skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const { installLocalStorage } = require('../lib/unit-env.js');

const store = installLocalStorage();
const load = () => import('../../ui/js/home-rows.js');
const loadAddons = () => import('../../ui/js/addons.js');
const cat = (id, type = 'movie') => ({ id, type, name: id.toUpperCase() });
const addon = (id, catalogs) => ({ transportUrl: `https://${id}.example/manifest.json`, manifest: { id, name: id.toUpperCase(), catalogs } });
const install = (...addons) => store.setItem('stv.addons', JSON.stringify(addons));
const settings = (value) => store.setItem('stv.settings', JSON.stringify(value));
const titles = (rows) => rows.map((row) => row.title);

test('every built-in row and addon catalog is offered, built-in first', async () => {
  const { availableHomeRows } = await load();
  install(addon('a', [cat('one'), cat('two', 'series')]), addon('b', [cat('three')]));
  const rows = availableHomeRows();
  assert.deepEqual(titles(rows), ['Continue Watching', 'ONE', 'TWO', 'THREE']);
  assert.deepEqual(rows.map((row) => row.kind), ['builtin', 'catalog', 'catalog', 'catalog']);
  assert.deepEqual(rows.map((row) => row.sub), [
    'Built-in · appears when you have progress', 'movie · A', 'series · A', 'movie · B',
  ]);
});

test('with no choice Home keeps its old shape: Continue Watching then eight catalogs', async () => {
  const { homeRows, CONTINUE_WATCHING } = await load();
  const many = Array.from({ length: 10 }, (_, i) => cat('c' + i));
  install(addon('a', many), addon('b', [cat('x')]));
  store.removeItem('stv.settings');
  const rows = homeRows();
  assert.deepEqual(titles(rows), ['Continue Watching', 'C0', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7']);
  assert.equal(rows[0].key, CONTINUE_WATCHING);
  // an empty list is still "no choice"
  settings({ homeRows: [] });
  assert.deepEqual(titles((await load()).homeRows()), titles(rows));
  // and so is a stored value that is not a list at all
  settings({ homeRows: 'everything' });
  assert.deepEqual(titles((await load()).homeRows()), titles(rows));
});

test('a stored choice decides the rows and their order', async () => {
  const { homeRows, CONTINUE_WATCHING } = await load();
  const { catalogKey } = await loadAddons();
  const a = addon('a', [cat('one'), cat('two')]);
  const b = addon('b', [cat('three')]);
  install(a, b);
  const keys = [catalogKey(b, cat('three')), CONTINUE_WATCHING, catalogKey(a, cat('two'))];
  settings({ homeRows: keys });
  const rows = homeRows();
  assert.deepEqual(titles(rows), ['THREE', 'Continue Watching', 'TWO']);
  assert.deepEqual(rows.map((row) => row.key), keys);
});

test('rows whose addon or catalog is gone, or whose key is unreadable, are skipped', async () => {
  const { homeRows } = await load();
  const { catalogKey } = await loadAddons();
  const a = addon('a', [cat('one'), cat('two')]);
  install(a);
  settings({ homeRows: [
    catalogKey(a, cat('one')),
    catalogKey(a, cat('gone')), // the manifest no longer lists it
    catalogKey(addon('removed', []), cat('one')), // the addon is uninstalled
    'builtin:not-a-row',
    'nonsense',
    catalogKey(a, cat('two')),
  ] });
  assert.deepEqual(titles(homeRows()), ['ONE', 'TWO']);
  // nothing resolves: no rows at all, rather than the default ones
  settings({ homeRows: ['nonsense'] });
  assert.deepEqual(homeRows(), []);
});

test('the same catalog id on two addons stays two rows', async () => {
  const { homeRows } = await load();
  const { catalogKey } = await loadAddons();
  const a = addon('a', [cat('top')]);
  const b = addon('b', [cat('top')]);
  install(a, b);
  settings({ homeRows: [catalogKey(b, cat('top')), catalogKey(a, cat('top')), catalogKey(b, cat('top'))] });
  assert.deepEqual(homeRows().map((row) => row.addon.manifest.id), ['b', 'a']);
});

test('genre rows follow the catalog they query', async () => {
  const { availableHomeRows, homeRows, defaultHomeRowKeys } = await load();
  const { catalogKey } = await loadAddons();
  const movies = { id: 'movies', type: 'movie', name: 'Movies', extra: [{ name: 'genre', options: ['Drama', 'Action', 'Western'] }] };
  const a = addon('a', [movies, cat('other')]);
  install(a);
  store.removeItem('stv.settings');
  const rows = availableHomeRows();
  assert.deepEqual(titles(rows), ['Continue Watching', 'Movies', 'OTHER', 'Drama', 'Action']);
  const drama = rows.find((row) => row.kind === 'genre');
  assert.equal(drama.sourceKey, catalogKey(a, movies));
  assert.equal(drama.sub, 'movie · A · from Movies');
  assert.deepEqual(defaultHomeRowKeys(), [
    'builtin:continue-watching', catalogKey(a, movies), catalogKey(a, cat('other')), drama.key,
    rows.find((row) => row.title === 'Action').key,
  ]);
  // with no choice the genre rows show, as they always did
  assert.deepEqual(titles(homeRows()), ['Continue Watching', 'Movies', 'OTHER', 'Drama', 'Action']);
  // an explicit choice without genres (an older stored list) does not add them
  settings({ homeRows: [catalogKey(a, movies)] });
  assert.deepEqual(titles(homeRows()), ['Movies']);
  // a chosen genre row keeps its place in the order
  settings({ homeRows: [drama.key, catalogKey(a, movies)] });
  assert.deepEqual(titles(homeRows()), ['Drama', 'Movies']);
  // and an uninstalled addon takes its genre rows with it
  install();
  assert.deepEqual(homeRows(), []);
});

test('the choice is a shared setting and leaves the others alone', async () => {
  const { setHomeRowKeys, chosenHomeRowKeys } = await load();
  install(addon('a', [cat('one')]));
  settings({ subtitleSize: 150, trailerPreviews: 'off' });
  setHomeRowKeys(['builtin:continue-watching']);
  const saved = JSON.parse(store.getItem('stv.settings'));
  assert.deepEqual(saved.homeRows, ['builtin:continue-watching']);
  assert.equal(saved.subtitleSize, 150);
  assert.equal(saved.trailerPreviews, 'off');
  assert.deepEqual(chosenHomeRowKeys(), ['builtin:continue-watching']);
  // and it is not per profile
  assert.equal(store.getItem('stv.p.p1.homeRows'), null);
});

// ---- further cases ----------------------------------------------------------

const genreCat = (id, options, extra = {}) => ({
  id, type: 'movie', name: id.toUpperCase(), extra: [{ name: 'genre', options }], ...extra,
});
const keysOf = (rows) => rows.map((row) => row.key);
const reset = () => { store.clear(); };

test('default cap: catalogs that need a genre and offer none are not rows and use no slot', async () => {
  reset();
  const { availableHomeRows, defaultHomeRowKeys, homeRows } = await load();
  const dead = [
    { id: 'd1', type: 'movie', name: 'D1', extra: [{ name: 'genre', isRequired: true }] },
    { id: 'd2', type: 'movie', name: 'D2', extraRequired: ['genre'], extraSupported: ['genre'] },
    { id: 'd3', type: 'series', name: 'D3', extra: [{ name: 'genre', isRequired: true, options: [] }] },
  ];
  const live = Array.from({ length: 10 }, (_, i) => cat('r' + i));
  install(addon('a', [...dead, ...live]));
  const available = availableHomeRows();
  assert.deepEqual(available.filter((row) => row.kind === 'catalog').map((row) => row.catalog.id),
    live.map((c) => c.id));
  assert.ok(!titles(available).some((t) => ['D1', 'D2', 'D3'].includes(t)));
  assert.equal(defaultHomeRowKeys().length, 1 + 8);
  assert.deepEqual(titles(homeRows()), ['Continue Watching', 'R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7']);
});

test('a catalog that requires a genre and offers options is a row opening on its first option', async () => {
  reset();
  const { availableHomeRows } = await load();
  install(addon('a', [
    { id: 'year', type: 'movie', name: 'Year', extra: [{ name: 'genre', isRequired: true, options: ['2024', '2023'] }] },
    { id: 'old', type: 'series', name: 'Old', extraRequired: ['genre'], extraSupported: ['genre'], genres: ['1999', '1998'] },
  ]));
  const rows = availableHomeRows().filter((row) => row.kind === 'catalog');
  assert.equal(rows[0].genre, '2024');
  assert.equal(rows[0].homeSub, 'movie · 2024 · A');
  assert.equal(rows[0].sub, 'movie · A');
  assert.equal(rows[1].genre, '1999');
  assert.equal(rows[1].homeSub, 'series · 1999 · A');
  assert.equal(rows[1].sub, 'series · A');
});

test('a catalog that requires a non-genre extra is not a row', async () => {
  reset();
  const { availableHomeRows } = await load();
  install(addon('a', [
    { id: 's', type: 'movie', name: 'S', extra: [{ name: 'search', isRequired: true }] },
    { id: 'sg', type: 'movie', name: 'SG', extra: [{ name: 'genre', isRequired: true, options: ['X'] }, { name: 'search', isRequired: true }] },
    cat('ok'),
  ]));
  assert.deepEqual(titles(availableHomeRows()), ['Continue Watching', 'OK']);
});

test('missing settings, an empty list and non-array values all give the same default', async () => {
  reset();
  const { homeRows, defaultHomeRowKeys } = await load();
  install(addon('a', Array.from({ length: 10 }, (_, i) => cat('c' + i))));
  const expected = defaultHomeRowKeys();
  assert.equal(expected.length, 9);
  assert.deepEqual(keysOf(homeRows()), expected);
  for (const value of [[], 'x', '', 5, 0, {}, { a: 1 }, null, true, false]) {
    settings({ homeRows: value });
    assert.deepEqual(keysOf(homeRows()), expected, JSON.stringify(value));
  }
  store.setItem('stv.settings', '{not json');
  assert.deepEqual(keysOf(homeRows()), expected);
});

test('an explicit list is not capped at eight', async () => {
  reset();
  const { homeRows } = await load();
  const { catalogKey } = await loadAddons();
  const catalogs = Array.from({ length: 12 }, (_, i) => cat('c' + i));
  const a = addon('a', catalogs);
  install(a);
  const keys = catalogs.map((c) => catalogKey(a, c)).reverse();
  settings({ homeRows: keys });
  assert.deepEqual(keysOf(homeRows()), keys);
  assert.equal(homeRows().length, 12);
});

test('malformed entries in an explicit list are skipped and duplicates keep the first place', async () => {
  reset();
  const { homeRows, CONTINUE_WATCHING } = await load();
  const { catalogKey } = await loadAddons();
  const a = addon('a', [cat('one'), cat('two')]);
  install(a);
  const one = catalogKey(a, cat('one'));
  const two = catalogKey(a, cat('two'));
  settings({ homeRows: [
    null, 7, {}, [], '', 'catalog:', 'catalog:a:b', 'catalog:%E0%A4%A:movie:x', 'genre:', 'genre:x:y', 'builtin:other',
    two, one, CONTINUE_WATCHING, one, two, CONTINUE_WATCHING,
  ] });
  let rows;
  assert.doesNotThrow(() => { rows = homeRows(); });
  assert.deepEqual(keysOf(rows), [two, one, CONTINUE_WATCHING]);
});

test('a genre key needs its source key; the source may come later and the genre keeps its place', async () => {
  reset();
  const { homeRows } = await load();
  const { catalogKey } = await loadAddons();
  const movies = genreCat('movies', ['Drama', 'Action']);
  const a = addon('a', [movies, cat('other')]);
  install(a);
  const src = catalogKey(a, movies);
  const drama = `genre:${encodeURIComponent(src)}:Drama`;
  const other = catalogKey(a, cat('other'));
  settings({ homeRows: [drama, other] });
  assert.deepEqual(keysOf(homeRows()), [other]);
  settings({ homeRows: [drama, other, src] });
  assert.deepEqual(keysOf(homeRows()), [drama, other, src]);
});

test('a genre key the source no longer offers is skipped', async () => {
  reset();
  const { homeRows } = await load();
  const { catalogKey } = await loadAddons();
  const before = addon('a', [genreCat('movies', ['Drama', 'Action'])]);
  install(before);
  const src = catalogKey(before, before.manifest.catalogs[0]);
  const drama = `genre:${encodeURIComponent(src)}:Drama`;
  const action = `genre:${encodeURIComponent(src)}:Action`;
  settings({ homeRows: [src, drama, action] });
  assert.deepEqual(keysOf(homeRows()), [src, drama, action]);
  install(addon('a', [genreCat('movies', ['Action'])]));
  assert.deepEqual(keysOf(homeRows()), [src, action]);
});

test('a genre key names its own source catalog when that catalog can be a source and is in the list', async () => {
  reset();
  const { homeRows } = await load();
  const { catalogKey } = await loadAddons();
  const first = genreCat('first', ['Drama']);
  const second = genreCat('second', ['Drama']);
  const a = addon('a', [first, second]);
  install(a);
  const k1 = catalogKey(a, first);
  const k2 = catalogKey(a, second);
  const fromSecond = `genre:${encodeURIComponent(k2)}:Drama`;
  const real = `genre:${encodeURIComponent(k1)}:Drama`;
  settings({ homeRows: [k1, k2, fromSecond, real] });
  const rows = homeRows();
  assert.deepEqual(keysOf(rows), [k1, k2, fromSecond, real]);
  // the second catalog's genre row queries the second catalog and says so
  assert.equal(rows[2].sourceKey, k2);
  assert.equal(rows[2].catalog.id, 'second');
  assert.equal(rows[2].sub, 'movie · A · from SECOND');
  assert.equal(rows[2].homeSub, 'movie · A');
  assert.equal(rows[3].sourceKey, k1);
  // without its catalog's key in the list it is skipped
  settings({ homeRows: [k1, fromSecond, real] });
  assert.deepEqual(keysOf(homeRows()), [k1, real]);

  // a catalog that cannot be a source never resolves, even with its key in the list
  const cannot = async (catalog, genre = 'Drama', installed = true) => {
    const b = addon('b', [catalog]);
    install(a, ...(installed ? [b] : []));
    const kb = catalogKey(b, catalog);
    const key = `genre:${encodeURIComponent(kb)}:${genre}`;
    settings({ homeRows: [k1, kb, key] });
    return keysOf(homeRows()).includes(key);
  };
  assert.equal(await cannot(genreCat('good', ['Drama'])), true);
  assert.equal(await cannot(genreCat('series', ['Drama'], { type: 'series' })), false);
  assert.equal(await cannot({ id: 'req', type: 'movie', name: 'REQ', extra: [{ name: 'genre', isRequired: true, options: ['Drama'] }] }), false);
  assert.equal(await cannot(genreCat('good', ['Comedy'])), false); // does not offer Drama
  assert.equal(await cannot(genreCat('good', ['Drama']), 'Drama', false), false); // not installed
});

test('a genre source beyond the default eight: default keeps the genre rows, a chosen list needs the source', async () => {
  reset();
  const { homeRows, availableHomeRows, defaultHomeRowKeys, chosenHomeRows } = await load();
  const { catalogKey } = await loadAddons();
  const movies = genreCat('movies', ['Drama', 'Comedy']);
  const a = addon('a', [...Array.from({ length: 9 }, (_, i) => cat('s' + i, 'series')), movies]);
  install(a);
  const src = catalogKey(a, movies);
  const genreKeys = availableHomeRows().filter((row) => row.kind === 'genre').map((row) => row.key);
  assert.equal(genreKeys.length, 2);
  const rows = homeRows();
  assert.ok(!keysOf(rows).includes(src));
  assert.deepEqual(titles(rows), ['Continue Watching', 'S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'Drama', 'Comedy']);
  assert.deepEqual(keysOf(chosenHomeRows(defaultHomeRowKeys())), keysOf(rows).filter((k) => !genreKeys.includes(k)));
  assert.deepEqual(titles(chosenHomeRows([...defaultHomeRowKeys(), src])).slice(-3), ['Drama', 'Comedy', 'MOVIES']);
  assert.ok(keysOf(chosenHomeRows([...defaultHomeRowKeys(), src])).includes(src));
});

test('genre rows: labels, fixed order, and which catalog is the source', async () => {
  reset();
  const { availableHomeRows } = await load();
  const series = { id: 'ser', type: 'series', name: 'Ser', extra: [{ name: 'genre', options: ['Drama'] }] };
  const needs = genreCat('needs', ['Drama'], { extra: [{ name: 'genre', isRequired: true, options: ['Drama'] }] });
  const movies = genreCat('movies', ['Sci-Fi', 'Western', 'Thriller', 'Drama', 'Comedy']);
  install(addon('a', [series, needs, movies]));
  const genres = availableHomeRows().filter((row) => row.kind === 'genre');
  assert.deepEqual(genres.map((row) => row.genre), ['Drama', 'Comedy', 'Thriller', 'Sci-Fi']);
  for (const row of genres) {
    assert.equal(row.homeSub, 'movie · A');
    assert.equal(row.sub, 'movie · A · from MOVIES');
    assert.equal(row.catalog.id, 'movies');
  }
});

test('an uninstalled addon is skipped and a reinstall restores its place with the new addon object', async () => {
  reset();
  const { homeRows } = await load();
  const { catalogKey } = await loadAddons();
  const a = addon('a', [cat('one')]);
  const b = addon('b', [cat('two')]);
  const c = addon('c', [cat('three')]);
  install(a, b, c);
  const keys = [catalogKey(c, cat('three')), catalogKey(b, cat('two')), catalogKey(a, cat('one'))];
  settings({ homeRows: keys });
  assert.deepEqual(titles(homeRows()), ['THREE', 'TWO', 'ONE']);
  install(a, c);
  assert.deepEqual(titles(homeRows()), ['THREE', 'ONE']);
  const b2 = { transportUrl: 'https://moved.example/b/manifest.json', manifest: b.manifest };
  install(a, c, b2);
  const rows = homeRows();
  assert.deepEqual(keysOf(rows), keys);
  assert.equal(rows[1].addon.transportUrl, 'https://moved.example/b/manifest.json');
});

test('a catalog that leaves its manifest is skipped and comes back when it returns', async () => {
  reset();
  const { homeRows } = await load();
  const { catalogKey } = await loadAddons();
  const full = addon('a', [cat('one'), cat('two'), cat('three')]);
  install(full);
  const keys = ['one', 'two', 'three'].map((id) => catalogKey(full, cat(id)));
  settings({ homeRows: keys });
  install(addon('a', [cat('one'), cat('three')]));
  assert.deepEqual(titles(homeRows()), ['ONE', 'THREE']);
  install(full);
  assert.deepEqual(keysOf(homeRows()), keys);
});

test('identical catalog ids across addons and across types are distinct; a doubled listing is one row', async () => {
  reset();
  const { availableHomeRows, homeRows } = await load();
  const { catalogKey } = await loadAddons();
  const a = addon('a', [cat('top'), cat('top', 'series'), cat('top')]);
  const b = addon('b', [cat('top')]);
  install(a, b);
  const rows = availableHomeRows().filter((row) => row.kind === 'catalog');
  assert.equal(rows.length, 3);
  assert.equal(new Set(keysOf(rows)).size, 3);
  assert.deepEqual(rows.map((row) => row.sub), ['movie · A', 'series · A', 'movie · B']);
  const keys = [catalogKey(b, cat('top')), catalogKey(a, cat('top', 'series')), catalogKey(a, cat('top'))];
  settings({ homeRows: keys });
  assert.deepEqual(keysOf(homeRows()), keys);
});

test('ids with colons, slashes, spaces, percent signs and unicode round-trip through the key', async () => {
  reset();
  const { homeRows } = await load();
  const { catalogKey, parseCatalogKey } = await loadAddons();
  const odd = { id: 'x:y/z %41 ü 日本', type: 'movie', name: 'Odd' };
  const a = { transportUrl: 'https://odd.example/manifest.json', manifest: { id: 'org:a/b c%d é', name: 'Odd', catalogs: [odd, cat('plain')] } };
  install(a);
  const key = catalogKey(a, odd);
  assert.deepEqual(parseCatalogKey(key), { addonId: 'org:a/b c%d é', type: 'movie', id: 'x:y/z %41 ü 日本' });
  settings({ homeRows: [key] });
  const rows = homeRows();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].catalog, odd);
  assert.equal(rows[0].key, key);
});

test('an addon without a name or catalogs, and a catalog without a name, do not break the rows', async () => {
  reset();
  const { availableHomeRows, homeRows } = await load();
  install(
    { transportUrl: 'https://n.example/manifest.json', manifest: { id: 'noname', catalogs: [{ id: 'bare', type: 'movie' }] } },
    { transportUrl: 'https://c.example/manifest.json', manifest: { id: 'nocatalogs', name: 'NC' } },
  );
  let rows;
  assert.doesNotThrow(() => { rows = availableHomeRows(); });
  assert.deepEqual(titles(rows), ['Continue Watching', 'bare']);
  assert.equal(rows[1].sub, 'movie');
  assert.equal(rows[1].homeSub, 'movie');
  for (const row of rows.filter((r) => r.kind === 'catalog')) assert.ok(!`${row.title}${row.sub}${row.homeSub}`.includes('undefined'));
  assert.deepEqual(titles(homeRows()), ['Continue Watching', 'bare']);
});

test('an explicit list in which nothing resolves is empty, and the stored list is kept', async () => {
  reset();
  const { homeRows, chosenHomeRowKeys } = await load();
  install(addon('a', [cat('one')]));
  const stored = ['catalog:gone:movie:x', 'junk', 'genre:a:b'];
  settings({ homeRows: stored });
  assert.deepEqual(homeRows(), []);
  assert.deepEqual(chosenHomeRowKeys(), stored);
});

test('the choice is the same under every profile and a write under one is seen from the other', async () => {
  reset();
  const { homeRows, chosenHomeRowKeys, setHomeRowKeys } = await load();
  const { Profiles } = await import('../../ui/js/storage.js');
  const { catalogKey } = await loadAddons();
  const a = addon('a', [cat('one'), cat('two')]);
  install(a);
  const one = catalogKey(a, cat('one'));
  const two = catalogKey(a, cat('two'));
  const first = Profiles.active().id;
  try {
    setHomeRowKeys([two, one]);
    const second = Profiles.add('Second');
    Profiles.setActive(second.id);
    assert.equal(Profiles.active().id, second.id);
    assert.deepEqual(chosenHomeRowKeys(), [two, one]);
    assert.deepEqual(keysOf(homeRows()), [two, one]);
    setHomeRowKeys([one]);
    Profiles.setActive(first);
    assert.equal(Profiles.active().id, first);
    assert.deepEqual(chosenHomeRowKeys(), [one]);
    assert.deepEqual(keysOf(homeRows()), [one]);
    assert.ok(![...Array(store.length).keys()].some((i) => /^stv\.p\..*homeRows/.test(store.key(i))));
  } finally {
    Profiles.setActive(first);
  }
});

test('a saved choice reads back in order from storage and from a re-imported module', async () => {
  reset();
  const { setHomeRowKeys } = await load();
  install(addon('a', [cat('one'), cat('two')]));
  settings({ subtitleSize: 150, trailerPreviews: 'off' });
  const keys = ['catalog:a:movie:two', 'builtin:continue-watching', 'catalog:a:movie:one'];
  setHomeRowKeys(keys);
  const saved = JSON.parse(store.getItem('stv.settings'));
  assert.deepEqual(saved.homeRows, keys);
  assert.equal(saved.subtitleSize, 150);
  assert.equal(saved.trailerPreviews, 'off');
  const again = await import('../../ui/js/home-rows.js?reimport');
  assert.deepEqual(again.chosenHomeRowKeys(), keys);
});

// ---- round two: genre sources, saving, ignored entries, new addons ---------------

test('chosen genre rows keep their source when the addon order changes', async () => {
  reset();
  const { homeRows, availableHomeRows, defaultHomeRowKeys } = await load();
  const { catalogKey } = await loadAddons();
  const am = genreCat('am', ['Drama', 'Comedy']);
  const bm = genreCat('bm', ['Drama', 'Action']);
  const a = addon('a', [am]);
  const b = addon('b', [bm]);
  install(a, b);
  const ka = catalogKey(a, am);
  const kb = catalogKey(b, bm);
  const dramaA = `genre:${encodeURIComponent(ka)}:Drama`;
  const keys = [ka, dramaA, kb];
  settings({ homeRows: keys });
  const before = homeRows();
  assert.deepEqual(keysOf(before), keys);
  // only A's catalog is the genre source, so only its genre rows are offered
  assert.deepEqual(availableHomeRows().filter((row) => row.kind === 'genre').map((row) => row.sourceKey), [ka, ka]);

  // reinstalling A moves it to the end of the list: B's catalog is now the first source
  install(b, a);
  const after = homeRows();
  assert.deepEqual(keysOf(after), keys);
  assert.equal(after[1].sourceKey, ka);
  assert.equal(after[1].sub, 'movie · A · from AM');
  assert.equal(after[1].homeSub, 'movie · A');
  assert.equal(after[1].addon.manifest.id, 'a');
  const genres = availableHomeRows().filter((row) => row.kind === 'genre');
  // B's genre rows are offered now (Off), next to A's chosen source rows
  assert.deepEqual(genres.map((row) => [row.sourceKey, row.genre]), [
    [kb, 'Drama'], [kb, 'Action'], [ka, 'Drama'], [ka, 'Comedy'],
  ]);
  assert.ok(genres.some((row) => row.key === `genre:${encodeURIComponent(kb)}:Action`));

  // with no choice only the first source's genre rows exist
  store.removeItem('stv.settings');
  const legacy = availableHomeRows().filter((row) => row.kind === 'genre');
  assert.ok(legacy.length > 0);
  assert.ok(legacy.every((row) => row.sourceKey === kb));
  assert.ok(!defaultHomeRowKeys().some((key) => key.startsWith(`genre:${encodeURIComponent(ka)}:`)));
});

test('saving keeps the rows of an addon that is away, each after the nearest earlier key still present', async () => {
  reset();
  const { homeRows, saveHomeRowKeys, chosenHomeRowKeys } = await load();
  const { catalogKey } = await loadAddons();
  const a1 = cat('a1');
  const a2 = cat('a2');
  const b1 = genreCat('b1', ['Drama']);
  const b2 = cat('b2');
  const a = addon('a', [a1, a2]);
  const b = addon('b', [b1, b2]);
  const [ka1, ka2, kb1, kb2] = [catalogKey(a, a1), catalogKey(a, a2), catalogKey(b, b1), catalogKey(b, b2)];
  const gb = `genre:${encodeURIComponent(kb1)}:Drama`;
  install(a, b);
  settings({ homeRows: [ka1, kb1, ka2, gb, kb2] });
  assert.deepEqual(keysOf(homeRows()), [ka1, kb1, ka2, gb, kb2]);
  install(a); // B is uninstalled
  assert.deepEqual(keysOf(homeRows()), [ka1, ka2]);
  // the screen passes only what resolves, here reordered
  saveHomeRowKeys([ka2, ka1]);
  // Walking the stored list over [ka2, ka1]: ka1 is present (position 1); kb1 is away so it goes
  // right after it, [ka2, ka1, kb1]; ka2 is present (position 0); gb is away so it goes after
  // ka2, [ka2, gb, ka1, kb1]; kb2 is away so it goes after gb.
  const expected = [ka2, gb, kb2, ka1, kb1];
  assert.deepEqual(chosenHomeRowKeys(), expected);
  install(a, b);
  assert.deepEqual(keysOf(homeRows()), expected);
});

test('saving keeps a catalog that left its manifest, and drops everything else that is not on the screen', async () => {
  reset();
  const { homeRows, saveHomeRowKeys, chosenHomeRowKeys } = await load();
  const { catalogKey } = await loadAddons();
  const full = addon('a', [cat('one'), cat('two'), cat('three')]);
  const [k1, k2, k3] = ['one', 'two', 'three'].map((id) => catalogKey(full, cat(id)));
  install(full);
  settings({ homeRows: [k1, k2, k3] });
  install(addon('a', [cat('one'), cat('three')]));
  saveHomeRowKeys([k3, k1]);
  // k2 was after k1 in the stored list, so it stays after it
  assert.deepEqual(chosenHomeRowKeys(), [k3, k1, k2]);
  install(full);
  assert.deepEqual(keysOf(homeRows()), [k3, k1, k2]);

  // junk, duplicates, rows turned off and genre rows of an installed source that are not passed are dropped
  const movies = genreCat('movies', ['Drama']);
  const src = addon('s', [movies, cat('x'), cat('y')]);
  install(src);
  const [ks, kx, ky] = [movies, cat('x'), cat('y')].map((c) => catalogKey(src, c));
  const drama = `genre:${encodeURIComponent(ks)}:Drama`;
  const gone = catalogKey(addon('gone', []), cat('q')); // an addon that is away: kept, once
  settings({ homeRows: [ks, 'junk', 5, null, ks, kx, drama, 'catalog:bad', gone, gone, 'genre:nope'] });
  saveHomeRowKeys([ky, ks]);
  assert.deepEqual(chosenHomeRowKeys(), [ky, ks, gone]);
});

test('with no stored choice saving stores exactly the keys, and setHomeRowKeys never keeps anything', async () => {
  reset();
  const { saveHomeRowKeys, setHomeRowKeys, chosenHomeRowKeys } = await load();
  const { catalogKey } = await loadAddons();
  const a = addon('a', [cat('one'), cat('two')]);
  install(a);
  const k1 = catalogKey(a, cat('one'));
  const k2 = catalogKey(a, cat('two'));
  saveHomeRowKeys([k2, k1]);
  assert.deepEqual(chosenHomeRowKeys(), [k2, k1]);
  const away = catalogKey(addon('away', []), cat('z'));
  settings({ homeRows: [k1, away] });
  setHomeRowKeys([k2]);
  assert.deepEqual(chosenHomeRowKeys(), [k2]);
});

test('entries of a stored list that are not text are ignored', async () => {
  reset();
  const { homeRows, chosenHomeRowKeys, defaultHomeRowKeys } = await load();
  install(addon('a', [cat('one'), cat('two')]));
  settings({ homeRows: [null, 5, {}, []] });
  assert.equal(chosenHomeRowKeys(), null);
  assert.deepEqual(keysOf(homeRows()), defaultHomeRowKeys());
  settings({ homeRows: [null, 'nonsense'] });
  assert.deepEqual(chosenHomeRowKeys(), ['nonsense']);
  assert.deepEqual(homeRows(), []);
  settings({ homeRows: [null, 'x', 5, 'y', {}, 'z', []] });
  assert.deepEqual(chosenHomeRowKeys(), ['x', 'y', 'z']);
});

test('addonIsOffHome: a new addon is off Home only when a choice is stored and none of its catalogs is in it', async () => {
  reset();
  const { addonIsOffHome, chosenHomeRowKeys } = await load();
  const { catalogKey } = await loadAddons();
  const a = addon('a', [cat('one'), cat('two')]);
  const b = addon('b', [cat('three')]);
  const empty = addon('empty', []);
  const dead = addon('dead', [{ id: 'd', type: 'movie', name: 'D', extra: [{ name: 'genre', isRequired: true }] }]);
  install(a, b, empty, dead);
  assert.equal(addonIsOffHome(a), false); // no choice stored
  settings({ homeRows: [catalogKey(b, cat('three'))] });
  assert.deepEqual(chosenHomeRowKeys(), [catalogKey(b, cat('three'))]);
  assert.equal(addonIsOffHome(a), true);
  assert.equal(addonIsOffHome(b), false);
  assert.equal(addonIsOffHome(empty), false);
  assert.equal(addonIsOffHome(dead), false);
  settings({ homeRows: [catalogKey(b, cat('three')), catalogKey(a, cat('two'))] });
  assert.equal(addonIsOffHome(a), false); // one of its catalogs is chosen
});
