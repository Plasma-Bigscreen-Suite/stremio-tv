// A local Stremio addon used for offline testing: deterministic catalogs,
// metas, streams (a real playable sample video) and subtitles.
//   npm run mock-addon  ->  http://127.0.0.1:7010/manifest.json
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.MOCK_ADDON_PORT || 7010;
const BASE = `http://127.0.0.1:${PORT}`;

function poster(name, hue) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="190" height="285">
    <rect width="100%" height="100%" fill="hsl(${hue},45%,28%)"/>
    <text x="50%" y="50%" fill="#fff" font-size="22" font-family="sans-serif" text-anchor="middle">${name}</text>
  </svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

const MOVIES = Array.from({ length: 14 }, (_, i) => ({
  id: `mock:movie${i + 1}`,
  type: 'movie',
  name: `Mock Movie ${i + 1}`,
  poster: poster(`Movie ${i + 1}`, (i * 47) % 360),
  description: `A thoroughly fictional test movie number ${i + 1}.`,
  releaseInfo: String(2000 + i),
  imdbRating: (5 + (i % 5)).toFixed(1),
  genres: ['Test', i % 2 ? 'Drama' : 'Action'],
  // the first can't be embedded (the UI test's fake YouTube errors on it)
  trailers: [{ source: `mockBroken${i + 1}`, type: 'Trailer' }, { source: `mockTrailer${i + 1}`, type: 'Trailer' }],
}));

const SERIES = [{
  id: 'mock:series1',
  type: 'series',
  name: 'Mock Series',
  poster: poster('Series', 200),
  description: 'A test series with two seasons.',
  releaseInfo: '2020-',
  genres: ['Test'],
  background: `${BASE}/backdrop.png`,
  videos: [1, 2].flatMap((season) =>
    [1, 2, 3].map((episode) => ({
      id: `mock:series1:${season}:${episode}`,
      season,
      episode,
      title: `Episode ${episode}`,
      // the first episode's still is listed but missing, like Cinemeta's
      // for specials
      thumbnail: season === 1 && episode === 1 ? `${BASE}/missing-still.jpg` : undefined,
      // the last episode airs in three days (the "next episode" line)
      released: season === 2 && episode === 3
        ? new Date(Date.now() + 3 * 86400000).toISOString()
        : `202${season}-01-0${episode}T00:00:00.000Z`,
      overview: `Season ${season}, episode ${episode} of the mock series.`,
    })))
    // a season that has only been announced: one episode, no air date
    .concat([{ id: 'mock:series1:3:1', season: 3, episode: 1, title: 'Episode 1', released: null }]),
}];

// ---- "Cast & more" fixtures ----------------------------------------------
// Served from the meta and castinfo routes only (not in the catalogs, other tests count those).
// Everything here is made up. Music cues are in seconds; the edition runtime comes from the
// castRuntime option (the playing file's length: 1800 through the fake mpv, 30 for sample.webm).
const portrait = (n, hue) => `${BASE}/art/portrait-${n}.svg?h=${hue}`;
const artwork = (n) => `${BASE}/art/cover-${n}.svg`;

const LONG_NAME = 'Bartholomew Fitzgerald-Montgomery-Wellington Featherstonehaugh the Third';
const CAST_NAMES = ['Zephyra Quillon', 'Orlo Brantwick', 'Mirabel Thistledown', 'Tobias Wrenfield',
  'Ysolde Marchbanks', 'Orlo Brantwick', LONG_NAME];

const CAST_MOVIE_META = {
  id: 'mock:cast-full',
  type: 'movie',
  name: 'Quillfeather Drift',
  poster: poster('Quillfeather', 280),
  description: 'A thoroughly fictional film with a full cast.',
  releaseInfo: '2024',
  runtime: '30 min',
  genres: ['Test'],
  cast: CAST_NAMES,
  director: ['Ignatius Peabody'],
  writer: ['Cordelia Vance'],
  links: [
    { name: 'Perpetua Gulliver', category: 'ACTOR', url: 'stremio:///search?search=Perpetua%20Gulliver' },
    { name: 'Hobart Lindqvist', category: 'cast', url: 'stremio:///search?search=Hobart%20Lindqvist' },
    { name: 'Test', category: 'Genres', url: 'stremio:///discover/x' },
    { name: 'Ignatius Peabody', category: 'Directors', url: 'stremio:///search?search=Ignatius%20Peabody' },
  ],
};

// Names only: the zero-configuration experience (no castinfo for it).
const CAST_NAMES_META = {
  id: 'mock:cast-names',
  type: 'movie',
  name: 'Names Only Harbor',
  poster: poster('Names Only', 300),
  description: 'A fictional film whose meta lists names and nothing else.',
  releaseInfo: '2021',
  genres: ['Test'],
  cast: ['Zephyra Quillon', 'Orlo Brantwick', 'Mirabel Thistledown', 'Tobias Wrenfield', 'Ysolde Marchbanks'],
  director: ['Ignatius Peabody'],
  writer: ['Cordelia Vance', 'Linus Ashgrove'],
};

// Nothing usable: the player stays exactly as it was.
const CAST_NONE_META = {
  id: 'mock:cast-none',
  type: 'movie',
  name: 'Empty Credits Hollow',
  poster: poster('No Cast', 20),
  description: 'A fictional film with no cast data at all.',
  releaseInfo: '2020',
  genres: ['Test'],
  cast: [],
  links: [{ name: 'Test', category: 'Genres', url: 'stremio:///discover/x' }],
};

// Music whose edition is another cut than the playing file: listed as "Soundtrack".
const CAST_EDITION_META = {
  id: 'mock:cast-edition',
  type: 'movie',
  name: 'Other Cut Lagoon',
  poster: poster('Other Cut', 100),
  description: 'A fictional film whose music is timed for a different cut.',
  releaseInfo: '2018',
  genres: ['Test'],
  cast: ['Zephyra Quillon', 'Orlo Brantwick'],
};

// Music for the right runtime, but the payload answers for another title.
const CAST_WRONGID_META = {
  id: 'mock:cast-wrongid',
  type: 'movie',
  name: 'Wrong Reel Bay',
  poster: poster('Wrong Reel', 160),
  description: 'A fictional film whose castinfo describes a different id.',
  releaseInfo: '2017',
  genres: ['Test'],
  cast: ['Zephyra Quillon', 'Orlo Brantwick'],
};

const CAST_SERIES_META = {
  id: 'mock:cast-series',
  type: 'series',
  name: 'Lantern Station',
  poster: poster('Lantern', 240),
  description: 'A fictional series; the first episode has its own cast.',
  releaseInfo: '2023-',
  genres: ['Test'],
  cast: ['Mirabel Thistledown', 'Tobias Wrenfield', 'Ysolde Marchbanks'],
  director: ['Ignatius Peabody'],
  videos: [
    { id: 'mock:cast-series:1:1', season: 1, episode: 1, title: 'The Array', released: '2023-01-01T00:00:00.000Z' },
    { id: 'mock:cast-series:1:2', season: 1, episode: 2, title: 'Static Bloom', released: '2023-01-08T00:00:00.000Z' },
  ],
};

const CAST_METAS = [CAST_MOVIE_META, CAST_NAMES_META, CAST_NONE_META, CAST_EDITION_META,
  CAST_WRONGID_META, CAST_SERIES_META];

const BIO = (name) => `${name} is a fictional performer. Born on a boat, raised on a lighthouse. `
  + 'Known for quiet intensity and for refusing every stunt double. This biography is test data.';

const credit = (id, type, title, year, n) => ({ id, type, title, year, poster: artwork(n) });
const CREDITS = {
  cm1: [
    credit('mock:cast-full', 'movie', 'Quillfeather Drift', 2024, 1), // the current title
    credit('mock:credit-lanternfall', 'movie', 'Lanternfall', 2019, 2),
    credit('mock:credit-saltmarsh', 'series', 'Saltmarsh Signals', 2022, 3),
    credit('mock:credit-lanternfall', 'movie', 'Lanternfall', 2019, 2), // a duplicate
  ],
  cm2: [
    credit('mock:cast-full', 'movie', 'Quillfeather Drift', 2024, 1),
    credit('mock:credit-kettle', 'movie', 'Hollow Kettle', 2016, 4),
    credit('mock:credit-saltmarsh', 'series', 'Saltmarsh Signals', 2022, 3),
    credit('mock:credit-orchard', 'series', 'The Orchard Ledger', 2020, 5),
    credit('mock:credit-kettle', 'movie', 'Hollow Kettle', 2016, 4),
  ],
};

const CAST_ROWS = CAST_NAMES.filter((n, i) => CAST_NAMES.indexOf(n) === i).map((name, i) => ({
  id: `cm${i + 1}`,
  name,
  character: ['Captain Wren Ashdown', 'Dr. Piers Lowtide', 'Nell Fairweather', 'The Lamplighter', 'Aunt Marigold', 'Quartermaster Fennimore'][i],
  // the fifth portrait is a broken link on purpose
  photo: i === 4 ? `${BASE}/art/missing-portrait.png` : portrait(i + 1, i * 55),
  bio: BIO(name),
  ...(CREDITS[`cm${i + 1}`] ? { credits: CREDITS[`cm${i + 1}`] } : {}),
}));

const CAST_TRIVIA = [
  { title: 'The lighthouse', text: 'The lighthouse in the opening scene is a model, built over eleven weeks.', source: 'Made-up production notes', sourceUrl: 'https://example.com/notes/lighthouse', spoiler: false },
  { title: 'The ending', text: 'The final shot was filmed first, before anyone had read the last page of the script.', source: 'Made-up interview', sourceUrl: 'https://example.com/interview/ending', spoiler: true },
  { text: 'Every extra in the harbour crowd was a volunteer from the nearby town and paid in soup.', source: 'Made-up newsletter', spoiler: false },
  { title: 'A very long caption', text: 'The crew counted eighty-one lamps in the control room set, of which only twelve were ever switched on, and the best-boy electrician kept a running diary of which ones were allowed to flicker, written entirely in limericks.', source: 'Made-up diary', spoiler: false },
];

// Adjacent cues (6 s) and a gap (10-12 s) to test the boundaries.
const CAST_TRACKS = [
  { title: 'Harbor Lamps', artist: 'The Quiet Tide Ensemble', album: 'Quillfeather Drift (Score)', artwork: artwork(6), start: 2, end: 6 },
  { title: 'Salt and Static', artist: 'Mara Oakhollow', start: 6, end: 10 },
  { title: 'Low Water', artist: 'Mara Oakhollow & Tomas Reed', album: 'Low Water EP', artwork: artwork(7), start: 12, end: 20 },
];

const CAST_CREW = [
  { id: 'cw1', name: 'Ignatius Peabody', job: 'Director' },
  { id: 'cw2', name: 'Cordelia Vance', job: 'Writer' },
  { id: 'cw3', name: 'Barnaby Lockhart', job: 'Composer' },
  { id: 'cw4', name: 'Philippa Orme', job: 'Cinematography' },
];

// id of the video the add-on is asked about -> the castinfo it answers with
function castinfoFor(id, runtime) {
  const full = (over = {}) => ({
    id, scope: 'movie', cast: CAST_ROWS, crew: CAST_CREW, trivia: CAST_TRIVIA,
    music: { edition: { name: 'Theatrical', runtime }, tracks: CAST_TRACKS },
    ...over,
  });
  switch (id) {
    case 'mock:cast-full': return full();
    case 'mock:cast-edition': return full({ cast: undefined, crew: undefined, trivia: undefined,
      music: { edition: { name: 'Extended cut', runtime: 5400 }, tracks: CAST_TRACKS } });
    case 'mock:cast-wrongid': return full({ id: 'mock:another-title', cast: undefined, crew: undefined, trivia: undefined });
    case 'mock:cast-series:1:1': return full({
      scope: 'episode',
      cast: [
        { id: 'ep1', name: 'Mirabel Thistledown', character: 'Station Chief Arden', bio: BIO('Mirabel Thistledown') },
        { id: 'ep2', name: 'Guest Pilar Oakes', character: 'The Stranger', photo: portrait(9, 30) },
      ],
      crew: [{ id: 'cw9', name: 'Ignatius Peabody', job: 'Director' }],
      trivia: [CAST_TRIVIA[0]],
    });
    default: return null; // incl. mock:cast-series:1:2: the show's cast from meta is all there is
  }
}

const IMAGE_FIXTURE = /^\/art\/(portrait|cover)-(\d+)\.svg$/;
function artSvg(kind, n, hue) {
  const body = kind === 'portrait'
    ? `<circle cx="100" cy="85" r="40" fill="hsl(${hue},40%,70%)"/><rect x="40" y="135" width="120" height="80" rx="40" fill="hsl(${hue},40%,55%)"/>`
    : `<text x="100" y="110" fill="#fff" font-size="28" font-family="sans-serif" text-anchor="middle">#${n}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="${kind === 'portrait' ? 200 : 300}">`
    + `<rect width="100%" height="100%" fill="hsl(${hue},35%,25%)"/>${body}</svg>`;
}

// 1x1 dark pixel
const BACKDROP_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const MANIFEST = {
  id: 'org.stremiotv.mock',
  version: '1.0.0',
  name: 'Mock Addon',
  description: 'Local test addon for Stremio TV',
  // castinfo: the "Cast & more" extension; it inherits the types and id prefixes above.
  resources: ['catalog', 'meta', 'stream', 'subtitles', { name: 'castinfo' }],
  types: ['movie', 'series'],
  idPrefixes: ['mock:'],
  catalogs: [
    { type: 'movie', id: 'mock-movies', name: 'Mock Movies', extra: [{ name: 'search' }, { name: 'skip' }, { name: 'genre', options: ['Action', 'Drama'] }] },
    { type: 'series', id: 'mock-series', name: 'Mock Series', extra: [{ name: 'search' }] },
  ],
};

const SRT = `1
00:00:00,500 --> 00:00:02,000
Hello from the mock subtitle.

2
00:00:02,500 --> 00:00:04,000
Second caption line.
`;

function json(res, obj) {
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(obj));
}

function findMeta(id) {
  return MOVIES.find((m) => m.id === id) || SERIES.find((s) => s.id === id)
    || CAST_METAS.find((m) => m.id === id) || null;
}

// A stand-in for a MediaFlow proxy in front of TMDB: GET /proxy/stream?d={TMDB URL}&api_password=...
// answers what TMDB would for one made-up film, and a picture for any TMDB image.
const PROXY_PASSWORD = 'mock-proxy-pw';
const PROXY_FILM = { type: 'movie', id: 'tt0000603', name: 'A Proxied Film' };
const PROXY_CREDITS = {
  cast: [
    { id: 1, name: 'Ada Quill', character: 'Captain Rho', profile_path: '/ada.jpg', order: 0 },
    { id: 2, name: 'Bram Okafor', character: 'Dr. Lund', profile_path: '/bram.jpg', order: 1 },
  ],
  crew: [],
};

// A stand-in for the account API of an AIOStreams server: GET /api/v1/user with the account
// id and password as Basic auth answers the account's settings. Like the real one, it sends
// no CORS headers.
const AIO_ACCOUNT = { uuid: '0f8fad5b-d9cb-469f-a165-70867728950e', password: 'mock-account-pw' };
const AIO_ADDON_URL = `${BASE}/stremio/${AIO_ACCOUNT.uuid}/eyJtb2NrIjoxfQ/manifest.json`;
const AIO_SETTINGS = {
  tmdbApiKey: '0123456789abcdef0123456789abcdef',
  tmdbAccessToken: '',
  proxy: { enabled: true, id: 'builtin', url: BASE, publicUrl: '', credentials: 'mock-admin:mock-admin-pw' },
};

// Options:
//   streamDelayMs  how long the stream route takes
//   metaDelayMs    how long the meta route takes for the cast fixtures (mock:cast-*)
//   castDelayMs    how long the castinfo route takes
//   castMode       'ok' | 'fail' (HTTP 500) | 'malformed' (not JSON) | 'garbage' (JSON of the wrong shape)
//   castRuntime    the edition runtime, in seconds, of the fixtures whose music matches the file
//                  (1800 is what the fake mpv reports; sample.webm lasts 30 s)
// The castinfo requests are logged: server.castRequests, or GET /__requests ({requests: [...]})
// and GET /__requests/reset. What the stand-in proxy was asked for: server.proxyRequests, or
// `proxied` in the same answer.
function createServer({ streamDelayMs = 0, metaDelayMs = 0, castDelayMs = 0, castMode = 'ok', castRuntime = 1800 } = {}) {
  const castRequests = [];
  const proxyRequests = [];
  const server = http.createServer(async (req, res) => {
    const p = decodeURIComponent(new URL(req.url, BASE).pathname);
    if (p === '/manifest.json') return json(res, MANIFEST);
    if (p === '/__requests') return json(res, { requests: castRequests, proxied: proxyRequests });
    if (p === '/__requests/reset') { castRequests.length = 0; proxyRequests.length = 0; return json(res, { requests: castRequests, proxied: proxyRequests }); }
    let a;
    if (p === '/api/v1/user') {
      const sent = Buffer.from(String(req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString('utf8');
      const ok = sent === `${AIO_ACCOUNT.uuid}:${AIO_ACCOUNT.password}`;
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(ok
        ? { success: true, detail: 'User details retrieved successfully', data: { userData: AIO_SETTINGS, encryptedPassword: 'mock' } }
        : { success: false, detail: null, data: null, error: { code: 'USER_INVALID_DETAILS', message: 'Invalid UUID or password' } }));
    }
    if (p === '/proxy/stream') {
      const q = new URL(req.url, BASE).searchParams;
      let target = null;
      try { target = new URL(q.get('d')); } catch { /* answered below */ }
      if (q.get('api_password') !== PROXY_PASSWORD || !target) {
        res.writeHead(403, { 'Access-Control-Allow-Origin': '*' });
        return res.end('{"detail":"Could not validate credentials"}');
      }
      proxyRequests.push(target.href);
      if (target.host === 'image.tmdb.org') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Access-Control-Allow-Origin': '*' });
        return res.end(artSvg('portrait', '1', 20));
      }
      if (target.host === 'api.themoviedb.org' && target.pathname.startsWith('/3/find/')) return json(res, { movie_results: [{ id: 603 }], tv_results: [] });
      if (target.host === 'api.themoviedb.org' && target.pathname === '/3/movie/603/credits') return json(res, PROXY_CREDITS);
      res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
      return res.end('{}');
    }
    if ((a = p.match(IMAGE_FIXTURE))) {
      const hue = Number(new URL(req.url, BASE).searchParams.get('h')) || Number(a[2]) * 40;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Access-Control-Allow-Origin': '*' });
      return res.end(artSvg(a[1], a[2], hue));
    }
    if ((a = p.match(/^\/castinfo\/(movie|series)\/(.+)\.json$/))) {
      castRequests.push({ type: a[1], id: a[2], at: Date.now() });
      if (castDelayMs) await new Promise((r) => setTimeout(r, castDelayMs));
      if (castMode === 'fail') { res.writeHead(500, { 'Access-Control-Allow-Origin': '*' }); return res.end('boom'); }
      if (castMode === 'malformed') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end('{"castinfo": {"cast": [');
      }
      if (castMode === 'garbage') return json(res, { castinfo: { cast: 'nobody', crew: 7, trivia: { a: 1 }, music: [] } });
      const info = castinfoFor(a[2], castRuntime);
      if (!info) { res.writeHead(404, { 'Access-Control-Allow-Origin': '*' }); return res.end('not found'); }
      return json(res, { castinfo: info });
    }

    let m;
    if ((m = p.match(/^\/catalog\/(movie|series)\/([^/]+?)(?:\/(.+?))?\.json$/))) {
      const [, type, , extraStr] = m;
      const extra = Object.fromEntries(new URLSearchParams(extraStr || ''));
      let metas = type === 'movie' ? MOVIES : SERIES;
      if (extra.search) metas = metas.filter((x) => x.name.toLowerCase().includes(extra.search.toLowerCase()));
      if (extra.genre) metas = metas.filter((x) => x.genres.includes(extra.genre));
      if (extra.skip) metas = metas.slice(Number(extra.skip));
      return json(res, { metas });
    }
    if ((m = p.match(/^\/meta\/(movie|series)\/(.+)\.json$/))) {
      if (metaDelayMs && m[2].startsWith('mock:cast-')) await new Promise((r) => setTimeout(r, metaDelayMs));
      return json(res, { meta: findMeta(m[2]) });
    }
    if (/^\/stream\/(movie|series)\/(.+)\.json$/.test(p)) {
      // Real stream addons (AIOStreams) often take seconds to answer.
      if (streamDelayMs) await new Promise((r) => setTimeout(r, streamDelayMs));
      // A series in Dolby Vision, but for its third episode.
      const dolby = /^\/stream\/series\/mock:dvseries:1:(\d)\.json$/.exec(p);
      if (dolby) {
        const file = dolby[1] === '3' ? 'sample.webm' : 'sample-dv5-long.mkv';
        return json(res, { streams: [{ name: 'Mock DV', url: `${BASE}/${file}?episode=${dolby[1]}`, behaviorHints: { bingeGroup: 'mock-dv' } }] });
      }
      return json(res, {
        streams: [
          { name: 'Mock HD', title: 'Sample stream 720p\nmock-server', url: `${BASE}/sample.webm`, behaviorHints: { bingeGroup: 'mock-hd' } },
          { name: 'Mock Torrent', title: 'Needs a streaming server', infoHash: '0000000000000000000000000000000000000000', fileIdx: 0 },
        ],
      });
    }
    if (/^\/subtitles\/(movie|series)\/(.+?)(\/.*)?\.json$/.test(p)) {
      return json(res, { subtitles: [{ id: 'mock-en', lang: 'eng', url: `${BASE}/sample.srt` }] });
    }
    if (p === '/backdrop.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Access-Control-Allow-Origin': '*' });
      return res.end(BACKDROP_PNG);
    }
    if (p === '/sample.srt') {
      res.writeHead(200, { 'Content-Type': 'application/x-subrip', 'Access-Control-Allow-Origin': '*' });
      return res.end(SRT);
    }
    // sample-chapters.webm: 30 s with the chapters Intro (0-10 s), Part 1 and Credits (22-30 s).
    // sample-hdr10.mkv: 12 s of colour bars in HEVC, BT.2020 PQ with HDR10 metadata.
    // sample-dv5.mkv: 10 s of colour bars in Dolby Vision profile 5 (values: tst_hdrsurface.cpp).
    // sample-dv5-intro.mkv: the same with the chapters Intro (0-60 s) and Part 1, its header saying 100 s.
    // sample-dv5-long.mkv: the same, its header saying 100 s, so that there is something to resume.
    const videoType = { '/sample.webm': 'video/webm', '/sample-chapters.webm': 'video/webm', '/sample-hdr10.mkv': 'video/x-matroska', '/sample-dv5.mkv': 'video/x-matroska', '/sample-dv5-long.mkv': 'video/x-matroska', '/sample-dv5-intro.mkv': 'video/x-matroska' }[p];
    if (videoType) {
      const file = path.join(__dirname, p.slice(1).replace('-long', ''));
      if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
      const body = fs.readFileSync(file);
      // Matroska's Duration element: ID 44 89, length 4, a float in milliseconds.
      if (p.includes('-long')) body.writeFloatBE(100000, body.indexOf(Buffer.from([0x44, 0x89, 0x84])) + 3);
      const range = req.headers.range;
      if (range) {
        const [, s, e] = range.match(/bytes=(\d*)-(\d*)/) || [];
        const start = s ? Number(s) : 0;
        const end = e ? Number(e) : body.length - 1;
        res.writeHead(206, {
          'Content-Type': videoType,
          'Content-Range': `bytes ${start}-${end}/${body.length}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(body.subarray(start, end + 1));
      }
      res.writeHead(200, {
        'Content-Type': videoType,
        'Content-Length': body.length,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(body);
    }
    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
    res.end('not found');
  });
  server.castRequests = castRequests;
  server.proxyRequests = proxyRequests;
  return server;
}

// The fixtures, for tests that build a player context without going through the meta route.
const CAST = {
  metas: { movie: CAST_MOVIE_META, names: CAST_NAMES_META, none: CAST_NONE_META, edition: CAST_EDITION_META,
    wrongId: CAST_WRONGID_META, series: CAST_SERIES_META },
  longName: LONG_NAME, rows: CAST_ROWS, crew: CAST_CREW, trivia: CAST_TRIVIA, tracks: CAST_TRACKS,
};

module.exports = { createServer, MANIFEST, PORT, BASE, CAST, PROXY_PASSWORD, PROXY_FILM, AIO_ACCOUNT, AIO_ADDON_URL, AIO_SETTINGS };

if (require.main === module) {
  createServer().listen(PORT, () => console.log(`mock addon on ${BASE}/manifest.json`));
}
