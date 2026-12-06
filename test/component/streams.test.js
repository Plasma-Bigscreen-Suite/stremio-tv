// The stream flow (ui/js/streams.js) in headless Chromium: no streams, a
// failing addon, a second search while one runs, the picker refusing a
// stream it cannot play, and Resume of a finished episode continuing with
// the next one (on the same binge group, or through the picker).
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8099;
const EXTRA = 'https://streams.example';

flow('stream selection and resume', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({
    uiPort: UI_PORT,
    launchArgs: ['--autoplay-policy=no-user-gesture-required'],
    cleanup,
  });
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  // A second stream addon for ids starting "x:": none for x:none, an error
  // for x:err, and an answer after two seconds for x:slow.
  const extra = { id: 'extra', name: 'Extra', version: '1.0.0', resources: ['stream'], types: ['movie', 'series'], idPrefixes: ['x:'] };
  await page.route(`${EXTRA}/**`, async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop().replace(/\.json$/, ''));
    if (id === 'x:err') return route.fulfill({ status: 500, body: '' });
    if (id === 'x:slow') await new Promise((r) => setTimeout(r, 2000));
    return route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ streams: [] }) });
  });
  await page.addInitScript(([m, base, x, xBase]) => {
    localStorage.setItem('stv.addons', JSON.stringify([
      { transportUrl: base + '/manifest.json', manifest: m },
      { transportUrl: xBase + '/manifest.json', manifest: x },
    ]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [manifest, mockAddon.BASE, extra, EXTRA]);

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  const toasts = () => page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent));
  const clearToasts = () => page.evaluate(() => { document.getElementById('toast-root').innerHTML = ''; });
  const modalTitle = () => page.evaluate(() => [...document.querySelectorAll('.modal .modal-title')].at(-1)?.textContent.trim() || '');
  const playerOpen = () => page.evaluate(() => !document.getElementById('player-root').classList.contains('hidden'));
  const closePlayer = () => page.evaluate(async () => (await import('/ui/js/player.js')).closePlayer());
  const back = async () => { await page.keyboard.press('Escape'); await page.waitForTimeout(200); };
  const movie = (id) => ({ type: 'movie', id, name: `Movie ${id}` });

  // ---- searches that find nothing ----
  let status = await page.evaluate(async (m) => (await import('/ui/js/streams.js')).playFlow(m, null), movie('x:none'));
  await check('no streams: the user is told to install a streams addon', status?.status === 'no_streams'
    && (await toasts()).some((t) => t.startsWith('No streams found.')), JSON.stringify(status));
  await check('the loading dialog is gone', (await page.locator('.loading-modal').count()) === 0);
  await clearToasts();
  status = await page.evaluate(async (m) => (await import('/ui/js/streams.js')).playFlow(m, null), movie('x:err'));
  await check('a failing addon is named', status?.status === 'no_streams'
    && (await toasts()).includes('Extra: stream request failed'), (await toasts()).join(' | '));

  // ---- one search at a time; Back cancels it ----
  await page.evaluate((m) => import('/ui/js/streams.js').then((s) => { window.__first = s.playFlow(m, null); }), movie('x:slow'));
  await page.waitForSelector('.loading-modal', { timeout: 5000 });
  status = await page.evaluate(async (m) => (await import('/ui/js/streams.js')).playFlow(m, null), movie('x:none'));
  await check('a second search while one runs is refused', status?.status === 'busy', JSON.stringify(status));
  await back();
  await check('Back closes the loading dialog', (await page.locator('.loading-modal').count()) === 0);
  await check('a cancelled search ends without a result', (await page.evaluate(() => window.__first)) === undefined);
  await page.waitForTimeout(2200);
  await check('the cancelled search opens nothing when its answer comes', (await page.locator('.modal').count()) === 0);

  // ---- the picker ----
  const series = await (await fetch(`${mockAddon.BASE}/meta/series/mock:series1.json`)).json();
  const meta = series.meta;
  await page.evaluate(async ([m]) => (await import('/ui/js/streams.js')).playFlow(m, m.videos[0]), [meta]);
  await page.waitForSelector('.modal .list-item', { timeout: 5000 });
  await check('the picker names the episode', (await modalTitle()) === 'Streams — Mock Series · S01E01 — Episode 1', await modalTitle());
  await clearToasts();
  await page.locator('.modal .list-item', { hasText: 'Mock Torrent' }).dispatchEvent('click');
  await check('a torrent without a streaming server is refused with the reason',
    (await toasts()).includes('Torrent stream — set a streaming server URL in Settings to play it')
    && (await page.locator('.modal .list-item').count()) === 2 && !(await playerOpen()));
  await back();
  await check('Back closes the picker', (await page.locator('.modal').count()) === 0);

  // ---- Resume of a finished episode ----
  const finished = { videoId: 'mock:series1:1:1', time: 99, duration: 100, source: { url: `${mockAddon.BASE}/sample.webm`, bingeGroup: 'mock-hd' } };
  status = await page.evaluate(async ([m, e]) => (await import('/ui/js/streams.js')).resumeFlow(m, e, { pick: true }), [meta, finished]);
  await check('Resume with a choice of stream offers the next episode\'s streams', status?.status === 'stream_selection'
    && (await modalTitle()) === 'Streams — Mock Series · S01E02 — Episode 2', `${JSON.stringify(status)} ${await modalTitle()}`);
  await back();
  status = await page.evaluate(async ([m, e]) => (await import('/ui/js/streams.js')).resumeFlow(m, e), [meta, finished]);
  await page.waitForTimeout(500);
  await check('Resume of a finished episode plays the next one on the same stream', status?.status === 'playing_requested'
    && await playerOpen()
    && (await page.locator('#player-root').textContent()).includes('S01E02'), JSON.stringify(status));
  await closePlayer();

  const lastEpisode = { ...finished, videoId: 'mock:series1:2:3' };
  status = await page.evaluate(async ([m, e]) => (await import('/ui/js/streams.js')).resumeFlow(m, e), [meta, lastEpisode]);
  await check('a finished last episode offers its streams again, from the start', status?.status === 'stream_selection'
    && (await modalTitle()) === 'Streams — Mock Series · S02E03 — Episode 3', `${JSON.stringify(status)} ${await modalTitle()}`);
  await back();

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
