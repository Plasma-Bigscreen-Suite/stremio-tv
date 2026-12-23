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

  // ---- persistence across a reload ----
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
    (await page.locator('.screen:not(.hidden) .setting-item').count()) === 10 && (await sub('Preview duration')) === '3 seconds');

  await check('no page errors', pageErrors.length === 0, pageErrors.join('; '));
  await saveJsCoverage();
});
