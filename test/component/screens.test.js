// The screens' empty, failing and picker states in headless Chromium: a title that
// cannot be loaded, catalogs that fail or are missing, Discover's pickers, Home's hero
// buttons and Continue Watching, Search's history and empty results, Home Assistant's
// port check and phone setup expiry.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');
const installFakeNativeShell = require('../lib/fake-native-shell.js');

const UI_PORT = 8096;
const B = mockAddon.BASE;
const json = (body) => ({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
// A series whose addon sends its episode list in the wrong shape (a string).
const BAD = { id: 'mock:bad', type: 'series', name: 'Bad Series', poster: '', genres: ['Test'] };

flow('screens: empty, failing and picker states', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  await page.addInitScript(installFakeNativeShell);
  const manifest = await (await fetch(`${B}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [manifest, B]);

  // The series catalog also lists the bad series; its meta has `videos` as an object.
  const seriesCatalog = await (await fetch(`${B}/catalog/series/mock-series.json`)).json();
  await page.route(`${B}/catalog/series/mock-series.json`, (route) => route.fulfill(json({ metas: [...seriesCatalog.metas, BAD] })));
  await page.route(`${B}/meta/series/mock%3Abad.json`, (route) => route.fulfill(json({ meta: { ...BAD, videos: 'S01E01' } })));
  // Movie 1's full meta has a backdrop that its catalog entry lacks.
  const movie1 = (await (await fetch(`${B}/meta/movie/mock:movie1.json`)).json()).meta;
  await page.route(`${B}/meta/movie/mock%3Amovie1.json`, (route) => route.fulfill(json({ meta: { ...movie1, background: `${B}/backdrop.png` } })));
  let failCatalogs = false;
  await page.route(`${B}/catalog/movie/**`, (route) => (failCatalogs ? route.fulfill({ status: 500, body: 'down' }) : route.fallback()));

  const press = async (k, wait = 150) => { await page.keyboard.press(k); await page.waitForTimeout(wait); };
  const toasts = () => page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent));
  const clearToasts = () => page.evaluate(() => { document.getElementById('toast-root').innerHTML = ''; });
  const screenText = () => page.evaluate(() => document.querySelector('#screens .screen:not(.hidden)')?.textContent || '');
  const show = (name, params) => page.evaluate(([n, p]) => window.stremioTV.router.show(n, p), [name, params]);
  const push = (name, params) => page.evaluate(([n, p]) => window.stremioTV.router.push(n, p), [name, params]);
  const options = () => page.evaluate(() => [...document.querySelectorAll('.modal .list-item')].map((b) => ({
    label: b.querySelector('.li-title')?.textContent || '', selected: b.classList.contains('selected') })));
  const pick = (label) => page.locator('.modal .list-item', { hasText: label }).first().dispatchEvent('click');
  const modalTitle = () => page.evaluate(() => [...document.querySelectorAll('.modal .modal-title')].at(-1)?.textContent.trim() || '');
  const closeModals = async () => { while (await page.locator('.modal').count()) await press('Escape', 200); };
  const cardNames = () => page.evaluate(() => [...document.querySelectorAll('#screens .screen:not(.hidden) .meta-card')]
    .map((c) => c.querySelector('.card-title, .meta-title')?.textContent || c.textContent.trim()));
  const setStorage = (key, value) => page.evaluate(([k, v]) => localStorage.setItem(k, JSON.stringify(v)), [key, value]);
  const entry = (over) => ({ updatedAt: Date.now(), time: 50, duration: 1000, ...over });

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  // ---- Detail ----
  await push('detail', { type: 'movie', id: 'mock:nothing' });
  await check('detail: a title that cannot be loaded says so', (await screenText()).includes('Could not load this title.'));
  await setStorage('stv.library', { 'movie:mock:movie2': entry({ type: 'movie', id: 'mock:movie2', name: 'Mock Movie 2' }) });
  await push('detail', { type: 'movie', id: 'mock:movie2' });
  await page.waitForSelector('.screen:not(.hidden) .detail-title');
  await page.locator('.screen:not(.hidden) .btn', { hasText: 'Remove from Continue Watching' }).dispatchEvent('click');
  await check('detail: removing asks first', (await modalTitle()) === 'Remove watch progress for this title?');
  await pick('Remove');
  await page.waitForTimeout(400);
  await check('detail: Remove from Continue Watching clears the entry and redraws without the button',
    (await toasts()).includes('Removed.')
    && (await page.evaluate(() => JSON.parse(localStorage.getItem('stv.library') || '{}')))['movie:mock:movie2'] === undefined
    && !(await screenText()).includes('Remove from Continue Watching'));

  // ---- Discover: pickers ----
  await show('discover');
  await page.waitForSelector('.screen:not(.hidden) .meta-grid .meta-card');
  const [catalogBtn, genreBtn] = ['.selector-bar .btn:nth-child(1)', '.selector-bar .btn:nth-child(2)']
    .map((sel) => page.locator(`.screen:not(.hidden) ${sel}`));
  await catalogBtn.dispatchEvent('click');
  await check('discover: the catalog picker lists both catalogs', JSON.stringify((await options()).map((o) => o.label))
    === JSON.stringify(['Mock Movies · movie (Mock Addon)', 'Mock Series · series (Mock Addon)']) && (await options())[0].selected);
  await pick('Mock Series · series (Mock Addon)');
  await page.waitForFunction(() => document.querySelector('.screen:not(.hidden) .meta-grid')?.textContent.includes('Mock Series'));
  await check('discover: choosing a catalog shows it and hides the genre picker of a catalog without genres',
    (await cardNames()).length === 2 && (await genreBtn.evaluate((b) => b.style.display)) === 'none'
    && await page.evaluate(() => document.activeElement === document.querySelector('.screen:not(.hidden) .selector-bar .btn')));
  await catalogBtn.dispatchEvent('click');
  await pick('Mock Movies · movie (Mock Addon)');
  await page.waitForFunction(() => document.querySelectorAll('.screen:not(.hidden) .meta-grid .meta-card').length === 14);
  await genreBtn.dispatchEvent('click');
  await check('discover: the genre picker offers All genres and the catalog\'s genres',
    JSON.stringify((await options()).map((o) => o.label)) === JSON.stringify(['All genres', 'Action', 'Drama']));
  await pick('Drama');
  await page.waitForFunction(() => document.querySelectorAll('.screen:not(.hidden) .meta-grid .meta-card').length === 7);
  await check('discover: a genre filters the catalog', (await genreBtn.textContent()).includes('Drama')
    && (await cardNames()).every((n) => /Mock Movie (2|4|6|8|10|12|14)\b/.test(n)), JSON.stringify(await cardNames()));
  await genreBtn.dispatchEvent('click');
  await pick('Drama');
  await check('discover: choosing the same genre again changes nothing', (await cardNames()).length === 7);

  // Resuming a series whose episodes came in the wrong shape.
  await setStorage('stv.library', { 'series:mock:bad': entry({ type: 'series', id: 'mock:bad', name: 'Bad Series',
    videoId: 'mock:bad:1:1', videoLabel: 'S01E01 — Pilot', source: { url: `${B}/sample.webm`, title: 'Mock HD' } }) });
  await catalogBtn.dispatchEvent('click');
  await pick('Mock Series · series (Mock Addon)');
  await page.waitForFunction(() => document.querySelector('.screen:not(.hidden) .meta-grid')?.textContent.includes('Bad Series'));
  await page.evaluate(() => [...document.querySelectorAll('.screen:not(.hidden) .meta-card')].find((c) => c.textContent.includes('Bad Series')).focus());
  await clearToasts();
  await press('Enter', 600);
  await check('discover: a resumable title offers Resume', (await options())[0]?.label === 'Resume S01E01', JSON.stringify(await options()));
  await pick('Resume S01E01');
  await page.waitForTimeout(300);
  await check('discover: an error while starting playback is shown', (await toasts()).some((t) => /videos/.test(t)), (await toasts()).join(' | '));

  // A failing catalog.
  failCatalogs = true;
  await clearToasts();
  await show('discover');
  await page.waitForTimeout(500);
  await check('discover: a failing catalog shows the error and stops paging',
    (await toasts()).some((t) => t.startsWith('Catalog failed:')) && (await screenText()).includes('Nothing here.'), (await toasts()).join(' | '));
  failCatalogs = false;

  // ---- For You ----
  await page.evaluate(() => window.stremioTV.Profiles.setActive('guest'));
  await show('foryou');
  await check('for you: guest has no recommendations', (await screenText()).includes('Guest has no recommendations'));
  await page.evaluate(() => window.stremioTV.Profiles.setActive('main'));

  // ---- Home: Continue Watching and the hero ----
  await setStorage('stv.library', {
    'series:mock:bad': entry({ type: 'series', id: 'mock:bad', name: 'Bad Series', updatedAt: Date.now() + 1000,
      videoId: 'mock:bad:1:1', videoLabel: 'S01E01 — Pilot', source: { url: `${B}/sample.webm`, title: 'Mock HD' } }),
    'series:mock:series1': entry({ type: 'series', id: 'mock:series1', name: 'Mock Series', videoId: 'mock:series1:1:2', videoLabel: 'S01E02' }),
  });
  await clearToasts();
  await show('home');
  await page.waitForSelector('.screen:not(.hidden) .hero-content:not(.hidden)');
  const heroId = () => page.evaluate(() => document.querySelector('.screen:not(.hidden) .hero-content').dataset.id);
  await check('home: the hero describes the first Continue Watching title', (await heroId()) === 'mock:bad'
    && (await page.locator('.screen:not(.hidden) .hero-play').textContent()).includes('Resume S01E01'));
  await page.locator('.screen:not(.hidden) .hero-play').dispatchEvent('click');
  await page.waitForTimeout(300);
  await check('home: an error from hero Play is shown', (await toasts()).some((t) => /videos/.test(t)), (await toasts()).join(' | '));
  await clearToasts();
  await page.locator('.screen:not(.hidden) .hero-streams').dispatchEvent('click');
  await page.waitForTimeout(300);
  await check('home: an error from hero Other streams is shown', (await toasts()).some((t) => /videos/.test(t)), (await toasts()).join(' | '));
  await clearToasts();
  await page.evaluate(() => document.querySelector('.screen:not(.hidden) .meta-card').focus());
  await press('Enter', 500);
  await check('home: a Continue Watching card that fails to resume says so', (await toasts()).some((t) => t.startsWith('Could not resume:')), (await toasts()).join(' | '));
  const seriesBg = await page.waitForFunction(() => [...document.querySelectorAll('.screen:not(.hidden) .meta-card')]
    .find((c) => c.textContent.includes('Mock Series'))?.querySelector('.poster')?.dataset.bg || null, null, { timeout: 5000 })
    .then((h) => h.jsonValue()).catch(() => null);
  await check('home: a series card picks up its backdrop from the full meta', seriesBg === `${B}/backdrop.png`, String(seriesBg));

  // The hero over a movie and a series without progress.
  await setStorage('stv.library', {});
  await show('home');
  // The catalog rows arrive after the screen: focus the first title, as the remote would.
  await page.waitForSelector('.screen:not(.hidden) .meta-card');
  await page.locator('.screen:not(.hidden) .meta-card', { hasText: 'Mock Movie 1' }).first().focus();
  await page.waitForFunction(() => document.querySelector('.screen:not(.hidden) .hero-content:not(.hidden)')?.dataset.id === 'mock:movie1');
  await check('home: the backdrop swaps to the full meta\'s background', !!await page.waitForFunction(() =>
    [...document.querySelectorAll('.screen:not(.hidden) .hero-backdrop.on')].some((b) => b.style.backgroundImage.includes('backdrop.png')),
  null, { timeout: 5000 }).catch(() => null));
  await page.locator('.screen:not(.hidden) .hero-play').dispatchEvent('click');
  await page.waitForSelector('.modal .list-item', { timeout: 10000 });
  await check('home: hero Play on a movie finds its streams', (await modalTitle()).startsWith('Streams — Mock Movie 1'), await modalTitle());
  await closeModals();
  // The hero describes the first row only: put the series catalog first.
  await page.evaluate(([m, base]) => localStorage.setItem('stv.addons', JSON.stringify([
    { transportUrl: base + '/manifest.json', manifest: { ...m, catalogs: [...m.catalogs].reverse() } }])), [manifest, B]);
  await show('home');
  await page.waitForSelector('.screen:not(.hidden) .meta-card');
  await page.locator('.screen:not(.hidden) .meta-card', { hasText: 'Mock Series' }).first().focus();
  await page.waitForFunction(() => document.querySelector('.screen:not(.hidden) .hero-content')?.dataset.id === 'mock:series1');
  await page.locator('.screen:not(.hidden) .hero-play').dispatchEvent('click');
  await page.waitForSelector('.screen:not(.hidden) .detail-title');
  await check('home: hero Episodes on a series opens its page', (await page.locator('.screen:not(.hidden) .detail-title').textContent()).includes('Mock Series')
    || (await screenText()).includes('Mock Series'));

  // ---- Search ----
  await show('home');
  await page.waitForSelector('.screen:not(.hidden) .meta-card');
  await press('m', 900);
  await check('search: a letter typed anywhere opens Search with it, showing the empty history',
    (await screenText()).includes('Searches you make show up here.')
    && await page.evaluate(() => document.querySelector('.screen:not(.hidden).search-screen .osk-display')?.textContent.startsWith('m')));
  await press('o', 900);
  await check('search: typing goes on in the search keyboard and finds matches', await page.evaluate(() =>
    document.querySelector('.screen:not(.hidden) .osk-display').textContent.startsWith('mo'))
    && (await screenText()).includes('Top matches'));
  await press('z', 50);
  await press('q', 900);
  await check('search: a query without results says so', (await screenText()).includes('No results for “mozq”.'));
  await press('Backspace', 50);
  await press('Backspace', 50);
  await press('Backspace', 900);
  await check('search: a one-letter query shows the history again', (await screenText()).includes('Recent searches')
    && !(await screenText()).includes('Top matches'));
  await page.evaluate(() => { window.stremioTV.Storage.addSearchHistory('mock'); window.stremioTV.Storage.addSearchHistory('series'); });
  await show('search');
  await page.locator('.screen:not(.hidden) .search-clear').dispatchEvent('click');
  await check('search: Clear history empties it', (await screenText()).includes('Searches you make show up here.')
    && (await page.evaluate(() => window.stremioTV.Storage.getSearchHistory().length)) === 0
    && await page.evaluate(() => document.activeElement.classList.contains('osk-key')));

  // ---- Home Assistant screen and Settings with the shell's link ----
  await show('homeassistant');
  await page.locator('[data-ha="port"]').dispatchEvent('click');
  await page.waitForSelector('.modal .osk-display');
  for (let i = 0; i < 6; i++) await press('Backspace', 30);
  await page.keyboard.type('70000');
  await clearToasts();
  await page.locator('.modal .osk-key', { hasText: /^Done$/ }).dispatchEvent('click');
  await page.waitForTimeout(200);
  await check('home assistant: a port outside 1–65535 is refused and nothing is stored',
    (await toasts()).includes('The port is a number from 1 to 65535')
    && (await page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings')).haPort)) === undefined);
  await page.locator('[data-ha="phone"]').dispatchEvent('click');
  await page.waitForSelector('.modal.ha-setup');
  await page.evaluate(() => window.__fakeHA.phone({ phase: 'expired' }));
  await check('home assistant: phone setup expiry is shown', await page.evaluate(() =>
    document.querySelector('.ha-setup-state').textContent === 'The setup page has closed. Open it again to retry.'
    && document.querySelector('.ha-setup .btn-row .btn').textContent === 'Close'));
  await closeModals();
  // Each screen listens to the link's status while it is shown, and stops at the first
  // status after it is gone.
  const listeners = () => page.evaluate(() => window.__fakeHA.statusListeners());
  const status = (state) => page.evaluate((st) => window.__fakeHA.statusEvent({ state: st, error: '' }), state);
  await show('home');
  await status('off');
  const base = await listeners();
  await show('homeassistant');
  await status('connecting');
  const onHa = await listeners();
  await show('settings');
  await status('connecting');
  const onSettings = await listeners();
  await show('home');
  await status('off');
  await check('home assistant and settings: status listeners detach once their screen is gone',
    onHa === base + 1 && onSettings === base + 1 && (await listeners()) === base,
    `home ${base}, HA screen ${onHa}, settings ${onSettings}, home again ${await listeners()}`);

  // ---- Nothing to browse or search ----
  await page.evaluate(([m, base]) => localStorage.setItem('stv.addons', JSON.stringify([
    { transportUrl: base + '/manifest.json', manifest: { ...m, catalogs: [] } }])), [manifest, B]);
  await show('discover');
  await check('discover: no browsable catalogs', (await screenText()).includes('No browsable catalogs.'));
  await show('home');
  await check('home: no catalogs and nothing watched shows the hint', (await screenText()).includes('No catalogs yet.'));
  await show('search');
  await press('m', 50);
  await press('o', 900);
  await check('search: no search-capable add-on', (await screenText()).includes('No search-capable addons installed.'));

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
