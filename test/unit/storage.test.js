// Persistence and profiles (ui/js/storage.js) against an in-memory localStorage.
const test = require('node:test');
const assert = require('node:assert/strict');
const { installLocalStorage } = require('../lib/unit-env.js');

const store = installLocalStorage();
let instance = 0;
// The module remembers the active profile: each test gets its own copy.
const fresh = () => { store.clear(); return import(`../../ui/js/storage.js?${++instance}`); };

test('settings fall back to the defaults and merge patches', async () => {
  const { Storage, DEFAULT_SETTINGS } = await fresh();
  assert.deepEqual(Storage.getSettings(), DEFAULT_SETTINGS);
  assert.equal(DEFAULT_SETTINGS.skipEnabled, true);
  assert.equal(DEFAULT_SETTINGS.skipSource, 'introdb');
  assert.equal(DEFAULT_SETTINGS.hdrMode, 'auto');
  assert.equal(DEFAULT_SETTINGS.dolbyVision, 'auto');
  assert.equal(DEFAULT_SETTINGS.dolbyVisionDelay, 0);
  Storage.setSettings({ subtitleSize: 150 });
  Storage.setSettings({ haEnabled: true });
  assert.equal(Storage.getSettings().subtitleSize, 150);
  assert.equal(Storage.getSettings().haEnabled, true);
  assert.equal(Storage.getSettings().subtitleLang, 'eng');
});

test('unreadable stored values count as missing', async () => {
  const { Storage } = await fresh();
  store.setItem('stv.addons', '{not json');
  assert.deepEqual(Storage.getAddons(), []);
  Storage.setAddons([{ transportUrl: 'u', manifest: { id: 'a' } }]);
  assert.equal(Storage.getAddons()[0].manifest.id, 'a');
});

test('a session saved by an older version is handed over once and removed', async () => {
  const { Storage } = await fresh();
  store.setItem('stv.auth', JSON.stringify({ authKey: 'k', email: 'e' }));
  assert.deepEqual(Storage.takeLegacyAuth(), { authKey: 'k', email: 'e' });
  assert.equal(store.getItem('stv.auth'), null);
  assert.equal(Storage.takeLegacyAuth(), null);
});

test('search history is newest first, without duplicates, capped at 20', async () => {
  const { Storage } = await fresh();
  Storage.addSearchHistory(' a ');      // too short
  Storage.addSearchHistory(null);
  Storage.addSearchHistory('Dune');
  Storage.addSearchHistory('alien');
  Storage.addSearchHistory('  dune ');
  assert.deepEqual(Storage.getSearchHistory(), ['dune', 'alien']);
  for (let i = 0; i < 25; i++) Storage.addSearchHistory(`query ${i}`);
  assert.equal(Storage.getSearchHistory().length, 20);
  assert.equal(Storage.getSearchHistory()[0], 'query 24');
  Storage.clearSearchHistory();
  assert.deepEqual(Storage.getSearchHistory(), []);
});

test('watch progress is kept per title and feeds Continue Watching', async () => {
  const { Storage } = await fresh();
  const save = (id, time, duration, extra = {}) => Storage.saveProgress({ type: 'movie', id, time, duration, ...extra });
  save('started', 5, 100);                       // barely started
  save('halfway', 50, 100);
  save('finished', 99, 100);
  save('next-up', 99, 100, { nextVideoId: 'e2' }); // finished, but there is a next episode
  save('unknown-length', 50, 0);
  const entry = Storage.getLibraryEntry('movie', 'halfway');
  assert.equal(entry.time, 50);
  assert.ok(entry.updatedAt > 0);
  assert.equal(Storage.getLibraryEntry('movie', 'nope'), null);
  // newest first
  const lib = Storage.getLibrary();
  lib['movie:halfway'].updatedAt = 3;
  lib['movie:next-up'].updatedAt = 2;
  lib['movie:unknown-length'].updatedAt = 1;
  store.setItem('stv.library', JSON.stringify(lib));
  assert.deepEqual(Storage.continueWatching().map((e) => e.id), ['halfway', 'next-up', 'unknown-length']);
  Storage.removeLibraryEntry('movie', 'halfway');
  assert.equal(Storage.getLibraryEntry('movie', 'halfway'), null);
});

test('ratings keep the genres, and zero clears', async () => {
  const { Storage } = await fresh();
  Storage.setRating({ type: 'movie', id: 'a', name: 'A', poster: 'p', genres: ['Drama'] }, 1);
  Storage.setRating({ type: 'movie', id: 'b', name: 'B', genres: 'not a list' }, -1);
  assert.equal(Storage.getRating('movie', 'a'), 1);
  assert.equal(Storage.getRating('movie', 'b'), -1);
  assert.equal(Storage.getRating('movie', 'c'), 0);
  assert.deepEqual(Storage.getRatings()['movie:a'].genres, ['Drama']);
  assert.deepEqual(Storage.getRatings()['movie:b'].genres, []);
  Storage.setRating({ type: 'movie', id: 'a' }, 0);
  assert.equal(Storage.getRating('movie', 'a'), 0);
});

test('one unlocked profile starts by itself; several or a locked one ask', async () => {
  const { Profiles } = await fresh();
  assert.deepEqual(Profiles.list(), [{ id: 'main', name: 'Main' }]);
  assert.deepEqual(Profiles.startup(), { id: 'main', name: 'Main' });
  assert.deepEqual(Profiles.active(), { id: 'main', name: 'Main' });
  Profiles.update('main', { pin: 'hash' });
  assert.equal(Profiles.startup(), null);
  Profiles.update('main', { pin: '' }); // an empty PIN removes the lock
  assert.equal('pin' in Profiles.list()[0], false);
  assert.ok(Profiles.startup());
  Profiles.add('Kid');
  assert.equal(Profiles.startup(), null);
});

test('each profile has its own progress, ratings and searches; add-ons are shared', async () => {
  const { Profiles, Storage } = await fresh();
  Storage.saveProgress({ type: 'movie', id: 'm', time: 20, duration: 100 });
  Storage.setAddons([{ transportUrl: 'u', manifest: { id: 'a' } }]);
  const kid = Profiles.add('  A name that is far too long for a tile  ');
  assert.equal(kid.name, 'A name that is far too l');
  Profiles.setActive('nobody'); // unknown: ignored
  assert.equal(Profiles.active().id, 'main');
  Profiles.setActive(kid.id);
  assert.equal(Profiles.active().id, kid.id);
  assert.equal(store.getItem('stv.activeProfile'), kid.id);
  assert.deepEqual(Storage.getLibrary(), {});
  assert.equal(Storage.getAddons().length, 1);
  Storage.saveProgress({ type: 'movie', id: 'k', time: 30, duration: 100 });
  Storage.addSearchHistory('cartoons');
  assert.ok(store.getItem(`stv.p.${kid.id}.library`).includes('"k"'));
  assert.ok(!store.getItem('stv.library').includes('"k"'));

  // removing it takes its data along; Main stays
  assert.equal(Profiles.remove('main'), false);
  assert.equal(Profiles.remove(kid.id), true);
  assert.equal(store.getItem(`stv.p.${kid.id}.library`), null);
  assert.equal(store.getItem(`stv.p.${kid.id}.searchHistory`), null);
  assert.equal(store.getItem('stv.activeProfile'), null);
  assert.equal(Profiles.active().id, 'main');
  assert.equal(Storage.getLibraryEntry('movie', 'm').time, 20);
});

test('the stored active profile is used at start, unless it is gone', async () => {
  let mod = await fresh();
  store.setItem('stv.profiles', JSON.stringify([{ id: 'main', name: 'Main' }, { id: 'p1', name: 'Kid' }]));
  store.setItem('stv.activeProfile', 'p1');
  assert.equal(mod.Profiles.active().name, 'Kid');
  mod = await fresh();
  store.setItem('stv.profiles', JSON.stringify([{ id: 'main', name: 'Main' }]));
  store.setItem('stv.activeProfile', 'p1');
  assert.equal(mod.Profiles.active().id, 'main');
  mod = await fresh();
  store.setItem('stv.profiles', JSON.stringify([])); // an empty list is no list
  assert.equal(mod.Profiles.list()[0].id, 'main');
});

test('the guest profile keeps nothing', async () => {
  const { Profiles, Storage } = await fresh();
  Profiles.setActive(Profiles.GUEST);
  assert.equal(Profiles.isGuest(), true);
  assert.deepEqual(Profiles.active(), { id: 'guest', name: 'Guest', guest: true });
  assert.equal(store.getItem('stv.activeProfile'), null); // never stored as active
  Storage.saveProgress({ type: 'movie', id: 'g', time: 20, duration: 100 });
  Storage.addSearchHistory('guest query');
  Storage.setRating({ type: 'movie', id: 'g' }, 1);
  assert.deepEqual(Storage.getLibrary(), {});
  assert.deepEqual(Storage.getSearchHistory(), []);
  assert.equal(Storage.getRating('movie', 'g'), 0);
  assert.equal(store.length, 0);
});

test('the connection rate is the fastest download seen in the last month', async () => {
  const { Storage } = await fresh();
  assert.equal(Storage.connectionRate(), 0);
  Storage.noteConnectionRate(50e6);
  Storage.noteConnectionRate(20e6); // slower: not what the connection can do
  assert.equal(Storage.connectionRate(), 50e6);
  Storage.noteConnectionRate(80e6);
  assert.equal(Storage.connectionRate(), 80e6);
  // an old measurement says nothing about today's connection
  store.setItem('stv.connection', JSON.stringify({ bps: 80e6, at: Date.now() - 31 * 86400000 }));
  assert.equal(Storage.connectionRate(), 0);
  Storage.noteConnectionRate(10e6);
  assert.equal(Storage.connectionRate(), 10e6);
});

test('Cast & more settings default on, flat, and each key round-trips', async () => {
  const { Storage, DEFAULT_SETTINGS } = await fresh();
  const expected = {
    castEnabled: true, castAuto: 'both', castSeconds: 5, castSide: 'left',
    castMovies: true, castSeries: true, castTrivia: true, castMusic: true, castCrew: true, castTmdbKey: '',
  };
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(DEFAULT_SETTINGS[key], value, key);
  const changed = {
    castEnabled: false, castAuto: 'pause', castSeconds: 8, castSide: 'right',
    castMovies: false, castSeries: false, castTrivia: false, castMusic: false, castCrew: false, castTmdbKey: 'abcd1234',
  };
  for (const [key, value] of Object.entries(changed)) {
    Storage.setSettings({ [key]: value });
    assert.deepEqual(JSON.parse(store.getItem('stv.settings'))[key], value, key);
  }
  assert.deepEqual(Object.fromEntries(Object.keys(changed).map((k) => [k, Storage.getSettings()[k]])), changed);
});

// ---- watched: one record per episode ----

test('watchedBar: none, partial with a floor, and full', async () => {
  const { watchedBar } = await fresh();
  assert.equal(watchedBar(null), null);
  assert.equal(watchedBar('x'), null);
  assert.equal(watchedBar({ time: 500, duration: 0 }), null);
  assert.equal(watchedBar({ time: 500, duration: NaN }), null);
  assert.equal(watchedBar({ time: 9, duration: 1000 }), null);
  assert.equal(watchedBar({ time: 20, duration: 1000 }), 0.04);
  assert.equal(watchedBar({ time: 500, duration: 1000 }), 0.5);
  assert.equal(watchedBar({ time: 900, duration: 1000 }), 1);
  assert.equal(watchedBar({ time: 30, duration: 1000, done: true }), 1);
});

test('each episode keeps its own record, and full stays full', async () => {
  const { Storage } = await fresh();
  const base = { type: 'series', id: 'tt1', duration: 1000 };
  Storage.saveWatched({ ...base, videoId: 'tt1:1:1', time: 950 });
  Storage.saveWatched({ ...base, videoId: 'tt1:1:2', time: 300 });
  Storage.saveWatched({ ...base, videoId: 'tt1:1:1', time: 40 });   // replayed from the start
  Storage.saveWatched({ ...base, videoId: 'tt1:1:3', time: 5 });    // under 10 s
  Storage.saveWatched({ ...base, videoId: null, time: 500 });       // a movie
  Storage.saveWatched({ ...base, videoId: 'tt1:1:4', time: 500, duration: NaN });
  const w = Storage.getWatched('series', 'tt1');
  assert.deepEqual(Object.keys(w).sort(), ['tt1:1:1', 'tt1:1:2']);
  assert.equal(w['tt1:1:1'].done, true);
  assert.equal(w['tt1:1:2'].time, 300);
});

test('reaching the credits counts as watched', async () => {
  const { Storage } = await fresh();
  Storage.saveWatched({ type: 'series', id: 'tt1', videoId: 'v', time: 800, duration: 1000, creditsStart: 790 });
  assert.equal(Storage.getWatched('series', 'tt1').v.done, true);
});

test('a damaged watched value reads as empty', async () => {
  const { Storage } = await fresh();
  store.setItem('stv.watched', '"nope"');
  assert.deepEqual(Storage.getWatched('series', 'tt1'), {});
  store.setItem('stv.watched', JSON.stringify({ 'series:tt1': [1, 2] }));
  assert.deepEqual(Storage.getWatched('series', 'tt1'), {});
  Storage.saveWatched({ type: 'series', id: 'tt1', videoId: 'v', time: 500, duration: 1000 });
  assert.equal(Storage.getWatched('series', 'tt1').v.time, 500);
});

test('watched belongs to the profile and goes with it', async () => {
  const { Storage, Profiles } = await fresh();
  const rec = { type: 'series', id: 'tt1', videoId: 'v', time: 500, duration: 1000 };
  Storage.saveWatched(rec);
  const kid = Profiles.add('Kid');
  Profiles.setActive(kid.id);
  assert.deepEqual(Storage.getWatched('series', 'tt1'), {});
  Storage.saveWatched(rec);
  assert.ok(store.getItem(`stv.p.${kid.id}.watched`));
  Profiles.remove(kid.id);
  assert.equal(store.getItem(`stv.p.${kid.id}.watched`), null);
  Profiles.setActive(Profiles.GUEST);
  Storage.saveWatched({ ...rec, id: 'tt2' });
  assert.deepEqual(Storage.getWatched('series', 'tt2'), {});
});

test('removing a title\'s progress removes its watched record; only 500 titles are kept', async () => {
  const { Storage } = await fresh();
  for (let i = 0; i < 501; i++) Storage.saveWatched({ type: 'series', id: `t${i}`, videoId: 'v', time: 500, duration: 1000 });
  assert.deepEqual(Storage.getWatched('series', 't0'), {});
  assert.ok(Storage.getWatched('series', 't500').v);
  Storage.removeLibraryEntry('series', 't500');
  assert.deepEqual(Storage.getWatched('series', 't500'), {});
});
