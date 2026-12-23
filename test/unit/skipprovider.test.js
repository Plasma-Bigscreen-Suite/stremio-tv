// Skip segments from the online source (ui/js/skipprovider.js), against fake
// answers. Offline.
const test = require('node:test');
const assert = require('node:assert/strict');

const load = async () => {
  const mod = await import('../../ui/js/skipprovider.js');
  mod.clearSkipCache();
  return mod;
};
const SERIES = { type: 'series', id: 'tt0944947', name: 'A Show', poster: 'https://img.example/p.jpg' };
const ON = { skipEnabled: true, skipSource: 'introdb' };
const ANSWER = JSON.stringify({
  intro: { start_ms: 6000, end_ms: 105000 }, recap: null, outro: { start_ms: 3252000, end_ms: 3320000 },
});
const SEGMENTS = [{ kind: 'intro', start: 6, end: 105 }, { kind: 'credits', start: 3252, end: 3320 }];

// A fake service: records every URL, answers with `reply` (text, or a function).
function service(reply = ANSWER) {
  const urls = [];
  const fetchText = async (url) => {
    urls.push(url);
    const r = typeof reply === 'function' ? reply(urls.length) : reply;
    if (r instanceof Error) throw r;
    return r;
  };
  return { urls, fetchText };
}
const ask = (mod, svc, over = {}) => mod.loadOnlineSegments({
  meta: SERIES, videoId: 'tt0944947:1:2', duration: 3400, settings: ON, fetchText: svc.fetchText, ...over,
});

test('IntroDB is asked for the episode, by IMDb id, season and episode only', async () => {
  const mod = await load();
  const svc = service();
  assert.deepEqual(await ask(mod, svc), SEGMENTS);
  assert.deepEqual(svc.urls, ['https://api.introdb.app/segments?imdb_id=tt0944947&season=1&episode=2']);
  assert.equal(mod.INTRODB_API, 'https://api.introdb.app');
  const u = new URL(svc.urls[0]);
  assert.deepEqual([...u.searchParams.keys()], ['imdb_id', 'season', 'episode']);
  assert.ok(!svc.urls[0].includes('img.example') && !svc.urls[0].includes('Show'));
});

test('an episode is asked about once', async () => {
  const mod = await load();
  const svc = service();
  await ask(mod, svc);
  assert.deepEqual(await ask(mod, svc), SEGMENTS);
  assert.equal(svc.urls.length, 1);
  await ask(mod, svc, { videoId: 'tt0944947:1:3' });
  assert.equal(svc.urls.length, 2);
});

test('an episode with no timestamps is remembered as having none', async () => {
  const mod = await load();
  const svc = service(JSON.stringify({ intro: null, recap: null, outro: null }));
  assert.deepEqual(await ask(mod, svc), []);
  assert.deepEqual(await ask(mod, svc), []);
  assert.equal(svc.urls.length, 1);
});

test('the answer is checked against the length of the video each time', async () => {
  const mod = await load();
  const svc = service();
  assert.deepEqual(await ask(mod, svc, { duration: 3000 }), [SEGMENTS[0]]); // the credits lie past the end
  assert.deepEqual(await ask(mod, svc, { duration: 3400 }), SEGMENTS);
  assert.equal(svc.urls.length, 1);
});

test('nothing is asked when the feature is off, set to chapters only, or the id is not an IMDb episode', async () => {
  const mod = await load();
  const svc = service();
  assert.deepEqual(await ask(mod, svc, { settings: { ...ON, skipEnabled: false } }), []);
  assert.deepEqual(await ask(mod, svc, { settings: { ...ON, skipSource: 'chapters' } }), []);
  assert.deepEqual(await ask(mod, svc, { settings: { ...ON, skipSource: 'something-else' } }), []);
  assert.deepEqual(await ask(mod, svc, { meta: { type: 'movie', id: 'tt0944947' }, videoId: null }), []);
  assert.deepEqual(await ask(mod, svc, { meta: { type: 'movie', id: 'tt1' }, videoId: 'tt1:1:2' }), []);
  assert.deepEqual(await ask(mod, svc, { videoId: 'kitsu:12:3' }), []);
  assert.deepEqual(await ask(mod, svc, { videoId: 'mock:series1:1:2' }), []);
  assert.deepEqual(await ask(mod, svc, { meta: null }), []);
  assert.equal(svc.urls.length, 0);
});

test('a failed or unreadable answer is quiet and asked again next time', async () => {
  const mod = await load();
  const replies = [new Error('HTTP 500'), '<html>gateway</html>', '"just a string"', ANSWER];
  const svc = service((n) => replies[n - 1]);
  assert.deepEqual(await ask(mod, svc), []);
  assert.deepEqual(await ask(mod, svc), []);
  assert.deepEqual(await ask(mod, svc), []);
  assert.deepEqual(await ask(mod, svc), SEGMENTS);
  assert.equal(svc.urls.length, 4);
});

test('a lookup that was cancelled gives nothing', async () => {
  const mod = await load();
  const ctrl = new AbortController();
  const svc = service();
  ctrl.abort();
  assert.deepEqual(await ask(mod, svc, { signal: ctrl.signal }), []);
});

test('only the last 24 episodes are remembered', async () => {
  const mod = await load();
  const svc = service();
  for (let e = 1; e <= 25; e++) await ask(mod, svc, { videoId: `tt0944947:1:${e}` });
  await ask(mod, svc, { videoId: 'tt0944947:1:25' });
  assert.equal(svc.urls.length, 25);
  await ask(mod, svc, { videoId: 'tt0944947:1:1' });
  assert.equal(svc.urls.length, 26);
});

test('the answer can be asked again for another length without another request', async () => {
  const mod = await load();
  const svc = service();
  const answer = await mod.loadOnlineAnswer({ meta: SERIES, videoId: 'tt0944947:1:2', settings: ON, fetchText: svc.fetchText });
  assert.deepEqual(answer(NaN), SEGMENTS);
  assert.deepEqual(answer(3000), [SEGMENTS[0]]);
  assert.deepEqual(answer(100), [{ kind: 'intro', start: 6, end: 100 }]);
  assert.equal(svc.urls.length, 1);
  const none = await mod.loadOnlineAnswer({ meta: SERIES, videoId: 'kitsu:1:2', settings: ON, fetchText: svc.fetchText });
  assert.deepEqual(none(3400), []);
  const failed = await mod.loadOnlineAnswer({ meta: SERIES, videoId: 'tt0944947:1:9', settings: ON, fetchText: async () => { throw new Error('down'); } });
  assert.deepEqual(failed(3400), []);
});
