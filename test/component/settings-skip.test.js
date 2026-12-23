// Settings → Skip intro and credits in headless Chromium, driven with remote
// keys: reach the row, the on/off switch, each source, persistence across a
// reload and Back.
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
  await check('by default: on, with IntroDB', JSON.stringify(await rows()) === JSON.stringify(['enabled', 'source'])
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
  await check('the picker offers IntroDB and file chapters, nothing else', await (async () => {
    await press('Enter');
    const options = await page.locator('.modal .list-item .li-title').allTextContents();
    await press('Escape');
    return options.join('|') === 'IntroDB|File chapters only';
  })());

  // ---- persistence across a reload ----
  await saveJsCoverage();
  await page.reload();
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  await toSkipRow();
  await check('the Settings row shows the saved state after a reload', (await sub('Skip intro and credits')) === 'On · file chapters only', await sub('Skip intro and credits'));
  await press('Enter');
  await check('the saved source shows after a reload', (await sub('Find segments with')).startsWith('File chapters only'));

  // A source this version does not know (left by another version) reads as IntroDB.
  await page.evaluate(() => window.stremioTV.Storage.setSettings({ skipSource: 'aiostreams' }));
  await toSkipRow();
  await check('an unknown stored source is shown as IntroDB', (await sub('Skip intro and credits')) === 'On · IntroDB');
  await press('Enter');

  // ---- back to IntroDB; Back ----
  await pressUntil('ArrowDown', 'source');
  await choose('IntroDB');
  await check('IntroDB again', (await rows()).length === 2 && (await stored()).skipSource === 'introdb');
  await pressUntil('ArrowUp', 'enabled');
  await press('Enter');
  await press('Escape');
  await check('Back returns to Settings, which says Off', (await title()) === 'Settings' && (await sub('Skip intro and credits')) === 'Off' && (await focused()) === 'skip',
    `${await title()} / ${await sub('Skip intro and credits')} / ${await focused()}`);

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
