// Cast & more with a proxy for TMDB: in the real player, every TMDB lookup and
// every photo goes to the proxy and none goes to TMDB; a proxy that is picked
// but incomplete means TMDB is not asked at all. Headless Chromium, simulated
// native shell, fake proxy.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');
const installFakeNativeShell = require('../lib/fake-native-shell.js');

const UI_PORT = 8105;
const STREAM = `${mockAddon.BASE}/sample.webm`;
const KEY = '0123456789abcdef0123456789abcdef';
const FILM = { type: 'movie', id: 'tt0000603', name: 'A Made-up Film' };
const PHOTO = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="24"><rect width="20" height="24" fill="#c66"/></svg>';
const CREDITS = {
  cast: [{ id: 1, name: 'Ada Quill', character: 'Captain Rho', profile_path: '/ada.jpg', order: 0 }, { id: 2, name: 'Bram Okafor', character: 'Dr. Lund', profile_path: '/bram.jpg', order: 1 }],
  crew: [],
};

async function start(cleanup, settings) {
  const session = await openUi({ uiPort: UI_PORT, cleanup });
  const { page } = session;
  await page.addInitScript(installFakeNativeShell);
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base, extra]) => {
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off', skipEnabled: false, castTmdbKey: extra.key, ...extra.settings }));
  }, [manifest, mockAddon.BASE, { key: KEY, settings }]);

  // The fake MediaFlow proxy answers for TMDB; TMDB itself must never be reached.
  const seen = { proxied: [], direct: [], badPassword: 0 };
  await page.route(/^https:\/\/([^/]*\.)?(themoviedb|tmdb)\.org\//, (route) => { seen.direct.push(route.request().url()); return route.abort(); });
  await page.route('https://mf.test/**', (route) => {
    const u = new URL(route.request().url());
    const target = new URL(u.searchParams.get('d'));
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (u.pathname !== '/proxy/stream' || u.searchParams.get('api_password') !== 'pw') { seen.badPassword++; return route.fulfill({ status: 403, headers, body: 'no' }); }
    seen.proxied.push(target.href);
    if (target.host === 'image.tmdb.org') return route.fulfill({ status: 200, headers, contentType: 'image/svg+xml', body: PHOTO });
    const body = target.pathname.startsWith('/3/find/') ? { movie_results: [{ id: 603 }] } : target.pathname === '/3/movie/603/credits' ? CREDITS : null;
    return route.fulfill({ status: body ? 200 : 404, headers, contentType: 'application/json', body: JSON.stringify(body ?? {}) });
  });

  await page.goto(session.url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  const play = async () => {
    await page.evaluate(async (c) => (await import('/ui/js/player.js')).openPlayer(c), { url: STREAM, meta: FILM, videoLabel: 'A Made-up Film' });
    await page.waitForFunction(() => window.__fakeMpv.state.duration > 0 && window.__fakeMpv.state.time > 0, null, { timeout: 5000 });
  };
  return { ...session, seen, play };
}

flow('TMDB lookups and photos go through the proxy', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, seen, play } = await start(cleanup,
    { castProxy: 'mediaflow', castProxyUrl: 'https://mf.test', castProxyPassword: 'pw' });
  await play();
  await page.waitForSelector('#player-root .cast-preview .cp-photo img', { timeout: 8000 }).catch(() => {});
  const photos = await page.evaluate(() => [...document.querySelectorAll('#player-root .cast-preview .cp-photo img')].map((i) => i.src));
  await page.waitForFunction(() => [...document.querySelectorAll('#player-root .cast-preview .cp-photo img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 5000 }).catch(() => {});
  const names = await page.evaluate(() => [...document.querySelectorAll('#player-root .cast-preview .cp-name')].map((n) => n.textContent));
  await check('the cast from TMDB shows', names.join() === 'Ada Quill,Bram Okafor', names.join());
  await check('the lookups went through the proxy with the key',
    seen.proxied.includes(`https://api.themoviedb.org/3/find/tt0000603?external_source=imdb_id&api_key=${KEY}`)
    && seen.proxied.includes(`https://api.themoviedb.org/3/movie/603/credits?api_key=${KEY}`), seen.proxied.join(' | '));
  await check('each photo is asked of the proxy',
    photos.length === 2 && photos.every((p) => p.startsWith('https://mf.test/proxy/stream?'))
    && seen.proxied.includes('https://image.tmdb.org/t/p/w185/ada.jpg'), photos.join(' | '));
  await check('a photo that came through the proxy is drawn',
    await page.evaluate(() => [...document.querySelectorAll('#player-root .cast-preview .cp-photo img')].some((i) => i.naturalWidth > 0)));
  await check('TMDB itself was never asked', seen.direct.length === 0 && seen.badPassword === 0, seen.direct.join(' | '));
  await page.evaluate(async () => (await import('/ui/js/player.js')).closePlayer());
  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

flow('a proxy without its password asks TMDB nothing', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, seen, play } = await start(cleanup, { castProxy: 'mediaflow', castProxyUrl: 'https://mf.test' });
  await play();
  await page.waitForTimeout(1500);
  await check('no request to the proxy and none to TMDB', seen.proxied.length + seen.direct.length + seen.badPassword === 0,
    JSON.stringify(seen));
  await check('the player still plays', await page.evaluate(() => window.__fakeMpv.state.time > 0 && !document.getElementById('player-root').classList.contains('hidden')));
  await page.evaluate(async () => (await import('/ui/js/player.js')).closePlayer());
  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
