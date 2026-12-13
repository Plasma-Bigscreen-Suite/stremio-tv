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
