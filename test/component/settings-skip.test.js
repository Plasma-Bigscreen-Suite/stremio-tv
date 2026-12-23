// Settings → Skip intro and credits in headless Chromium, driven with remote
// keys: reach the row, the on/off switch, each source, the AIOStreams sign-in,
// persistence across a reload and Back.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8104;

flow('Settings → Skip intro and credits', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [manifest, mockAddon.BASE]);
  await page.route(/^https:\/\/[^/]*strem\.io\//, (route) => route.fulfill({ status: 404, body: '' }));

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  const press = async (key) => { await page.keyboard.press(key); await page.waitForTimeout(120); };
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings') || '{}'));
  const focused = () => page.evaluate(() => document.activeElement?.dataset?.skip || document.activeElement?.dataset?.setting || '');
  const row = (title) => page.locator('.screen:not(.hidden) .setting-item', { hasText: title }).first();
  const sub = (title) => row(title).locator('.li-sub').textContent();
  const rows = () => page.evaluate(() => [...document.querySelectorAll('.screen:not(.hidden) .setting-item')].map((n) => n.dataset.skip));
  const title = () => page.evaluate(() => document.querySelector('.screen:not(.hidden) .screen-title')?.textContent || '');
  const screenText = () => page.locator('.screen:not(.hidden)').textContent();
  const pressUntil = async (key, want) => {
    for (let i = 0; i < 40 && (await focused()) !== want; i++) await press(key);
    return (await focused()) === want;
  };
  const choose = async (label) => {
    await press('Enter');
    const onOption = async () => (await page.evaluate(() => document.activeElement?.textContent || '')).startsWith(label);
    for (let i = 0; i < 4 && !(await onOption()); i++) await press('ArrowDown');
    for (let i = 0; i < 4 && !(await onOption()); i++) await press('ArrowUp');
    await press('Enter');
  };
  const type = async (text) => {
    await page.waitForSelector('.osk-rows', { timeout: 5000 });
    await page.keyboard.type(text, { delay: 5 });
    await page.locator('.osk-key', { hasText: /^Done$/ }).dispatchEvent('click');
    await page.waitForTimeout(300);
  };
  const toSkipRow = async () => {
    await page.evaluate(() => window.stremioTV.router.show('settings'));
    await page.waitForTimeout(300);
    return pressUntil('ArrowDown', 'skip');
  };

  // ---- reach it from Settings ----
  await page.evaluate(() => window.stremioTV.router.show('settings'));
  await page.waitForTimeout(300);
  const labels = await page.locator('.setting-item .li-title').allTextContents();
  await check('Skip intro and credits follows Cast & more in Settings',
    labels.indexOf('Skip intro and credits') === labels.indexOf('Cast & more') + 1, labels.join('|'));
  await check('the Settings row summarises the default state', (await sub('Skip intro and credits')) === 'On · IntroDB', await sub('Skip intro and credits'));
  await check('Down reaches the row', await pressUntil('ArrowDown', 'skip'));
  await press('Enter');
  await check('OK opens the screen', (await title()) === 'Skip intro and credits', await title());
  await check('the first row has focus', (await focused()) === 'enabled');
  await check('the screen says what is sent', (await screenText()).includes('the title\'s IMDb id with its season and episode number is sent to the service you pick; nothing else is.'));
  await check('by default: on, IntroDB, no AIOStreams rows', JSON.stringify(await rows()) === JSON.stringify(['enabled', 'source'])
    && (await row('Skip button').locator('.toggle-pill').textContent()) === 'On' && (await sub('Find segments with')).startsWith('IntroDB'), JSON.stringify(await rows()));

  // ---- on / off ----
  await press('Enter');
  await check('Off is stored and the source row leaves the screen', (await stored()).skipEnabled === false
    && JSON.stringify(await rows()) === JSON.stringify(['enabled']) && (await sub('Skip button')).startsWith('Off:') && (await focused()) === 'enabled');
  await press('Enter');
  await check('On again brings it back', (await stored()).skipEnabled === true && (await rows()).includes('source'));

  // ---- sources ----
  await pressUntil('ArrowDown', 'source');
  await choose('File chapters only');
  await check('file chapters only', (await stored()).skipSource === 'chapters' && (await sub('Find segments with')).startsWith('File chapters only')
    && (await focused()) === 'source' && (await rows()).length === 2, await sub('Find segments with'));
  await press('Enter');
  await press('Escape');
  await check('backing out of the picker changes nothing', (await stored()).skipSource === 'chapters');
  await choose('My AIOStreams');
  await check('AIOStreams brings its three rows', (await stored()).skipSource === 'aiostreams'
    && JSON.stringify(await rows()) === JSON.stringify(['enabled', 'source', 'aio-url', 'aio-user', 'aio-password']), JSON.stringify(await rows()));
  await check('nothing is set yet, and the source row says so', (await sub('AIOStreams address')) === 'Not set' && (await sub('Configuration UUID or alias')) === 'Not set'
    && (await sub('Configuration password')) === 'Not set' && (await sub('Find segments with')).includes('needs its address'), await sub('Find segments with'));

  // ---- the AIOStreams sign-in ----
  await pressUntil('ArrowDown', 'aio-url');
  await press('Enter');
  await type('aio.example.com/jellyfin/');
  await check('the address is stored without /jellyfin, with a scheme', (await stored()).skipAioUrl === 'https://aio.example.com' && (await sub('AIOStreams address')) === 'https://aio.example.com',
    (await stored()).skipAioUrl);
  await pressUntil('ArrowDown', 'aio-user');
  await press('Enter');
  await type(' my-config ');
  await check('the user is stored trimmed', (await stored()).skipAioUser === 'my-config' && (await sub('Configuration UUID or alias')) === 'my-config');
  await pressUntil('ArrowDown', 'aio-password');
  await press('Enter');
  await type('hunter2secret');
  await check('the password is stored and never shown', (await stored()).skipAioPassword === 'hunter2secret'
    && (await sub('Configuration password')) === 'Set' && !(await screenText()).includes('hunter2'));
  await check('with all three set the source row is content', !(await sub('Find segments with')).includes('needs'), await sub('Find segments with'));
  await press('Enter');
  await page.waitForSelector('.osk-rows');
  await check('the keyboard does not start from the saved password', !(await page.locator('.modal').last().textContent()).includes('hunter2'));
  await press('Escape');
  await check('backing out of the keyboard keeps the password', (await stored()).skipAioPassword === 'hunter2secret');
  await pressUntil('ArrowUp', 'aio-url');
  await press('Enter');
  await page.waitForSelector('.osk-rows');
  for (let i = 0; i < 30; i++) await page.keyboard.press('Backspace');
  await page.locator('.osk-key', { hasText: /^Done$/ }).dispatchEvent('click');
  await page.waitForTimeout(300);
  await check('an empty address clears it', (await stored()).skipAioUrl === '' && (await sub('AIOStreams address')) === 'Not set');
  await press('Enter');
  await type('http://10.0.0.5:3000');
  await check('a plain http address on the home network is kept as typed', (await stored()).skipAioUrl === 'http://10.0.0.5:3000');

  // ---- persistence across a reload ----
  await saveJsCoverage();
  await page.reload();
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  await toSkipRow();
  await check('the Settings row shows the saved state after a reload', (await sub('Skip intro and credits')) === 'On · AIOStreams', await sub('Skip intro and credits'));
  await press('Enter');
  await check('saved values show after a reload', (await sub('AIOStreams address')) === 'http://10.0.0.5:3000'
    && (await sub('Configuration UUID or alias')) === 'my-config' && (await sub('Configuration password')) === 'Set');

  // ---- back to IntroDB; Back ----
  await pressUntil('ArrowDown', 'source');
  await choose('IntroDB');
  await check('IntroDB again: the AIOStreams rows leave, their values stay stored', (await rows()).length === 2
    && (await stored()).skipSource === 'introdb' && (await stored()).skipAioUser === 'my-config');
  await pressUntil('ArrowUp', 'enabled');
  await press('Enter');
  await press('Escape');
  await check('Back returns to Settings, which says Off', (await title()) === 'Settings' && (await sub('Skip intro and credits')) === 'Off' && (await focused()) === 'skip',
    `${await title()} / ${await sub('Skip intro and credits')} / ${await focused()}`);

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
