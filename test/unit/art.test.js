// Artwork and presentation helpers (ui/js/art.js): logos, backdrops,
// trailers, facts, episode lists and dates, the meta cache and the lazily
// loaded backgrounds (with stand-ins for Image and IntersectionObserver).
const test = require('node:test');
const assert = require('node:assert/strict');
const { installLocalStorage, installFetch, httpError } = require('../lib/unit-env.js');

const store = installLocalStorage();
const load = () => import('../../ui/js/art.js');
const DAY = 86400000;

test('IMDb ids, logos and backdrops', async () => {
  const { imdbId, logoUrl, backdropUrl } = await load();
  assert.equal(imdbId({ imdb_id: 'tt0111161', id: 'x' }), 'tt0111161');
  assert.equal(imdbId({ id: 'tt42:1:2' }), 'tt42');
  assert.equal(imdbId({ id: 'kitsu:1' }), null);
  assert.equal(imdbId(null), null);
  assert.equal(logoUrl({ logo: 'L', id: 'tt1' }), 'L');
  assert.equal(logoUrl({ id: 'tt1' }), 'https://images.metahub.space/logo/medium/tt1/img');
  assert.equal(logoUrl({ id: 'x' }), null);
  assert.equal(backdropUrl({ background: 'B', id: 'tt1' }), 'B');
  assert.equal(backdropUrl({ id: 'tt1' }), 'https://images.metahub.space/background/medium/tt1/img');
  assert.equal(backdropUrl({ id: 'x', poster: 'P' }), null, 'never the poster');
});

test('trailer ids: streams first, then trailers of type Trailer, valid and once', async () => {
  const { trailerIds } = await load();
  assert.deepEqual(trailerIds({
    trailerStreams: [{ ytId: 'abcdef1' }, { ytId: 'bad id!' }],
    trailers: [{ source: 'abcdef1', type: 'Trailer' }, { source: 'clip123', type: 'Clip' }, { source: 'notype1' }, { source: 42 }],
  }), ['abcdef1', 'notype1']);
  assert.deepEqual(trailerIds(undefined), []);
});

test('facts: release, runtime, rating and the first genres', async () => {
  const { metaFacts } = await load();
  assert.deepEqual(metaFacts({ releaseInfo: '2019-', year: 2019, runtime: '2h', imdbRating: '7.8', genres: ['A', 'B', 'C', 'D'] }),
    [{ text: '2019-' }, { text: '2h' }, { text: '7.8', kind: 'rating' }, { text: 'A, B, C' }]);
  assert.deepEqual(metaFacts({ year: 1999, genres: ['A', 'B'] }, { genres: 1 }), [{ text: '1999' }, { text: 'A' }]);
  assert.deepEqual(metaFacts({ genres: [] }), []);
});

test('listed episodes leave out announced seasons without dates', async () => {
  const { listedVideos } = await load();
  const videos = [
    { season: 0, episode: 1 },
    { season: 1, episode: 1, released: '2020-01-01T00:00:00Z' },
    { season: 1, episode: 2 },
    { season: 2, episode: 1 },
  ];
  assert.deepEqual(listedVideos({ videos }).map((v) => `${v.season}:${v.episode}`), ['0:1', '1:1', '1:2']);
  const undated = [{ season: 1 }, { season: 2 }];
  assert.equal(listedVideos({ videos: undated }), undated, 'an addon that dates nothing keeps everything');
  assert.deepEqual(listedVideos(null), []);
});

test('the next episode is the earliest future one that is not a special', async () => {
  const { nextEpisode } = await load();
  const now = Date.parse('2026-06-01T12:00:00Z');
  const meta = { videos: [
    { season: 1, episode: 1, released: '2026-05-01T00:00:00Z' },
    { season: 0, episode: 1, released: '2026-06-02T00:00:00Z' },
    { season: 1, episode: 3, released: '2026-06-20T00:00:00Z' },
    { season: 1, episode: 2, released: '2026-06-10T00:00:00Z' },
    { season: 1, episode: 4 },
  ] };
  assert.deepEqual(nextEpisode(meta, now), { video: meta.videos[3], time: Date.parse('2026-06-10T00:00:00Z') });
  assert.equal(nextEpisode({ videos: [] }, now), null);
  assert.equal(nextEpisode(undefined, now), null);
});

test('release days read as today, tomorrow, a weekday or a date', async () => {
  const { releaseDay } = await load();
  const now = new Date(2026, 5, 1, 12).getTime(); // Monday, 1 June 2026, local time
  assert.equal(releaseDay(now + 3600000, now), 'Today');
  assert.equal(releaseDay(now + DAY, now), 'Tomorrow');
  assert.equal(releaseDay(now + 4 * DAY, now), 'Friday, Jun 5');
  assert.equal(releaseDay(now + 13 * DAY, now), 'Jun 14');
  assert.equal(releaseDay(new Date(2027, 0, 3, 12).getTime(), now), 'Jan 3, 2027');
});

test('next-episode text names the episode, else its title', async () => {
  const { nextEpisodeText } = await load();
  const soon = new Date(Date.now() + DAY).toISOString();
  assert.equal(nextEpisodeText({ videos: [{ season: 2, episode: 5, released: soon }] }), 'S2 E5 · Tomorrow');
  assert.equal(nextEpisodeText({ videos: [{ number: 7, released: soon }] }), 'S1 E7 · Tomorrow');
  assert.equal(nextEpisodeText({ videos: [{ season: 3, title: 'Finale', released: soon }] }), 'Finale · Tomorrow');
  assert.equal(nextEpisodeText({ videos: [{ season: 3, name: 'Special', released: soon }] }), 'Special · Tomorrow');
  assert.equal(nextEpisodeText({ videos: [{ season: 3, released: soon }] }), 'New episode · Tomorrow');
  assert.equal(nextEpisodeText({ videos: [] }), null);
});

test('episode stills need an IMDb series, a season and a number', async () => {
  const { episodeStill } = await load();
  assert.equal(episodeStill({ id: 'tt9' }, { season: 1, episode: 2 }), 'https://episodes.metahub.space/tt9/1/2/w780.jpg');
  assert.equal(episodeStill({ id: 'tt9' }, { season: 0, number: 4 }), 'https://episodes.metahub.space/tt9/0/4/w780.jpg');
  assert.equal(episodeStill({ id: 'kitsu:1' }, { season: 1, episode: 2 }), null);
  assert.equal(episodeStill({ id: 'tt9' }, { episode: 2 }), null);
  assert.equal(episodeStill({ id: 'tt9' }, { season: 1 }), null);
  assert.equal(episodeStill(null, null), null);
});

test('metas are fetched once per title; a failure resolves null; the cache is bounded', async () => {
  const { cachedMeta } = await load();
  store.setItem('stv.addons', JSON.stringify([{
    transportUrl: 'https://meta.example/manifest.json',
    manifest: { id: 'meta', resources: ['meta'], types: ['movie'] },
  }]));
  const calls = installFetch((url) => (url.includes('/fail.json') ? httpError(500) : { meta: { id: url } }));
  const a = await cachedMeta('movie', 'one');
  assert.equal(a.id, 'https://meta.example/meta/movie/one.json');
  assert.equal(await cachedMeta('movie', 'one'), a);
  assert.equal(calls.length, 1);
  assert.equal(await cachedMeta('movie', 'fail'), null);
  for (let i = 0; i < 201; i++) cachedMeta('movie', `n${i}`);
  await cachedMeta('movie', 'one');
  assert.equal(calls.length, 2 + 201 + 1, 'the oldest entry was dropped and is fetched again');
});

// Image stand-in: a URL loads unless it contains "missing".
function installImage() {
  const loaded = [];
  globalThis.Image = class {
    set src(url) {
      loaded.push(url);
      setImmediate(() => (url.includes('missing') ? this.onerror() : this.onload()));
    }
  };
  return loaded;
}

const node = () => ({ style: {}, dataset: {} });
const settle = () => new Promise((r) => setTimeout(r, 5));

test('preload resolves whether the image loaded', async () => {
  const { preload } = await load();
  installImage();
  assert.equal(await preload('https://a/ok.jpg'), true);
  assert.equal(await preload('https://a/missing.jpg'), false);
  assert.equal(await preload(''), false);
});

test('without IntersectionObserver a background is shown at once, trying the fallbacks in turn', async () => {
  const { lazyBackground } = await load();
  const loaded = installImage();
  const n = node();
  lazyBackground(n, 'https://a/missing.jpg', null, 'https://a/ok.jpg', 'https://a/last.jpg');
  assert.equal(n.dataset.bg, 'https://a/missing.jpg');
  await settle();
  assert.equal(n.style.backgroundImage, 'url("https://a/ok.jpg")');
  assert.deepEqual(loaded, ['https://a/missing.jpg', 'https://a/ok.jpg']);

  const last = node();
  lazyBackground(last, 'https://a/missing.jpg', 'https://a/missing2.jpg');
  await settle();
  assert.equal(last.style.backgroundImage, 'url("https://a/missing2.jpg")', 'the last one is shown untested');

  const none = node();
  lazyBackground(none, null, '');
  assert.equal(none.dataset.bg, undefined);

  // A node given a new chain while the old one loads keeps the new one.
  const moved = node();
  lazyBackground(moved, 'https://a/slow-ok.jpg', 'https://a/x.jpg');
  moved._bgChain = ['https://a/other.jpg'];
  await settle();
  assert.equal(moved.style.backgroundImage, undefined);
});

test('with IntersectionObserver a background waits until its node nears the screen', async () => {
  const { lazyBackground } = await load();
  installImage();
  const observers = [];
  globalThis.IntersectionObserver = class {
    constructor(callback, options) { this.callback = callback; this.options = options; this.nodes = new Set(); observers.push(this); }
    observe(n) { this.nodes.add(n); }
    unobserve(n) { this.nodes.delete(n); }
  };
  try {
    const far = node();
    const near = node();
    lazyBackground(far, 'https://a/far.jpg');
    lazyBackground(near, 'https://a/near.jpg');
    assert.equal(observers.length, 1, 'one observer for every node');
    assert.equal(observers[0].options.rootMargin, '400px 800px');
    observers[0].callback([{ target: far, isIntersecting: false }, { target: near, isIntersecting: true }]);
    await settle();
    assert.equal(near.style.backgroundImage, 'url("https://a/near.jpg")');
    assert.equal(far.style.backgroundImage, undefined);
    assert.deepEqual([...observers[0].nodes], [far]);
  } finally {
    delete globalThis.IntersectionObserver;
  }
});
