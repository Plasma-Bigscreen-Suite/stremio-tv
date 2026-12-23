// The addon-protocol client (ui/js/addons.js): URLs, resource matching,
// catalogs, metas, streams and subtitles against a table of answers.
const test = require('node:test');
const assert = require('node:assert/strict');
const { installLocalStorage, installFetch, httpError } = require('../lib/unit-env.js');

const store = installLocalStorage();
const load = () => import('../../ui/js/addons.js');
const addon = (id, manifest) => ({ transportUrl: `https://${id}.example/manifest.json`, manifest: { id, name: id.toUpperCase(), ...manifest } });
const install = (...addons) => store.setItem('stv.addons', JSON.stringify(addons));

test('addon URLs are normalised to their manifest', async () => {
  const { normalizeManifestUrl, addonBaseUrl } = await load();
  assert.equal(normalizeManifestUrl(' stremio://a.example/x/manifest.json '), 'https://a.example/x/manifest.json');
  assert.equal(normalizeManifestUrl('a.example/cfg//'), 'https://a.example/cfg/manifest.json');
  assert.equal(normalizeManifestUrl('http://127.0.0.1:7000'), 'http://127.0.0.1:7000/manifest.json');
  assert.equal(normalizeManifestUrl('HTTPS://A.example/manifest.json'), 'HTTPS://A.example/manifest.json');
  assert.throws(() => normalizeManifestUrl('  '), /Empty addon URL/);
  assert.throws(() => normalizeManifestUrl(null), /Empty addon URL/);
  assert.equal(addonBaseUrl({ transportUrl: 'https://a.example/cfg/manifest.json' }), 'https://a.example/cfg');
});

test('fetching an addon checks that it is a manifest', async () => {
  const { fetchAddon } = await load();
  let calls = installFetch(() => ({ id: 'x', resources: ['stream'] }));
  assert.deepEqual(await fetchAddon('x.example'), { transportUrl: 'https://x.example/manifest.json', manifest: { id: 'x', resources: ['stream'] } });
  assert.equal(calls[0].url, 'https://x.example/manifest.json');
  installFetch(() => ({ id: 'x' }));
  await assert.rejects(fetchAddon('x.example'), /Not a valid addon manifest/);
  installFetch(() => null);
  await assert.rejects(fetchAddon('x.example'), /Not a valid addon manifest/);
  installFetch(() => httpError(404));
  await assert.rejects(fetchAddon('x.example'), /HTTP 404 from https:\/\/x\.example\/manifest\.json/);
});

test('installing replaces an addon with the same id; removing takes it out', async () => {
  const { installAddon, removeAddon, installedAddons } = await load();
  store.clear();
  installAddon(addon('a', { version: '1' }));
  installAddon(addon('b', {}));
  installAddon(addon('a', { version: '2' }));
  assert.deepEqual(installedAddons().map((a) => [a.manifest.id, a.manifest.version]), [['b', undefined], ['a', '2']]);
  removeAddon('b');
  assert.deepEqual(installedAddons().map((a) => a.manifest.id), ['a']);
});

test('the default addons are installed one by one; one that fails is skipped', async () => {
  const { installDefaultAddons, installedAddons, OFFICIAL_ADDONS } = await load();
  store.clear();
  const calls = installFetch((url) => (url.includes('cinemeta') ? httpError(500) : { id: 'subs', resources: ['subtitles'] }));
  const error = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try { await installDefaultAddons(); } finally { console.error = error; }
  assert.deepEqual(calls.map((c) => c.url), OFFICIAL_ADDONS);
  assert.deepEqual(installedAddons().map((a) => a.manifest.id), ['subs']);
  assert.equal(logged.length, 1);
});

test('an addon is asked only for the resources, types and ids it declares', async () => {
  const { addonsFor } = await load();
  install(
    addon('plain', { resources: ['stream'], types: ['movie'], idPrefixes: ['tt'] }),
    addon('detailed', { resources: [{ name: 'stream', types: ['series'], idPrefixes: ['kitsu:'] }, 'meta'], types: ['movie', 'series'] }),
    addon('inherits', { resources: [{ name: 'stream' }], types: ['movie'], idPrefixes: ['tt'] }),
    addon('anything', { resources: ['stream'] }),
    addon('none', {}),
  );
  const ids = (resource, type, id) => addonsFor(resource, type, id).map((a) => a.manifest.id);
  assert.deepEqual(ids('stream', 'movie', 'tt1'), ['plain', 'inherits', 'anything']);
  assert.deepEqual(ids('stream', 'series', 'kitsu:5'), ['detailed', 'anything']);
  assert.deepEqual(ids('stream', 'series', 'tt1'), ['anything']);
  assert.deepEqual(ids('stream', 'movie', 'other:1'), ['anything']);
  assert.deepEqual(ids('meta', 'series', 'x'), ['detailed']);
  assert.deepEqual(ids('subtitles', 'movie', 'tt1'), []);
});

test('catalogs: extras in both manifest styles decide what can be browsed and searched', async () => {
  const { catalogSupportsExtra, catalogRequiredExtra, browsableCatalogs, searchableCatalogs, genreOptions } = await load();
  const top = { id: 'top', type: 'movie', extra: [{ name: 'genre', options: ['Drama', 'Action'] }, { name: 'skip' }] };
  const byGenre = { id: 'genre', type: 'movie', extra: [{ name: 'genre', isRequired: true }], genres: ['Old', 'Style'] };
  const search = { id: 'search', type: 'movie', extraSupported: ['search'], extraRequired: ['search'] };
  const legacy = { id: 'legacy', type: 'series', extraSupported: ['genre', 'skip'] };
  const bare = { id: 'bare', type: 'series' };
  install(addon('a', { catalogs: [top, byGenre, search] }), addon('b', { catalogs: [legacy, bare] }), addon('c', {}));

  assert.equal(catalogSupportsExtra(top, 'skip'), true);
  assert.equal(catalogSupportsExtra(legacy, 'genre'), true);
  assert.equal(catalogSupportsExtra(bare, 'genre'), false);
  assert.deepEqual(catalogRequiredExtra(search), ['search']);
  assert.deepEqual(catalogRequiredExtra(legacy), []);
  assert.deepEqual(browsableCatalogs().map((c) => `${c.addon.manifest.id}/${c.catalog.id}`), ['a/top', 'a/genre', 'b/legacy', 'b/bare']);
  assert.deepEqual(searchableCatalogs().map((c) => c.catalog.id), ['search']);
  assert.deepEqual(genreOptions(top), ['Drama', 'Action']);
  assert.deepEqual(genreOptions(byGenre), ['Old', 'Style']);
  assert.deepEqual(genreOptions(bare), []);
});

test('a catalog key names its addon, type and id, and parses back', async () => {
  const { catalogKey, parseCatalogKey } = await load();
  const addonA = addon('org.example', {});
  const addonB = addon('org.example.other', {});
  const key = catalogKey(addonA, { type: 'series', id: 'top:list' });
  assert.equal(key, 'catalog:org.example:series:top%3Alist');
  assert.deepEqual(parseCatalogKey(key), { addonId: 'org.example', type: 'series', id: 'top:list' });
  // the same catalog on another addon is another row
  assert.notEqual(catalogKey(addonA, { type: 'movie', id: 'top' }), catalogKey(addonB, { type: 'movie', id: 'top' }));
  // not a catalog key, or not one we can read
  for (const bad of [null, '', 'builtin:continue-watching', 'catalog:a:b', 'catalog:a:b:c:d', 'catalog:a:b:%', 'catalog::b:c']) {
    assert.equal(parseCatalogKey(bad), null, String(bad));
  }
});

test('a catalog request carries its extras in the path', async () => {
  const { getCatalog } = await load();
  const a = addon('a', {});
  let calls = installFetch(() => ({ metas: [{ id: 'm1' }] }));
  assert.deepEqual(await getCatalog(a, 'movie', 'top'), [{ id: 'm1' }]);
  assert.equal(calls[0].url, 'https://a.example/catalog/movie/top.json');
  calls = installFetch(() => ({}));
  assert.deepEqual(await getCatalog(a, 'movie', 'top list', { genre: 'Sci-Fi & Fantasy', skip: 50, search: '', other: null, none: undefined }), []);
  assert.equal(calls[0].url, 'https://a.example/catalog/movie/top%20list/genre=Sci-Fi%20%26%20Fantasy&skip=50.json');
});

test('a meta comes from the first addon that has it', async () => {
  const { getMeta } = await load();
  install(addon('down', { resources: ['meta'] }), addon('empty', { resources: ['meta'] }), addon('has', { resources: ['meta'] }));
  let calls = installFetch((url) => (url.includes('down') ? httpError(502) : url.includes('empty') ? {} : { meta: { id: 'tt1', name: 'T' } }));
  assert.deepEqual(await getMeta('movie', 'tt1'), { id: 'tt1', name: 'T' });
  assert.equal(calls[2].url, 'https://has.example/meta/movie/tt1.json');
  // nobody has it: null; everybody failing: the last error
  installFetch(() => ({}));
  assert.equal(await getMeta('movie', 'tt1'), null);
  installFetch(() => httpError(500));
  await assert.rejects(getMeta('movie', 'tt1'), /HTTP 500/);
  install();
  assert.equal(await getMeta('movie', 'tt1'), null);
});

test('streams are gathered from every stream addon; failures are listed', async () => {
  const { getStreams } = await load();
  install(addon('one', { resources: ['stream'] }), addon('broken', { resources: ['stream'] }), addon('quiet', { resources: ['stream'] }));
  const calls = installFetch((url) => (url.includes('one') ? { streams: [{ url: 'u1' }, { url: 'u2' }] } : url.includes('broken') ? httpError(500) : {}));
  const { streams, errors } = await getStreams('series', 'tt1:1:2');
  assert.deepEqual(streams.map((s) => [s.addon.manifest.id, s.stream.url]), [['one', 'u1'], ['one', 'u2']]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].addon.manifest.id, 'broken');
  assert.match(errors[0].error.message, /HTTP 500/);
  assert.equal(calls[0].url, 'https://one.example/stream/series/tt1%3A1%3A2.json');
});

test('backing out cancels the stream requests', async () => {
  const { getStreams } = await load();
  install(addon('slow', { resources: ['stream'] }));
  // already cancelled
  const done = new AbortController();
  done.abort();
  installFetch(() => ({ streams: [{ url: 'u' }] }));
  assert.equal((await getStreams('movie', 'tt1', { signal: done.signal })).errors.length, 1);
  // cancelled while waiting
  const ctrl = new AbortController();
  globalThis.fetch = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  const pending = getStreams('movie', 'tt1', { signal: ctrl.signal });
  ctrl.abort();
  const result = await pending;
  assert.equal(result.streams.length, 0);
  assert.equal(result.errors[0].error.name, 'AbortError');
});

test('a request that takes too long is given up', async (t) => {
  const { getCatalog } = await load();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.fetch = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('timed out', 'AbortError')));
  });
  const pending = assert.rejects(getCatalog(addon('a', {}), 'movie', 'top'), { name: 'AbortError' });
  t.mock.timers.tick(15000);
  await pending;
});

test('a stream plays from its URL, or through the streaming server for a torrent', async () => {
  const { resolveStreamUrl, streamUnplayableReason } = await load();
  store.clear();
  assert.equal(resolveStreamUrl({ url: 'https://cdn/x.mkv' }), 'https://cdn/x.mkv');
  assert.equal(streamUnplayableReason({ url: 'https://cdn/x.mkv' }), null);
  // a torrent without a streaming server
  assert.equal(resolveStreamUrl({ infoHash: 'abc' }), null);
  assert.match(streamUnplayableReason({ infoHash: 'abc' }), /set a streaming server URL/);
  store.setItem('stv.settings', JSON.stringify({ streamingServer: 'http://127.0.0.1:11470//' }));
  assert.equal(resolveStreamUrl({ infoHash: 'abc', fileIdx: 3 }), 'http://127.0.0.1:11470/abc/3');
  assert.equal(resolveStreamUrl({ infoHash: 'abc', fileIdx: null }), 'http://127.0.0.1:11470/abc/-1');
  assert.equal(resolveStreamUrl({ infoHash: 'abc' }), 'http://127.0.0.1:11470/abc/-1');
  assert.equal(streamUnplayableReason({ infoHash: 'abc' }), null);
  // what cannot be played here says why
  assert.equal(resolveStreamUrl({ ytId: 'abc' }), null);
  assert.equal(streamUnplayableReason({ ytId: 'abc' }), 'YouTube streams are not supported');
  assert.equal(streamUnplayableReason({ externalUrl: 'https://x' }), 'Opens externally — not playable here');
  assert.equal(streamUnplayableReason({}), 'No playable source in this stream');
});

test('subtitles are gathered from every subtitle addon and name their source', async () => {
  const { getSubtitles } = await load();
  install(addon('subs', { resources: ['subtitles'] }), addon('broken', { resources: ['subtitles'] }), addon('quiet', { resources: ['subtitles'] }));
  let calls = installFetch((url) => (url.includes('subs') ? { subtitles: [{ id: 's1', lang: 'eng', url: 'u' }] } : url.includes('broken') ? httpError(500) : {}));
  assert.deepEqual(await getSubtitles('movie', 'tt1'), [{ id: 's1', lang: 'eng', url: 'u', addonName: 'SUBS' }]);
  assert.equal(calls[0].url, 'https://subs.example/subtitles/movie/tt1.json');
  calls = installFetch(() => ({}));
  await getSubtitles('movie', 'tt1', { videoHash: 'abc def', videoSize: 0, filename: 'a.mkv' });
  assert.equal(calls[0].url, 'https://subs.example/subtitles/movie/tt1/videoHash=abc%20def&filename=a.mkv.json');
});

test('another addon resource is fetched by name with its own timeout, and headers pass through', async () => {
  const { getResource, getJSON } = await load();
  const calls = installFetch(() => ({ castinfo: { id: 'x' } }));
  const a = addon('res', {});
  assert.deepEqual(await getResource(a, 'castinfo', 'series', 'tt1:1:2', { timeout: 1000 }), { castinfo: { id: 'x' } });
  assert.equal(calls[0].url, 'https://res.example/castinfo/series/tt1%3A1%3A2.json');
  assert.equal(calls[0].init.headers, undefined);
  await getResource(a, 'castinfo', 'movie', 'tt1');
  assert.equal(calls[1].url, 'https://res.example/castinfo/movie/tt1.json');
  await getJSON('https://x.example/a', { headers: { Authorization: 'Bearer t' } });
  assert.deepEqual(calls[2].init.headers, { Authorization: 'Bearer t' });
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(getResource(a, 'castinfo', 'movie', 'tt1', { signal: ctrl.signal }));
});
