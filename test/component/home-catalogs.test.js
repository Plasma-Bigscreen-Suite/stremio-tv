// Settings → Home catalogs in headless Chromium: the eight-row default, turning
// rows on and off, moving them, the guard against an empty Home, genre rows
// following the catalog they query, and a stored choice that names an addon
// which is no longer installed.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8093;
const B = mockAddon.BASE;
const ADDON = 'org.stremiotv.mock';
const SOURCE = 'cat-1'; // the catalog the genre rows query

flow('home catalogs: choose and order the rows on Home', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  const manifest = await (await fetch(`${B}/manifest.json`)).json();
  const catalogs = Array.from({ length: 10 }, (_, i) => ({ type: 'movie', id: `cat-${i + 1}`, name: `Mock Catalog ${i + 1}` }));
  catalogs[0].extra = [{ name: 'genre', options: ['Drama', 'Action'] }];
  await page.addInitScript(([m, base, cats]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: { ...m, catalogs: cats } }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [manifest, B, catalogs]);

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  const show = (name) => page.evaluate((n) => window.stremioTV.router.show(n), name);
  const rowTitles = () => page.evaluate(() => [...document.querySelectorAll('#screens .screen:not(.hidden) .row-section h2.row-title')]
    .map((h) => h.firstChild.textContent.trim()));
  const settings = () => page.evaluate(() => window.stremioTV.Storage.getSettings());
  const toasts = () => page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent));
  const catalogKey = (id) => `catalog:${ADDON}:movie:${id}`;
  const sourceKey = catalogKey(SOURCE);
  const genreKey = (genre) => `genre:${encodeURIComponent(sourceKey)}:${encodeURIComponent(genre)}`;
  const main = (key) => page.locator(`.screen:not(.hidden) .home-row-main[data-key="${key}"]`);
  const builtinMain = () => main('builtin:continue-watching');
  const catalogMain = (id) => main(catalogKey(id));
  const genreMain = (genre) => main(genreKey(genre));
  const pill = (loc) => loc.locator('.toggle-pill').textContent();
  const focused = () => page.evaluate(() => ({
    key: document.activeElement?.dataset?.key || '',
    title: document.activeElement?.getAttribute('title') || '',
  }));
  const chosen = async () => (await settings()).homeRows;
  const openCatalogs = async () => {
    await show('settings');
    await page.locator('[data-setting="home-catalogs"]').dispatchEvent('click');
    await page.waitForSelector('.screen:not(.hidden) .home-catalog-list');
  };
  const click = async (loc) => {
    await loc.dispatchEvent('click');
    await page.waitForTimeout(120);
  };
  const press = async (key) => { await page.keyboard.press(key); await page.waitForTimeout(120); };

  // ---- The default: no choice made ----
  await check('home: with no choice the first eight catalogs and the genre rows show',
    JSON.stringify(await rowTitles()) === JSON.stringify([
      ...catalogs.slice(0, 8).map((c) => c.name), 'Drama', 'Action',
    ]), JSON.stringify(await rowTitles()));

  await show('settings');
  await check('settings: Home catalogs is offered',
    (await page.locator('[data-setting="home-catalogs"] .li-sub').textContent()) === 'Choose which rows appear on Home and in what order.');
  await openCatalogs();
  await check('home catalogs: the intro says how many rows are on',
    (await page.locator('.screen:not(.hidden) .screen-intro').textContent()).endsWith('11 of 13 rows on Home.'));
  const listed = () => page.evaluate(() => [...document.querySelectorAll('.home-catalog-list .li-title')].map((n) => n.textContent));
  await check('home catalogs: the rows on Home come first, then the hidden ones',
    JSON.stringify(await listed()) === JSON.stringify([
      'Continue Watching', ...catalogs.slice(0, 8).map((c) => c.name), 'Drama', 'Action',
      'Mock Catalog 9', 'Mock Catalog 10',
    ]), JSON.stringify(await listed()));
  await check('home catalogs: the default eleven are on and the rest off',
    (await pill(builtinMain())) === 'On'
    && (await pill(catalogMain('cat-8'))) === 'On'
    && (await pill(catalogMain('cat-9'))) === 'Off'
    && (await pill(catalogMain('cat-10'))) === 'Off'
    && (await pill(genreMain('Drama'))) === 'On'
    && (await pill(genreMain('Action'))) === 'On');

  // ---- The remote: the arrows keep focus, even at the ends ----
  await check('home catalogs: focus starts on the first row', (await focused()).key === 'builtin:continue-watching', JSON.stringify(await focused()));
  await press('ArrowDown');
  await check('home catalogs: Down goes to the next row', (await focused()).key === catalogKey('cat-1'), JSON.stringify(await focused()));
  await press('ArrowRight');
  await check('home catalogs: Right reaches the move buttons', (await focused()).title === 'Move up', JSON.stringify(await focused()));
  await press('Enter');
  await check('home catalogs: at the top the focus moves to the other arrow',
    (await chosen())[0] === catalogKey('cat-1') && (await focused()).title === 'Move down',
    `${JSON.stringify(await chosen())} ${JSON.stringify(await focused())}`);
  await press('Enter');
  await check('home catalogs: moving down keeps focus on the pressed arrow',
    (await chosen())[1] === catalogKey('cat-1') && (await focused()).title === 'Move down',
    `${JSON.stringify(await chosen())} ${JSON.stringify(await focused())}`);

  // ---- Toggling a row moves focus to the next row, not to the far end ----
  await click(catalogMain('cat-2'));
  await check('home catalogs: turning a row off focuses the next row',
    (await pill(catalogMain('cat-2'))) === 'Off'
    && (await focused()).key === catalogKey('cat-3')
    && !(await chosen()).includes(catalogKey('cat-2')),
    `${JSON.stringify(await focused())} ${JSON.stringify(await chosen())}`);
  await click(catalogMain('cat-3'));
  await check('home catalogs: the next row is focused again',
    (await pill(catalogMain('cat-3'))) === 'Off' && (await focused()).key === catalogKey('cat-4'),
    JSON.stringify(await focused()));

  await click(catalogMain('cat-9'));
  await check('home catalogs: turning a row on focuses the row after it',
    (await pill(catalogMain('cat-9'))) === 'On'
    && (await focused()).key === catalogKey('cat-10')
    && (await chosen()).at(-1) === catalogKey('cat-9'),
    `${JSON.stringify(await focused())} ${JSON.stringify(await chosen())}`);
  await show('home');
  await page.waitForSelector('.screen:not(.hidden) .meta-card');
  await check('home: the rows follow the choice',
    JSON.stringify(await rowTitles()) === JSON.stringify([
      'Mock Catalog 1', 'Mock Catalog 4', 'Mock Catalog 5', 'Mock Catalog 6', 'Mock Catalog 7',
      'Mock Catalog 8', 'Drama', 'Action', 'Mock Catalog 9',
    ]), JSON.stringify(await rowTitles()));

  // ---- Genre rows belong to their catalog ----
  await openCatalogs();
  await click(catalogMain('cat-1'));
  await check('home catalogs: turning the genre catalog off takes its genre rows with it',
    (await pill(catalogMain('cat-1'))) === 'Off'
    && (await pill(genreMain('Drama'))) === 'Off'
    && (await pill(genreMain('Action'))) === 'Off'
    && !(await chosen()).some((key) => key.startsWith('genre:')),
    JSON.stringify(await chosen()));
  await show('home');
  await page.waitForSelector('.screen:not(.hidden) .meta-card');
  await check('home: the genre rows are gone with their catalog',
    !(await rowTitles()).includes('Drama') && !(await rowTitles()).includes('Action'),
    JSON.stringify(await rowTitles()));

  await openCatalogs();
  await click(genreMain('Drama'));
  await check('home catalogs: a genre row cannot come back while its catalog is off',
    (await toasts()).includes(`Turn on ${catalogs[0].name} first`)
    && (await pill(genreMain('Drama'))) === 'Off',
    (await toasts()).join(' | '));
  await click(catalogMain('cat-1'));
  await check('home catalogs: turning the catalog back on focuses the next row',
    (await pill(catalogMain('cat-1'))) === 'On' && (await focused()).key === catalogKey('cat-2'),
    JSON.stringify(await focused()));
  await click(genreMain('Drama'));
  await check('home catalogs: the genre row can be turned on once its catalog is back',
    (await pill(genreMain('Drama'))) === 'On' && (await chosen()).includes(genreKey('Drama')),
    JSON.stringify(await chosen()));
  await show('home');
  await page.waitForSelector('.screen:not(.hidden) .meta-card');
  await check('home: the chosen genre row is back', (await rowTitles()).includes('Drama'), JSON.stringify(await rowTitles()));

  // ---- At least one row stays on ----
  await page.evaluate(() => window.stremioTV.Storage.setSettings({ homeRows: ['builtin:continue-watching'] }));
  await openCatalogs();
  await page.evaluate(() => { document.getElementById('toast-root').innerHTML = ''; });
  await click(builtinMain());
  await check('home catalogs: the last row cannot be turned off',
    (await toasts()).includes('Home needs at least one row')
    && (await pill(builtinMain())) === 'On'
    && JSON.stringify(await chosen()) === JSON.stringify(['builtin:continue-watching']),
    (await toasts()).join(' | '));

  // ---- A stored choice naming an addon that is gone ----
  await page.evaluate(([addon]) => window.stremioTV.Storage.setSettings({ homeRows: [
    'catalog:org.gone:movie:cat-1',
    'builtin:continue-watching',
    `catalog:${addon}:movie:cat-4`,
    `genre:${encodeURIComponent('catalog:org.gone:movie:cat-1')}:${encodeURIComponent('Drama')}`,
  ] }), [ADDON]);
  await show('home');
  await page.waitForSelector('.screen:not(.hidden) .meta-card');
  await check('home: rows whose addon was removed are skipped, the rest keep their order',
    JSON.stringify(await rowTitles()) === JSON.stringify(['Mock Catalog 4']), JSON.stringify(await rowTitles()));

  // ---- An arrow that still has room keeps focus for the next move ----
  await page.evaluate(() => window.stremioTV.Storage.setSettings({ homeRows: [] }));
  await openCatalogs();
  await press('ArrowDown'); // Continue Watching → catalog 1
  await press('ArrowDown'); // catalog 1 → catalog 2
  await press('ArrowRight');
  await press('Enter');
  await check('home catalogs: the up arrow keeps focus when there is still room above',
    (await chosen())[1] === catalogKey('cat-2') && (await focused()).title === 'Move up',
    `${JSON.stringify(await chosen())} ${JSON.stringify(await focused())}`);
  await genreMain('Drama').focus();
  await press('ArrowRight'); // up arrow
  await press('ArrowRight'); // down arrow
  await press('Enter');
  await check('home catalogs: at the bottom the focus moves to the other arrow',
    (await chosen()).at(-1) === genreKey('Drama') && (await focused()).title === 'Move up',
    `${JSON.stringify(await chosen())} ${JSON.stringify(await focused())}`);

  // ---- No choice again: the default comes back ----
  await page.evaluate(() => window.stremioTV.Storage.setSettings({ homeRows: [] }));
  await show('home');
  await page.waitForSelector('.screen:not(.hidden) .meta-card');
  await check('home: clearing the choice restores the default rows',
    JSON.stringify(await rowTitles()) === JSON.stringify([
      ...catalogs.slice(0, 8).map((c) => c.name), 'Drama', 'Action',
    ]), JSON.stringify(await rowTitles()));

  // ---- No browsable catalogs ----
  await page.evaluate(([m, base]) => localStorage.setItem('stv.addons', JSON.stringify([
    { transportUrl: base + '/manifest.json', manifest: { ...m, catalogs: [] } }])), [manifest, B]);
  await openCatalogs();
  await check('home catalogs: with no catalogs only the built-in row is offered',
    JSON.stringify(await listed()) === JSON.stringify(['Continue Watching']));
  await show('home');
  await check('home: no catalogs and nothing watched shows the hint',
    (await page.locator('.screen:not(.hidden) .empty-note').textContent()).startsWith('No catalogs yet.'));

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
