// Settings → Cast & more in headless Chromium, driven with remote keys:
// reach the row, change every option, persistence across a reload, the Off
// state, the TMDB key and Back.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8092;

flow('Settings → Cast & more', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base, aioUrl]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    // The second add-on only names an AIOStreams account; it serves nothing.
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m },
      { transportUrl: aioUrl, manifest: { id: 'mock.aio', name: 'Mock AIO', version: '1.0.0', resources: [], types: [], catalogs: [] } }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [manifest, mockAddon.BASE, mockAddon.AIO_ADDON_URL]);
  await page.route(/^https:\/\/[^/]*strem\.io\//, (route) => route.fulfill({ status: 404, body: '' }));

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  const press = async (key) => { await page.keyboard.press(key); await page.waitForTimeout(120); };
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings') || '{}'));
  const focusedCast = () => page.evaluate(() => document.activeElement?.dataset?.cast || document.activeElement?.dataset?.setting || '');
  const sub = (title) => page.locator('.screen:not(.hidden) .setting-item', { hasText: title }).first().locator('.li-sub').textContent();
  const pillText = (title) => page.locator('.screen:not(.hidden) .setting-item', { hasText: title }).first().locator('.toggle-pill').textContent();
  const title = () => page.evaluate(() => document.querySelector('.screen:not(.hidden) .screen-title')?.textContent || '');
  const pressUntil = async (key, want) => {
    for (let i = 0; i < 40 && (await focusedCast()) !== want; i++) await press(key);
    return (await focusedCast()) === want;
  };
  // Open the picker on the focused row and choose an option by walking to it.
  const choose = async (label) => {
    await press('Enter');
    const onOption = async () => (await page.evaluate(() => document.activeElement?.textContent || '')).startsWith(label);
    for (let i = 0; i < 4 && !(await onOption()); i++) await press('ArrowDown');
    for (let i = 0; i < 4 && !(await onOption()); i++) await press('ArrowUp');
    await press('Enter');
  };
  const typeKey = async (text) => {
    await page.waitForSelector('.osk-rows', { timeout: 5000 });
    await page.keyboard.type(text, { delay: 5 });
    await page.locator('.osk-key', { hasText: /^Done$/ }).dispatchEvent('click');
    await page.waitForTimeout(300);
  };

  // ---- reach it from Settings ----
  await page.evaluate(() => window.stremioTV.router.show('settings'));
  await page.waitForTimeout(300);
  const labels = await page.locator('.setting-item .li-title').allTextContents();
  await check('Cast & more follows Trailer previews in Settings',
    labels.indexOf('Cast & more') === labels.indexOf('Trailer previews') + 1, labels.join('|'));
  await check('the Settings row summarises the default state',
    (await sub('Cast & more')) === 'On · at start and on pause · 5 seconds', await sub('Cast & more'));
  await check('Down reaches the Cast & more row', await pressUntil('ArrowDown', 'cast-more'));
  await press('Enter');
  await check('OK opens the Cast & more screen', (await title()) === 'Cast & more', await title());
  await check('the first row has focus', (await focusedCast()) === 'enabled');
  await check('the attribution line is shown',
    (await page.locator('.screen:not(.hidden)').textContent()).includes('This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.'));

  // ---- every option by key press ----
  await check('defaults show on screen', (await pillText('Cast & more')) === 'On'
    && (await sub('Show automatically')) === 'At start and on pause'
    && (await sub('Preview duration')) === '5 seconds'
    && (await sub('Preview side')).startsWith('Left.')
    && (await sub('TMDB API key')).startsWith('Not set.'));

  await pressUntil('ArrowDown', 'auto');
  await choose('At start only');
  await check('automatic display: start only', (await stored()).castAuto === 'start' && (await sub('Show automatically')) === 'At start only');
  await check('focus stays on the row just changed', (await focusedCast()) === 'auto');
  await choose('On pause only');
  await check('automatic display: pause only', (await stored()).castAuto === 'pause');
  await choose('Only from the Cast');
  await check('automatic display: manual', (await stored()).castAuto === 'manual');
  await press('Enter');
  await press('Escape');
  await check('backing out of a picker changes nothing', (await stored()).castAuto === 'manual');

  await pressUntil('ArrowDown', 'seconds');
  await choose('8 seconds');
  await check('duration 8 seconds', (await stored()).castSeconds === 8 && (await sub('Preview duration')) === '8 seconds');
  await choose('3 seconds');
  await check('duration 3 seconds', (await stored()).castSeconds === 3);

  await pressUntil('ArrowDown', 'side');
  await choose('Right');
  await check('preview side right', (await stored()).castSide === 'right'
    && (await sub('Preview side')).includes('always opens on the left'));

  for (const [key, name] of [['castMovies', 'Movies'], ['castSeries', 'Series'], ['castTrivia', 'Trivia'], ['castMusic', 'Music'], ['castCrew', 'Crew']]) {
    await pressUntil('ArrowDown', key);
    await press('Enter');
    await check(`${name} toggles off`, (await stored())[key] === false && (await pillText(name)) === 'Off' && (await focusedCast()) === key);
  }
  await pressUntil('ArrowUp', 'castSeries');
  await press('Enter');
  await check('Series toggles back on', (await stored()).castSeries === true && (await pillText('Series')) === 'On');

  // ---- TMDB key ----
  await pressUntil('ArrowDown', 'tmdb');
  await press('Enter');
  await typeKey('abcd1234efgh');
  const maskedSub = await sub('TMDB API key');
  await check('the TMDB key is stored and shown masked',
    (await stored()).castTmdbKey === 'abcd1234efgh' && maskedSub.startsWith('Set (ends in efgh).') && !maskedSub.includes('abcd1234'), maskedSub);
  await press('Enter');
  await page.waitForSelector('.osk-rows');
  await press('Escape');
  await check('backing out of the keyboard keeps the key', (await stored()).castTmdbKey === 'abcd1234efgh');
  await press('Enter');
  await page.waitForSelector('.osk-rows');
  for (let i = 0; i < 12; i++) await page.keyboard.press('Backspace');
  await page.locator('.osk-key', { hasText: /^Done$/ }).dispatchEvent('click');
  await page.waitForTimeout(300);
  await check('an empty entry clears the TMDB key', (await stored()).castTmdbKey === '' && (await sub('TMDB API key')).startsWith('Not set.'));

  // ---- proxy for TMDB requests ----
  const has = (name) => page.locator(`.screen:not(.hidden) [data-cast="${name}"]`).count();
  await pressUntil('ArrowDown', 'proxy');
  await check('TMDB requests go directly by default, with no proxy rows',
    (await sub('Send TMDB requests')).startsWith('Directly.') && (await has('proxy-url')) + (await has('proxy-user')) + (await has('proxy-password')) === 0,
    await sub('Send TMDB requests'));
  await choose('MediaFlow proxy');
  await check('picking MediaFlow shows its address and password rows, and says what is missing',
    (await stored()).castProxy === 'mediaflow' && (await has('proxy-url')) === 1 && (await has('proxy-password')) === 1 && (await has('proxy-user')) === 0
    && (await sub('Send TMDB requests')).includes('needs an address and a password')
    && (await sub('Send TMDB requests')).includes('nothing is asked of TMDB') && (await focusedCast()) === 'proxy',
    await sub('Send TMDB requests'));
  await pressUntil('ArrowDown', 'proxy-url');
  await press('Enter');
  await typeKey('mf.example');
  await check('the proxy address is stored and shown',
    (await stored()).castProxyUrl === 'mf.example' && (await sub('Proxy address')).startsWith('https://mf.example.'), await sub('Proxy address'));
  await pressUntil('ArrowDown', 'proxy-password');
  await press('Enter');
  await typeKey('hunter2pw');
  await check('the proxy password is stored and never shown',
    (await stored()).castProxyPassword === 'hunter2pw' && (await sub('Proxy password')).startsWith('Set.')
    && !(await page.locator('.screen:not(.hidden)').textContent()).includes('hunter2pw'), await sub('Proxy password'));
  await check('a complete proxy reads as in use',
    (await sub('Send TMDB requests')) === 'MediaFlow proxy. TMDB sees the proxy’s address, not this device’s.', await sub('Send TMDB requests'));
  await press('Enter');
  await page.waitForSelector('.osk-rows');
  await check('the keyboard opens empty for the password',
    !(await page.locator('.osk-display').textContent()).includes('hunter2pw'));
  await press('Escape');
  await check('backing out of the keyboard keeps the password', (await stored()).castProxyPassword === 'hunter2pw');
  await pressUntil('ArrowUp', 'proxy');
  await choose('AIOStreams proxy');
  await check('AIOStreams also asks for a user',
    (await stored()).castProxy === 'aiostreams' && (await has('proxy-user')) === 1
    && (await sub('Send TMDB requests')).includes('needs an address, a user and a password'), await sub('Send TMDB requests'));
  await pressUntil('ArrowDown', 'proxy-user');
  await press('Enter');
  await typeKey('admin');
  await check('the proxy user is stored and the proxy is complete',
    (await stored()).castProxyUser === 'admin' && (await sub('Proxy user')).startsWith('admin.')
    && (await sub('Send TMDB requests')).startsWith('AIOStreams proxy. TMDB sees the proxy'), await sub('Send TMDB requests'));
  await pressUntil('ArrowUp', 'proxy');
  await choose('Directly');
  await check('back to direct: the proxy rows leave and what was typed is kept',
    (await stored()).castProxy === 'off' && (await stored()).castProxyUrl === 'mf.example'
    && (await has('proxy-url')) + (await has('proxy-user')) + (await has('proxy-password')) === 0 && (await focusedCast()) === 'proxy');

  // ---- Get from AIOStreams ----
  // In the app the shell asks, free of CORS; here the page asks, so the stand-in's
  // answers are passed on with the headers a browser needs.
  const aio = { down: false, asked: 0 };
  await page.route('**/api/v1/user', async (route) => {
    const req = route.request();
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    aio.asked++;
    if (aio.down) return route.abort();
    const r = await fetch(req.url(), { headers: { authorization: (await req.headerValue('authorization')) || '' } });
    return route.fulfill({ status: r.status, headers: cors, contentType: 'application/json', body: await r.text() });
  });
  const aioSub = () => sub('Get from AIOStreams');
  const aioSays = (start) => page.waitForFunction((s) => document.querySelector('.screen:not(.hidden) [data-cast="aio"] .li-sub')?.textContent.startsWith(s), start, { timeout: 5000 }).then(() => true, () => false);
  await pressUntil('ArrowUp', 'aio');
  await check('the AIOStreams row names the installed configuration',
    (await aioSub()) === 'Fills in the TMDB key and the proxy from your Mock AIO configuration. Asks for its password, which is not kept.', await aioSub());
  await press('Enter');
  await page.waitForSelector('.osk-rows');
  await press('Escape');
  await check('backing out of the password asks nothing', aio.asked === 0 && (await aioSub()).startsWith('Fills in'));
  await press('Enter');
  await typeKey('wrong-pw');
  await check('a wrong password is reported and changes nothing',
    (await aioSays('AIOStreams did not accept that password.')) && (await stored()).castTmdbKey === '' && (await stored()).castProxy === 'off' && (await focusedCast()) === 'aio', await aioSub());
  aio.down = true;
  await press('Enter');
  await typeKey('any-pw');
  await check('no answer is reported', await aioSays('AIOStreams did not answer.'), await aioSub());
  aio.down = false;
  await press('Enter');
  await typeKey(mockAddon.AIO_ACCOUNT.password);
  await check('the right password fills in the key and the proxy', await aioSays('Filled in the TMDB key and the AIOStreams proxy.'), await aioSub());
  const filled = await stored();
  await check('the settings hold what the account has',
    filled.castTmdbKey === mockAddon.AIO_SETTINGS.tmdbApiKey && filled.castProxy === 'aiostreams' && filled.castProxyUrl === mockAddon.BASE
    && filled.castProxyUser === 'mock-admin' && filled.castProxyPassword === 'mock-admin-pw', JSON.stringify(filled).replace(/"cast(Auto|Seconds|Side|Movies|Series|Trivia|Music|Crew)":[^,]+,/g, ''));
  await check('the rows below show it, and focus stays put',
    (await sub('TMDB API key')).startsWith('Set (ends in cdef).') && (await sub('Send TMDB requests')).startsWith('AIOStreams proxy. TMDB sees the proxy')
    && (await has('proxy-url')) + (await has('proxy-user')) + (await has('proxy-password')) === 3 && (await focusedCast()) === 'aio');
  await check('the account password is kept nowhere',
    !(await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.body.textContent)).includes(mockAddon.AIO_ACCOUNT.password));
  // Without an AIOStreams add-on the row says so and asks nothing.
  const asked = aio.asked;
  await page.evaluate(() => localStorage.setItem('stv.addons', JSON.stringify(JSON.parse(localStorage.getItem('stv.addons')).slice(0, 1))));
  await press('Enter');
  await check('without an AIOStreams add-on the row says what is needed',
    (await aioSub()) === 'Needs an AIOStreams add-on: install yours first.' && (await page.locator('.osk-rows').count()) === 0 && aio.asked === asked, await aioSub());

  await saveJsCoverage(); // the counts of a document go away with it
  await page.reload();
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  await page.evaluate(() => window.stremioTV.router.show('settings'));
  await page.waitForTimeout(300);
  await pressUntil('ArrowDown', 'cast-more');
  await check('the Settings row shows the saved state after a reload',
    (await sub('Cast & more')) === 'On · only from the cast & more button · 3 seconds', await sub('Cast & more'));
  await press('Enter');
  await check('saved values show after a reload', (await sub('Show automatically')) === 'Only from the Cast & more button'
    && (await sub('Preview duration')) === '3 seconds'
    && (await sub('Preview side')).startsWith('Right.')
    && (await pillText('Movies')) === 'Off' && (await pillText('Series')) === 'On');

  // ---- Off ----
  await press('Enter');
  await check('Off is stored and the other rows leave the screen',
    (await stored()).castEnabled === false && (await pillText('Cast & more')) === 'Off'
    && (await page.locator('.screen:not(.hidden) .setting-item').count()) === 1
    && (await focusedCast()) === 'enabled'
    && (await sub('Cast & more')).startsWith('Off:'));
  await check('the attribution stays when Off', (await page.locator('.screen:not(.hidden)').textContent()).includes('TMDB'));
  await press('Escape');
  await check('Back returns to Settings, which says Off',
    (await title()) === 'Settings' && (await sub('Cast & more')) === 'Off' && (await focusedCast()) === 'cast-more',
    `${await title()} / ${await sub('Cast & more')} / ${await focusedCast()}`);
  await press('Enter');
  await press('Enter');
  await check('On again brings the rows back with their values',
    (await page.locator('.screen:not(.hidden) .setting-item').count()) === 15 && (await sub('Preview duration')) === '3 seconds');

  await check('no page errors', pageErrors.length === 0, pageErrors.join('; '));
  await saveJsCoverage();
});
