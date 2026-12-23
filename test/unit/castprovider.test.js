// Cast & more enrichment (ui/js/castprovider.js): add-on `castinfo` resources and
// optional TMDB lookups, against fake answers. Offline.
const test = require('node:test');
const assert = require('node:assert/strict');
const { installLocalStorage, installFetch, httpError } = require('../lib/unit-env.js');

const store = installLocalStorage();
const load = () => import('../../ui/js/castprovider.js');
const addon = (id, resources = ['castinfo']) => ({ transportUrl: `https://${id}.example/manifest.json`, manifest: { id, name: id, resources, types: ['movie', 'series'] } });
const install = (...addons) => store.setItem('stv.addons', JSON.stringify(addons));
const V3 = '0123456789abcdef0123456789abcdef';
const V4 = 'eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiJ4In0.sig';
const EMPTY = { trivia: [], music: { timed: false, tracks: [] } };
let n = 0;
const movie = (extra = {}) => ({ type: 'movie', id: `tt${++n}00`, imdb_id: `tt${n}00`, name: 'Fake Film', year: '2001', ...extra });

// A fake TMDB: path (without /3) -> body. Records every call.
function tmdb(routes) {
  const calls = [];
  const fetchJson = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname.replace(/^\/3/, ''), query: Object.fromEntries(u.searchParams), headers: opts.headers, signal: opts.signal, host: u.host });
    if (opts.signal?.aborted) throw new Error('aborted');
    const r = routes[u.pathname.replace(/^\/3/, '')];
    if (r instanceof Error) throw r;
    if (r === undefined) throw new Error('HTTP 404');
    return r;
  };
  return { calls, fetchJson };
}

test('the attribution notice is exported', async () => {
  const { TMDB_ATTRIBUTION } = await load();
  assert.match(TMDB_ATTRIBUTION, /TMDB/);
  assert.match(TMDB_ATTRIBUTION, /not endorsed/);
});

test('nothing configured: no request at all', async () => {
  const { loadCastExtras } = await load();
  install(addon('stream-only', ['stream']));
  const calls = installFetch(() => { throw new Error('no request expected'); });
  const t = tmdb({});
  assert.deepEqual(await loadCastExtras({ meta: movie(), fetchJson: t.fetchJson }), EMPTY);
  assert.deepEqual(await loadCastExtras({ meta: movie({ type: 'channel' }), tmdbKey: V3, fetchJson: t.fetchJson }), EMPTY);
  assert.deepEqual(await loadCastExtras({ meta: { type: 'movie', id: 'kitsu:1' }, tmdbKey: V3, fetchJson: t.fetchJson }), EMPTY, 'no IMDb id to match on');
  assert.deepEqual(await loadCastExtras(), EMPTY);
  assert.equal(calls.length + t.calls.length, 0);
});

const info = (id, extra = {}) => ({ castinfo: { id, cast: [{ id: 'nm1', name: 'Ada Example', character: 'Boss' }], ...extra } });

test('an add-on that declares castinfo is asked once, with the right URL', async () => {
  const { loadCastExtras } = await load();
  install(addon('info'));
  const meta = { type: 'series', id: 'tt500', videos: [{ id: 'tt500:1:4' }] };
  const calls = installFetch(() => info('tt500:1:4', { scope: 'episode', trivia: [{ text: 'A fact.' }] }));
  const ctrl = new AbortController();
  const x = await loadCastExtras({ meta, videoId: 'tt500:1:4', duration: 100, signal: ctrl.signal });
  assert.deepEqual(calls.map((c) => c.url), ['https://info.example/castinfo/series/tt500%3A1%3A4.json']);
  assert.equal(x.cast.label, 'Episode cast');
  assert.equal(x.trivia[0].text, 'A fact.');
  // a movie asks with the meta id
  const m = movie();
  installFetch(() => info(m.id));
  const movieCalls = installFetch(() => info(m.id));
  await loadCastExtras({ meta: m, videoId: 'ignored-for-movies' });
  assert.equal(movieCalls[0].url, `https://info.example/castinfo/movie/${m.id}.json`);
});

test('several add-ons merge; a failing one is ignored; a timed list wins', async () => {
  const { loadCastExtras } = await load();
  install(addon('one'), addon('two'), addon('three'), addon('other', ['stream']));
  const m = movie({ type: 'series' });
  installFetch((url) => {
    if (url.startsWith('https://one.')) return httpError(500);
    if (url.startsWith('https://two.')) {
      return info(m.id, { trivia: [{ text: 'Same fact.' }, { text: 'Only two.' }], music: { tracks: [{ title: 'Untimed song' }] } });
    }
    return info(m.id, {
      cast: [{ id: 'nm1', name: 'Ada Example', photo: 'https://i.example/a.jpg' }],
      trivia: [{ text: ' same  FACT. ' }, ...Array.from({ length: 45 }, (_, i) => ({ text: `Filler ${i}` }))],
      music: { edition: { runtime: 90 }, tracks: [{ title: 'Timed song', start: 1, end: 5 }] },
    });
  });
  const x = await loadCastExtras({ meta: m, duration: 91 });
  assert.equal(x.cast.people[0].photo, 'https://i.example/a.jpg', 'later add-on fills a gap');
  assert.equal(x.cast.people[0].character, 'Boss');
  assert.equal(x.trivia.length, 40);
  assert.equal(x.trivia[0].text, 'Same fact.');
  assert.equal(x.music.timed, true);
  assert.equal(x.music.tracks[0].title, 'Timed song');
  // the first list stays when a later one is not better
  installFetch((url) => info(m.id, { music: { tracks: [{ title: url.slice(8, 12) }] } }));
  const y = await loadCastExtras({ meta: { ...m, id: m.id }, duration: 5 });
  assert.equal(y.music.tracks[0].title, 'one.');
});

test('tabs that are off are not kept', async () => {
  const { loadCastExtras } = await load();
  install(addon('info'));
  const m = movie();
  installFetch(() => info(m.id, { crew: [{ name: 'Dee Rector', job: 'Director' }], trivia: [{ text: 'Fact.' }], music: { tracks: [{ title: 'Song' }] } }));
  const x = await loadCastExtras({ meta: m, tabs: ['cast'] });
  assert.deepEqual(x.trivia, []);
  assert.deepEqual(x.music, { timed: false, tracks: [] });
  assert.deepEqual(x.cast.crew, []);
  assert.equal(x.cast.people.length, 1);
  const all = await loadCastExtras({ meta: m, tabs: ['cast', 'trivia', 'music', 'crew'] });
  assert.equal(all.trivia.length, 1);
  assert.equal(all.cast.crew.length, 1);
});

const movieCredits = {
  cast: [
    { id: 3, name: 'Cleo Demo', character: 'Third', order: 2, profile_path: '/c.jpg' },
    { id: 1, name: 'Ada Example', character: 'First', order: 0, profile_path: '/a.jpg' },
    { id: 2, name: 'Ben Sample', order: 1, profile_path: '../bad' },
    { id: 1, name: 'Ada Again', order: 5 },
    { name: 'No Id' }, null, { id: 9 },
  ],
  crew: [
    { id: 7, name: 'Dee Rector', job: 'Director', profile_path: '/d.jpg' },
    { id: 8, name: 'Gaffer Guy', job: 'Gaffer' },
    { id: 7, name: 'Dee Rector', job: 'Screenplay' },
  ],
};

test('TMDB movie by moviedb_id with a v3 key', async () => {
  const { loadCastExtras } = await load();
  install();
  const t = tmdb({ '/movie/603/credits': movieCredits });
  const x = await loadCastExtras({ meta: movie({ moviedb_id: 603 }), tmdbKey: V3, fetchJson: t.fetchJson });
  assert.deepEqual(t.calls.map((c) => [c.host, c.path, c.query, c.headers]), [['api.themoviedb.org', '/movie/603/credits', { api_key: V3 }, undefined]]);
  assert.equal(x.cast.label, 'Cast');
  assert.deepEqual(x.cast.people, [
    { key: 'tmdb:1', tmdbId: 1, name: 'Ada Example', character: 'First', photo: 'https://image.tmdb.org/t/p/w185/a.jpg' },
    { key: 'tmdb:2', tmdbId: 2, name: 'Ben Sample' },
    { key: 'tmdb:3', tmdbId: 3, name: 'Cleo Demo', character: 'Third', photo: 'https://image.tmdb.org/t/p/w185/c.jpg' },
  ]);
  assert.deepEqual(x.cast.crew.map((c) => `${c.name}:${c.job}`), ['Dee Rector:Director', 'Dee Rector:Screenplay']);
  assert.equal(x.cast.crew[0].photo, 'https://image.tmdb.org/t/p/w185/d.jpg');
});

test('TMDB movie found through the IMDb id, with a v4 token in the header', async () => {
  const { loadCastExtras } = await load();
  install();
  const m = movie();
  const t = tmdb({ [`/find/${m.imdb_id}`]: { movie_results: [{ id: 42 }] }, '/movie/42/credits': movieCredits });
  const x = await loadCastExtras({ meta: m, tmdbKey: V4, fetchJson: t.fetchJson });
  assert.deepEqual(t.calls.map((c) => [c.path, c.query, c.headers]), [
    [`/find/${m.imdb_id}`, { external_source: 'imdb_id' }, { Authorization: `Bearer ${V4}` }],
    ['/movie/42/credits', {}, { Authorization: `Bearer ${V4}` }],
  ]);
  assert.equal(x.cast.people.length, 3);
  // nothing found: stop after one request, and the add-on-less result is empty
  const m2 = movie();
  const t2 = tmdb({ [`/find/${m2.imdb_id}`]: { movie_results: [] } });
  assert.deepEqual(await loadCastExtras({ meta: m2, tmdbKey: V3, fetchJson: t2.fetchJson }), EMPTY);
  assert.equal(t2.calls.length, 1);
});

const episodeCredits = {
  cast: [{ id: 11, name: 'Ada Example', character: 'Cmdr', order: 0 }],
  guest_stars: [{ id: 12, name: 'Guest Gal', character: 'Visitor', order: 20 }],
  crew: [{ id: 13, name: 'Dee Rector', job: 'Director' }],
};
const aggregate = {
  cast: [{ id: 11, name: 'Ada Example', order: 0, roles: [{ character: 'Cmdr', episode_count: 10 }] }, { id: 14, name: 'Roleless', order: 1, roles: [] }],
  crew: [{ id: 13, name: 'Dee Rector', jobs: [{ job: 'Director' }, { job: 'Catering' }, null] }, { id: 15, name: 'No Jobs' }],
};

test('TMDB series: exact episode credits, else the series aggregate', async () => {
  const { loadCastExtras } = await load();
  install();
  const m = { type: 'series', id: `tt${++n}00`, videos: [{ id: `tt${n}00:2:3`, season: 2, episode: 3 }] };
  m.imdb_id = m.id;
  const find = { [`/find/${m.id}`]: { tv_results: [{ id: 77 }] } };
  const t = tmdb({ ...find, '/tv/77/season/2/episode/3/credits': episodeCredits, '/tv/77/aggregate_credits': aggregate });
  const ep = await loadCastExtras({ meta: m, videoId: `${m.id}:2:3`, tmdbKey: V3, fetchJson: t.fetchJson });
  assert.deepEqual(t.calls.map((c) => c.path), [`/find/${m.id}`, '/tv/77/season/2/episode/3/credits']);
  assert.equal(ep.cast.label, 'Episode cast');
  assert.deepEqual(ep.cast.people.map((p) => p.name), ['Ada Example', 'Guest Gal']);
  assert.deepEqual(ep.cast.crew.map((c) => c.job), ['Director']);

  // an episode with no credits falls back to the aggregate
  const t2 = tmdb({ ...find, '/tv/77/season/2/episode/3/credits': {}, '/tv/77/aggregate_credits': aggregate });
  const fb = await loadCastExtras({ meta: m, videoId: `${m.id}:2:3`, tmdbKey: V4, fetchJson: t2.fetchJson });
  assert.equal(t2.calls.length, 3);
  assert.equal(fb.cast.label, 'Series cast');
  assert.deepEqual(fb.cast.people.map((p) => [p.name, p.character]), [['Ada Example', 'Cmdr'], ['Roleless', undefined]]);
  assert.deepEqual(fb.cast.crew.map((c) => c.job), ['Director']);

  // no episode at all: the aggregate directly (parsed ids work without a matching video)
  const t3 = tmdb({ ...find, '/tv/77/aggregate_credits': aggregate, '/tv/77/season/1/episode/9/credits': episodeCredits });
  await loadCastExtras({ meta: { ...m, videos: [] }, videoId: `${m.id}:1:9`, tmdbKey: V3, fetchJson: t3.fetchJson });
  assert.equal(t3.calls[1].path, '/tv/77/season/1/episode/9/credits', 'season and episode read from the video id');
  const t4 = tmdb({ ...find, '/tv/77/aggregate_credits': aggregate });
  const whole = await loadCastExtras({ meta: { ...m, videos: [{ id: 'weird' }] }, videoId: 'weird', tmdbKey: V3, fetchJson: t4.fetchJson });
  assert.deepEqual(t4.calls.map((c) => c.path), [`/find/${m.id}`, '/tv/77/aggregate_credits']);
  assert.equal(whole.cast.label, 'Series cast');
  // series not found
  const t5 = tmdb({ [`/find/${m.id}`]: { tv_results: [] } });
  assert.deepEqual(await loadCastExtras({ meta: { ...m, id: m.id, videos: [] }, tmdbKey: V3, fetchJson: t5.fetchJson, tabs: ['cast'] }), EMPTY);
});

test('TMDB episode credits can be missing entirely', async () => {
  const { loadCastExtras } = await load();
  install();
  const id = `tt${++n}00`;
  const t = tmdb({ [`/find/${id}`]: { tv_results: [{ id: 5 }] }, '/tv/5/season/1/episode/1/credits': null, '/tv/5/aggregate_credits': null });
  const x = await loadCastExtras({ meta: { type: 'series', id }, videoId: `${id}:1:1`, tmdbKey: V3, fetchJson: t.fetchJson });
  assert.deepEqual(x.cast, { label: 'Series cast', people: [], crew: [] });
});

test('TMDB fills an add-on cast, and failure of either source is quiet', async () => {
  const { loadCastExtras } = await load();
  install(addon('info'));
  const m = movie({ moviedb_id: 1 });
  installFetch(() => info(m.id, { cast: [{ name: 'Ada Example' }], trivia: [{ text: 'Fact.' }] }));
  const t = tmdb({ '/movie/1/credits': movieCredits });
  const both = await loadCastExtras({ meta: m, tmdbKey: V3, fetchJson: t.fetchJson });
  assert.deepEqual(both.cast.people.map((p) => [p.key, p.character]), [['tmdb:1', 'First'], ['tmdb:2', undefined], ['tmdb:3', 'Third']], 'the add-on\'s billed people with TMDB filling their gaps, then the rest of TMDB\'s billing');
  assert.equal(both.trivia.length, 1);

  const m2 = movie({ moviedb_id: 2 });
  installFetch(() => httpError(503));
  const down = tmdb({ '/movie/2/credits': new Error('HTTP 500') });
  const quiet = await loadCastExtras({ meta: m2, tmdbKey: V3, fetchJson: down.fetchJson });
  assert.deepEqual(quiet, EMPTY);
  // add-on fine, TMDB down: the add-on's data stays
  const m3 = movie({ moviedb_id: 3 });
  installFetch(() => info(m3.id));
  const half = await loadCastExtras({ meta: m3, tmdbKey: V3, fetchJson: down.fetchJson });
  assert.equal(half.cast.people[0].name, 'Ada Example');
});

test('the default fetcher uses fetch with the token header and the abort signal', async () => {
  const { loadCastExtras } = await load();
  install();
  const m = movie({ moviedb_id: 8 });
  const calls = installFetch(() => movieCredits);
  const ctrl = new AbortController();
  const x = await loadCastExtras({ meta: m, tmdbKey: V4, signal: ctrl.signal });
  assert.equal(calls[0].url, 'https://api.themoviedb.org/3/movie/8/credits');
  assert.deepEqual(calls[0].init.headers, { Authorization: `Bearer ${V4}` });
  assert.equal(x.cast.people.length, 3);
  const withKey = movie({ moviedb_id: 9 });
  await loadCastExtras({ meta: withKey, tmdbKey: V3 });
  assert.equal(calls[1].url, `https://api.themoviedb.org/3/movie/9/credits?api_key=${V3}`);
  assert.equal(calls[1].init.headers, undefined);
  for (const c of calls) assert.ok(!JSON.stringify(c).includes('stream'), 'no stream URL anywhere');
});

test('an aborted request resolves empty and is not cached', async () => {
  const { loadCastExtras } = await load();
  install(addon('info'));
  const m = movie({ moviedb_id: 4 });
  const ctrl = new AbortController();
  installFetch(async () => { ctrl.abort(); return info(m.id); });
  const t = tmdb({ '/movie/4/credits': movieCredits });
  const aborted = await loadCastExtras({ meta: m, tmdbKey: V3, signal: ctrl.signal, fetchJson: t.fetchJson });
  assert.deepEqual(aborted, EMPTY);
  installFetch(() => info(m.id));
  const again = await loadCastExtras({ meta: m, tmdbKey: V3, fetchJson: t.fetchJson });
  assert.equal(again.cast.people[0].key, 'imdb:nm1', 'the aborted answer was not remembered');
  // already aborted before starting
  const pre = new AbortController();
  pre.abort();
  const m2 = movie({ moviedb_id: 5 });
  assert.deepEqual(await loadCastExtras({ meta: m2, tmdbKey: V3, signal: pre.signal, fetchJson: t.fetchJson }), EMPTY);
});

test('results are cached for the session, in a bounded cache', async () => {
  const { loadCastExtras } = await load();
  install(addon('info'));
  const first = movie();
  const calls = installFetch(() => info(first.id));
  const a = await loadCastExtras({ meta: first, duration: 100.2 });
  const b = await loadCastExtras({ meta: first, duration: 99.8 });
  assert.equal(b, a);
  assert.equal(calls.length, 1);
  await loadCastExtras({ meta: first, duration: 300 });
  assert.equal(calls.length, 2, 'another cut is another entry');
  for (let i = 0; i < 30; i++) await loadCastExtras({ meta: movie() });
  const before = calls.length;
  await loadCastExtras({ meta: first, duration: 100 });
  assert.equal(calls.length, before + 1, 'the oldest entry was evicted');
});

const person = (extra = {}) => ({ key: 'tmdb:1', name: 'Ada Example', tmdbId: 1, ...extra });
const combined = {
  biography: '  Born in a made-up town.  ',
  profile_path: '/p.jpg',
  combined_credits: { cast: [
    { id: 1, media_type: 'movie', title: 'Low', release_date: '2001-02-03', popularity: 1, poster_path: '/l.jpg' },
    { id: 2, media_type: 'tv', name: 'High Show', first_air_date: '2015-01-01', popularity: 90 },
    { id: 2, media_type: 'tv', name: 'High Show', first_air_date: '2015-01-01', popularity: 90 },
    { id: 3, media_type: 'movie', title: 'Fake Film', release_date: '2001-06-01', popularity: 50 },
    { id: 603, media_type: 'movie', title: 'Renamed Current', release_date: '2001-06-01', popularity: 40 },
    { id: 4, media_type: 'tv', name: 'Late Night', popularity: 99, genre_ids: [10767] },
    { id: 5, media_type: 'movie', title: 'Doc', character: 'Self - Narrator', popularity: 80 },
    { id: 6, media_type: 'person', title: 'Odd' },
    { id: 0, media_type: 'movie', title: 'No Id' },
    { id: 8, media_type: 'movie', title: '' },
    { id: 9, media_type: 'movie', title: 'Undated' },
    null,
    ...Array.from({ length: 20 }, (_, i) => ({ id: 100 + i, media_type: 'movie', title: `Filler ${i}`, release_date: '2000-01-01', popularity: i / 100 })),
  ] },
};

test('profiles: nothing known and no key means nothing', async () => {
  const { loadProfile, hasProfile } = await load();
  assert.equal(hasProfile(person(), { tmdbKey: V3 }), true);
  assert.equal(hasProfile(person()), false);
  assert.equal(hasProfile(person({ tmdbId: undefined }), { tmdbKey: V3 }), false);
  assert.equal(hasProfile(person({ tmdbId: undefined, bio: 'x' })), true);
  assert.equal(hasProfile({ credits: [{ key: 'a', title: 'A' }] }), true);
  assert.equal(hasProfile(null), false);
  assert.equal(await loadProfile(person(), { meta: movie() }), null);
  assert.equal(await loadProfile(null), null);
  assert.equal(await loadProfile(person({ tmdbId: undefined }), { tmdbKey: V3 }), null);
});

test('profiles: what the add-on already sent is used without a request', async () => {
  const { loadProfile } = await load();
  const meta = movie({ name: 'Fake Film', year: '2001' });
  const t = tmdb({});
  const p = await loadProfile(person({
    bio: 'Short bio.', photo: 'https://i.example/a.jpg',
    credits: [{ key: 'id:tt1', title: 'Fake Film', year: '2001' }, { key: 'id:tt2', title: 'Other', year: '2005', id: 'tt2' }, { key: 'id:' + meta.id, title: 'Same id', id: meta.id }],
  }), { meta, tmdbKey: V3, fetchJson: t.fetchJson });
  assert.deepEqual(p, { bio: 'Short bio.', photo: 'https://i.example/a.jpg', credits: [{ key: 'id:tt2', title: 'Other', year: '2005', id: 'tt2' }] });
  assert.equal(t.calls.length, 0);
  assert.deepEqual(await loadProfile({ name: 'Only Bio', bio: 'b' }), { bio: 'b', credits: [] });
});

test('profiles: TMDB by person id, on demand, without the current title, at most 12', async () => {
  const { loadProfile } = await load();
  const meta = movie({ moviedb_id: 603 });
  const t = tmdb({ '/person/1': combined });
  const ctrl = new AbortController();
  const p = await loadProfile(person(), { meta, tmdbKey: V3, signal: ctrl.signal, fetchJson: t.fetchJson });
  assert.deepEqual(t.calls.map((c) => [c.path, c.query]), [['/person/1', { append_to_response: 'combined_credits', api_key: V3 }]]);
  assert.equal(t.calls[0].signal, ctrl.signal);
  assert.equal(p.bio, 'Born in a made-up town.');
  assert.equal(p.photo, 'https://image.tmdb.org/t/p/w342/p.jpg');
  assert.equal(p.credits.length, 12);
  assert.deepEqual(p.credits[0], { key: 'tmdb:series:2', title: 'High Show', year: '2015', kind: 'Series', type: 'series' });
  const titles = p.credits.map((c) => c.title);
  for (const gone of ['Fake Film', 'Renamed Current', 'Late Night', 'Doc', 'Odd', 'No Id']) assert.ok(!titles.includes(gone), gone);
  assert.equal(titles.filter((x) => x === 'High Show').length, 1);
  const low = p.credits.find((c) => c.title === 'Filler 19');
  assert.equal(low.kind, 'Film');
  assert.ok(!('popularity' in low));
  // the poster is mapped, the current film is found by title and year too
  const q = await loadProfile(person({ tmdbId: 1 }), { meta: movie({ moviedb_id: 603 }), tmdbKey: V4, fetchJson: tmdb({ '/person/1': { combined_credits: { cast: [combined.combined_credits.cast[0]] } } }).fetchJson });
  assert.equal(q.credits[0].poster, 'https://image.tmdb.org/t/p/w185/l.jpg');
  assert.equal(q.bio, undefined);
  // no combined credits, no biography: still a profile object
  const bare = await loadProfile(person({ tmdbId: 2 }), { meta: movie(), tmdbKey: V3, fetchJson: tmdb({ '/person/2': {} }).fetchJson });
  assert.deepEqual(bare, { credits: [] });
});

test('profiles: cached, quiet on failure, ignored when aborted', async () => {
  const { loadProfile } = await load();
  const meta = movie();
  const t = tmdb({ '/person/21': combined, '/person/22': new Error('HTTP 500') });
  const one = await loadProfile(person({ tmdbId: 21 }), { meta, tmdbKey: V3, fetchJson: t.fetchJson });
  const two = await loadProfile(person({ tmdbId: 21 }), { meta, tmdbKey: V3, fetchJson: t.fetchJson });
  assert.equal(two, one);
  assert.equal(t.calls.length, 1);
  assert.equal(await loadProfile(person({ tmdbId: 22 }), { meta, tmdbKey: V3, fetchJson: t.fetchJson }), null);
  const ctrl = new AbortController();
  const slow = async () => { ctrl.abort(); return combined; };
  assert.equal(await loadProfile(person({ tmdbId: 23 }), { meta, tmdbKey: V3, signal: ctrl.signal, fetchJson: slow }), null);
  assert.equal(await loadProfile(person({ tmdbId: 24 }), { tmdbKey: V3, fetchJson: tmdb({ '/person/24': {} }).fetchJson }) !== null, true, 'works without a meta');
});

// ---- through a proxy ---------------------------------------------------------

const MF = { kind: 'mediaflow', ready: true, base: 'https://mf.example', user: '', password: 'pw' };
const AIO = { kind: 'aiostreams', ready: true, base: 'https://aio.example', user: 'admin', password: 'pw' };
const target = (url) => new URL(url).searchParams.get('d');

test('with a proxy, TMDB is only ever asked through it, photos included', async () => {
  const { loadCastExtras, loadProfile } = await load();
  install();
  const urls = [];
  const fetchJson = async (url, opts = {}) => {
    urls.push([url, opts.headers]);
    const path = new URL(target(url)).pathname.replace(/^\/3/, '');
    if (path === '/movie/603/credits') return movieCredits;
    if (path === '/person/1') return combined;
    throw new Error('HTTP 404');
  };
  const meta = movie({ moviedb_id: 603 });
  const x = await loadCastExtras({ meta, tmdbKey: V4, proxy: MF, fetchJson });
  assert.equal(urls.length, 1);
  assert.ok(urls[0][0].startsWith('https://mf.example/proxy/stream?'), urls[0][0]);
  assert.equal(target(urls[0][0]), 'https://api.themoviedb.org/3/movie/603/credits');
  assert.equal(new URL(urls[0][0]).searchParams.get('h_authorization'), `Bearer ${V4}`);
  assert.equal(urls[0][1], undefined, 'the token is not sent as a browser header');
  const photos = [...x.cast.people, ...x.cast.crew].map((p) => p.photo).filter(Boolean);
  assert.ok(photos.length >= 3);
  for (const p of photos) assert.ok(p.startsWith('https://mf.example/proxy/stream?') && target(p).startsWith('https://image.tmdb.org/t/p/w185/'), p);
  const profile = await loadProfile(person(), { meta, tmdbKey: V3, proxy: MF, fetchJson });
  assert.equal(target(urls[1][0]), `https://api.themoviedb.org/3/person/1?append_to_response=combined_credits&api_key=${V3}`);
  assert.equal(target(profile.photo), 'https://image.tmdb.org/t/p/w342/p.jpg');
  for (const [u] of urls) assert.equal(new URL(u).host, 'mf.example');
});

test('the AIOStreams proxy is used the same way', async () => {
  const { loadCastExtras } = await load();
  install();
  const urls = [];
  const x = await loadCastExtras({ meta: movie({ moviedb_id: 603 }), tmdbKey: V3, proxy: AIO, fetchJson: async (url) => { urls.push(url); return movieCredits; } });
  assert.match(urls[0], /^https:\/\/aio\.example\/api\/v1\/proxy\/u\.[\w-]+\.[\w-]+$/);
  assert.match(x.cast.people[0].photo, /^https:\/\/aio\.example\/api\/v1\/proxy\/u\./);
});

test('a proxy that is picked but incomplete means TMDB is not asked at all', async () => {
  const { loadCastExtras, loadProfile, hasProfile } = await load();
  install();
  const half = { kind: 'mediaflow', ready: false, base: 'https://mf.example', user: '', password: '' };
  const calls = installFetch(() => { throw new Error('no request expected'); });
  const t = tmdb({ '/movie/603/credits': movieCredits, '/person/1': combined });
  assert.deepEqual(await loadCastExtras({ meta: movie({ moviedb_id: 603 }), tmdbKey: V3, proxy: half, fetchJson: t.fetchJson }), EMPTY);
  assert.equal(hasProfile(person(), { tmdbKey: V3, proxy: half }), false);
  assert.equal(await loadProfile(person(), { meta: movie(), tmdbKey: V3, proxy: half, fetchJson: t.fetchJson }), null);
  assert.equal(calls.length + t.calls.length, 0);
});

test('answers fetched directly are not reused once a proxy is set', async () => {
  const { loadCastExtras } = await load();
  install();
  const meta = movie({ moviedb_id: 603 });
  const direct = await loadCastExtras({ meta, tmdbKey: V3, fetchJson: async () => movieCredits });
  assert.match(direct.cast.people[0].photo, /^https:\/\/image\.tmdb\.org\//);
  const viaProxy = await loadCastExtras({ meta, tmdbKey: V3, proxy: MF, fetchJson: async () => movieCredits });
  assert.match(viaProxy.cast.people[0].photo, /^https:\/\/mf\.example\//);
});

test('a failed request is logged without the address, which can carry a password', async () => {
  const { loadCastExtras } = await load();
  install();
  const seen = [];
  const original = console.debug;
  console.debug = (...a) => seen.push(a.join(' '));
  try {
    await loadCastExtras({ meta: movie({ moviedb_id: 603 }), tmdbKey: V3, proxy: AIO, fetchJson: async (url) => { throw new Error(`HTTP 401 from ${url}`); } });
  } finally {
    console.debug = original;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0], /HTTP 401 from https:\/\/aio\.example\b/);
  assert.ok(!/proxy\/u\./.test(seen[0]) && !seen[0].includes(V3), seen[0]);
});
