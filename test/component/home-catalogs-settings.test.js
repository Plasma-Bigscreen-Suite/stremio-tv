// Settings → Home catalogs in headless Chromium, checked against what Home
// then renders: catalogs that cannot be fetched, genre rows whose catalog is
// past the first eight, more than eight rows, reordering and moving around
// with the remote only, Back and focus, persistence across a reload and a
// restart, profiles, stale or malformed stored lists, and add-ons that are
// removed, reinstalled or share a catalog id.
//
// "Home matches" means: the rows whose pill reads On, in list order (minus
// Continue Watching when nothing has progress), are exactly the row titles
// Home renders, in DOM order.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8088;
const B = mockAddon.BASE;
const CW = 'builtin:continue-watching';
const SETTINGS_EXTRA = { trailerPreviews: 'off', subtitleSize: 150 };

const enc = encodeURIComponent;
const catalogKey = (addonId, id, type = 'movie') => `catalog:${enc(addonId)}:${enc(type)}:${enc(id)}`;
const genreKey = (source, genre) => `genre:${enc(source)}:${enc(genre)}`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const addon = (id, name, catalogs, transportUrl = `${B}/manifest.json`) => ({
  transportUrl,
  manifest: { id, name, version: '1.0.0', resources: ['catalog', 'meta'], types: ['movie', 'series'], idPrefixes: ['mock:'], catalogs },
});
const plain = (n, prefix = 'p', label = 'Plain') => Array.from({ length: n }, (_, i) => ({ type: 'movie', id: `${prefix}${i + 1}`, name: `${label} ${i + 1}` }));
const genreSourceCatalog = { type: 'movie', id: 'src', name: 'Genre Source', extra: [{ name: 'genre', options: ['Drama', 'Action'] }] };

// Helpers bound to one page, so a second page (an app restart) can use them too.
function helpers(page) {
  const show = (name) => page.evaluate((n) => window.stremioTV.router.show(n), name);
  const current = () => page.evaluate(() => window.stremioTV.router.current());
  const clearToasts = () => page.evaluate(() => { document.getElementById('toast-root').innerHTML = ''; });
  const toasts = () => page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent));
  const settings = () => page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings') || '{}'));
  const stored = async () => (await settings()).homeRows;
  const listRows = () => page.evaluate(() => [...document.querySelectorAll('#screens .screen:not(.hidden) .home-catalog-list .home-row-item')]
    .map((item) => {
      const main = item.querySelector('.home-row-main');
      const up = item.querySelector('button[title="Move up"]');
      const down = item.querySelector('button[title="Move down"]');
      return {
        key: main.dataset.key,
        title: main.querySelector('.li-title').textContent,
        sub: main.querySelector('.li-sub').textContent,
        on: main.querySelector('.toggle-pill').textContent === 'On',
        up: up ? (up.disabled ? 'disabled' : 'enabled') : 'none',
        down: down ? (down.disabled ? 'disabled' : 'enabled') : 'none',
      };
    }));
  const onKeys = async () => (await listRows()).filter((r) => r.on).map((r) => r.key);
  const offKeys = async () => (await listRows()).filter((r) => !r.on).map((r) => r.key);
  const intro = () => page.locator('#screens .screen:not(.hidden) .screen-intro').textContent();
  const main = (key) => page.locator(`#screens .screen:not(.hidden) .home-row-main[data-key="${key}"]`);
  const click = async (key) => { await main(key).dispatchEvent('click'); await page.waitForTimeout(100); };
  const openCatalogs = async () => {
    await show('settings');
    await page.locator('#screens .screen:not(.hidden) [data-setting="home-catalogs"]').dispatchEvent('click');
    await page.waitForSelector('#screens .screen:not(.hidden) .home-catalog-list');
  };
  const homeTitles = () => page.evaluate(() => [...document.querySelectorAll('#screens .screen:not(.hidden) .home-rows > .row-section h2.row-title')]
    .map((h) => h.firstChild.textContent.trim()));
  const homeNote = () => page.evaluate(() => document.querySelector('#screens .screen:not(.hidden) .home-rows > .empty-note')?.textContent || '');
  // Home, once every catalog row has filled (or left).
  const showHome = async () => {
    await show('home');
    await page.waitForFunction(() => {
      const s = document.querySelector('#screens .home-screen:not(.hidden)');
      return s && !s.querySelector('.meta-row .empty-note');
    }, null, { timeout: 10000 });
  };
  // Run on the Home catalogs screen: leaves for Home and compares.
  const homeMatches = async () => {
    const rows = await listRows();
    const progress = await page.evaluate(() => window.stremioTV.Storage.continueWatching().length > 0);
    const want = rows.filter((r) => r.on && (progress || r.key !== CW)).map((r) => r.title);
    await showHome();
    const got = await homeTitles();
    return [same(want, got), `settings On ${JSON.stringify(want)} / Home ${JSON.stringify(got)}`];
  };
  const focused = () => page.evaluate(() => {
    const a = document.activeElement;
    const screen = document.querySelector('#screens .screen:not(.hidden)');
    const title = a?.getAttribute?.('title');
    return {
      body: !a || a === document.body,
      inScreen: !!screen && screen.contains(a),
      inSidebar: !!a?.closest?.('#sidebar'),
      key: a?.dataset?.key || '',
      setting: a?.dataset?.setting || '',
      action: a?.dataset?.action || '',
      part: a?.classList?.contains('home-row-main') ? 'main' : title === 'Move up' ? 'up' : title === 'Move down' ? 'down' : 'other',
      visible: (() => { const r = a.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.height > 0; })(),
    };
  });
  const press = async (key) => { await page.keyboard.press(key); await page.waitForTimeout(100); };
  // Down/Up on the remote until the main button of `key` has focus.
  const remoteTo = async (key) => {
    for (let i = 0; i < 40; i++) {
      const f = await focused();
      if (f.key === key && f.part === 'main') return true;
      if (f.part === 'up' || f.part === 'down') { await press('ArrowLeft'); continue; }
      const keys = (await listRows()).map((r) => r.key);
      await press(keys.indexOf(f.key) < keys.indexOf(key) ? 'ArrowDown' : 'ArrowUp');
    }
    return false;
  };
  // Settings → Home catalogs with the remote: Down to the item, OK.
  const openCatalogsByRemote = async () => {
    await show('settings');
    for (let i = 0; i < 12 && (await focused()).setting !== 'home-catalogs'; i++) await press('ArrowDown');
    await press('Enter');
    await page.waitForSelector('#screens .screen:not(.hidden) .home-catalog-list');
  };
  return {
    show, current, clearToasts, toasts, settings, stored, listRows, onKeys, offKeys, intro, main, click,
    openCatalogs, homeTitles, homeNote, showHome, homeMatches, focused, press, remoteTo, openCatalogsByRemote,
  };
}

// Writes the add-ons, the settings (keeping the unrelated ones) and the
// watch history, as the app would find them.
const seed = (page, addons, { homeRows, library = {} } = {}) => page.evaluate(([a, hasRows, rows, lib, extra]) => {
  localStorage.setItem('stv.addons', JSON.stringify(a));
  localStorage.setItem('stv.settings', JSON.stringify(hasRows ? { ...extra, homeRows: rows } : extra));
  const now = Date.now();
  localStorage.setItem('stv.library', JSON.stringify(Object.fromEntries(Object.entries(lib).map(([k, e]) => [k, { ...e, updatedAt: now }]))));
  document.getElementById('toast-root').innerHTML = '';
}, [addons, homeRows !== undefined, homeRows === undefined ? null : homeRows, library, SETTINGS_EXTRA]);

const PROGRESS = { 'movie:mock:movie2': { type: 'movie', id: 'mock:movie2', name: 'Mock Movie 2', time: 50, duration: 1000 } };

flow('home catalogs settings: what the list shows is what Home renders', async ({ check, cleanup }) => {
  const { page, browser, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  await page.addInitScript(([base]) => {
    localStorage.setItem('stv.firstRunDone', '1');
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json',
      manifest: { id: 'org.test.boot', name: 'Boot', version: '1.0.0', resources: ['catalog'], types: ['movie'], catalogs: [{ type: 'movie', id: 'b', name: 'Boot' }] } }]));
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [B]);
  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  const h = helpers(page);

  // ---- A. Catalogs that need a genre and offer none ----
  {
    const A = 'org.test.a';
    const unrenderable = [
      { type: 'movie', id: 'req-1', name: 'Needs Genre 1', extra: [{ name: 'genre', isRequired: true }] },
      { type: 'movie', id: 'req-2', name: 'Needs Genre 2', extra: [{ name: 'genre', isRequired: true, options: [] }] },
    ];
    await seed(page, [addon(A, 'Addon A', [...unrenderable, ...plain(10)])]);
    await h.openCatalogs();
    const rows = await h.listRows();
    await check('A: catalogs that need a genre and offer none are not listed',
      !rows.some((r) => r.key.includes('req-')), JSON.stringify(rows.map((r) => r.key)));
    await check('A: the first eight plain catalogs are On, the rest Off',
      same(await h.onKeys(), [CW, ...plain(8).map((c) => catalogKey(A, c.id))])
      && same(await h.offKeys(), [catalogKey(A, 'p9'), catalogKey(A, 'p10')]),
      JSON.stringify(rows));
    await check('A: the count agrees with the list', (await h.intro()).endsWith('9 of 11 rows on Home.'), await h.intro());
    await check('A: Home matches', ...await h.homeMatches());
  }

  // ---- B. The genre source past the default eight ----
  {
    const A = 'org.test.b';
    const src = catalogKey(A, 'src');
    const drama = genreKey(src, 'Drama');
    const action = genreKey(src, 'Action');
    await seed(page, [addon(A, 'Addon B', [...plain(9), genreSourceCatalog])]);
    await h.openCatalogs();
    await check('B: with no choice the genre rows are On and their source Off',
      same(await h.onKeys(), [CW, ...plain(8).map((c) => catalogKey(A, c.id)), drama, action])
      && same(await h.offKeys(), [catalogKey(A, 'p9'), src]), JSON.stringify(await h.listRows()));
    await check('B: Home matches (genre rows rendered, their source not)', ...await h.homeMatches());

    await h.openCatalogs();
    await h.clearToasts();
    await h.click(catalogKey(A, 'p3'));
    await check('B: the first change turns the genre rows Off and says why',
      (await h.toasts()).includes('Genre rows are off: turn on Genre Source to show them')
      && !(await h.onKeys()).includes(drama) && !(await h.onKeys()).includes(action),
      `${(await h.toasts()).join(' | ')} ${JSON.stringify(await h.onKeys())}`);
    await check('B: the stored list has no genre keys',
      same(await h.stored(), [CW, ...['p1', 'p2', 'p4', 'p5', 'p6', 'p7', 'p8'].map((id) => catalogKey(A, id))]),
      JSON.stringify(await h.stored()));
    await check('B: Home matches after the first change', ...await h.homeMatches());

    await h.openCatalogs();
    await h.click(src);
    await h.click(drama);
    await check('B: the source and a genre row turned on are both On',
      (await h.onKeys()).includes(src) && (await h.onKeys()).includes(drama)
      && (await h.stored()).includes(src) && (await h.stored()).includes(drama), JSON.stringify(await h.stored()));
    await check('B: Home matches with the source and the genre row', ...await h.homeMatches());

    await h.openCatalogs();
    await h.click(src);
    await check('B: turning the source off turns its genre rows off, no stale genre keys stored',
      !(await h.onKeys()).includes(drama) && !(await h.onKeys()).includes(src)
      && !(await h.stored()).some((k) => k.startsWith('genre:')), JSON.stringify(await h.stored()));
    await check('B: Home matches after the source is off', ...await h.homeMatches());
  }

  // ---- C. More than eight rows chosen ----
  {
    const A = 'org.test.c';
    await seed(page, [addon(A, 'Addon C', plain(12))]);
    await h.openCatalogs();
    for (const id of ['p9', 'p10', 'p11']) await h.click(catalogKey(A, id));
    const want = plain(11).map((c) => catalogKey(A, c.id));
    await check('C: eleven catalogs are On, in list order',
      same((await h.onKeys()).filter((k) => k !== CW), want), JSON.stringify(await h.onKeys()));
    const [ok, info] = await h.homeMatches();
    await check('C: Home renders all eleven rows in list order',
      ok && same(await h.homeTitles(), plain(11).map((c) => c.name)), info);
  }

  // ---- I. Stale and malformed stored lists ----
  {
    const A = 'org.test.i';
    const src = catalogKey(A, 'src');
    const gone = 'catalog:org.gone:movie:p1';
    const all = [CW, ...['p1', 'p2', 'p3', 'p4'].map((id) => catalogKey(A, id)), src, genreKey(src, 'Drama'), genreKey(src, 'Action')];
    const addons = [addon(A, 'Addon I', [...plain(4), genreSourceCatalog])];
    await seed(page, addons, { homeRows: [
      42, null, { a: 1 }, ['x'], 'junk', 'catalog:bad',
      catalogKey(A, 'p2'), catalogKey(A, 'p2'),
      gone, // a removed add-on's catalog
      genreKey(gone, 'Drama'), // a genre row whose source is gone
      genreKey(src, 'Comedy'), // a genre the source no longer offers
      src, genreKey(src, 'Drama'), CW, catalogKey(A, 'p1'), genreKey(src, 'Drama'),
    ] });
    await h.openCatalogs();
    const resolved = [catalogKey(A, 'p2'), src, genreKey(src, 'Drama'), CW, catalogKey(A, 'p1')];
    await check('I: junk in the stored list: On are exactly the rows that resolve, in order',
      same(await h.onKeys(), resolved) && (await h.listRows()).length === all.length, JSON.stringify(await h.listRows()));
    await check('I: Home matches the junk list', ...await h.homeMatches());
    await h.openCatalogs();
    await h.click(catalogKey(A, 'p3'));
    const kept = await h.stored();
    // Keys of catalogs that are not installed right now stay where they were;
    // junk, repeats and a genre its installed source no longer offers go.
    await check('I: after one toggle the stored list keeps the rows of what is not installed, drops junk and repeats',
      same(kept, [catalogKey(A, 'p2'), gone, genreKey(gone, 'Drama'), src, genreKey(src, 'Drama'), CW, catalogKey(A, 'p1'), catalogKey(A, 'p3')]),
      JSON.stringify(kept));
    await check('I: after one toggle the screen shows On only the rows that resolve',
      same(await h.onKeys(), [...resolved, catalogKey(A, 'p3')]), JSON.stringify(await h.onKeys()));
    await check('I: Home matches after the toggle', ...await h.homeMatches());

    await seed(page, addons, { homeRows: [gone, 'junk', genreKey(gone, 'Drama'), genreKey(src, 'Comedy')] });
    await h.openCatalogs();
    await check('I: a list where nothing resolves shows every row Off',
      (await h.onKeys()).length === 0 && (await h.listRows()).length === all.length
      && (await h.intro()).endsWith('0 of 8 rows on Home.'), `${await h.intro()} ${JSON.stringify(await h.onKeys())}`);
    await h.showHome();
    await check('I: Home shows the choose-rows note', (await h.homeNote()).startsWith('Nothing to show. Choose rows')
      && (await h.homeTitles()).length === 0, await h.homeNote());
    await h.openCatalogs();
    await h.click(catalogKey(A, 'p1'));
    await check('I: turning one row on works; the not-installed keys stay stored ahead of it, junk and the stale genre go',
      same(await h.onKeys(), [catalogKey(A, 'p1')])
      && same(await h.stored(), [gone, genreKey(gone, 'Drama'), catalogKey(A, 'p1')]), JSON.stringify(await h.stored()));
    const [ok, info] = await h.homeMatches();
    await check('I: Home then shows it', ok && same(await h.homeTitles(), ['Plain 1']), info);

    // A list with no text in it is no choice at all.
    for (const junk of ['x', 5, {}, [null, 5, {}, ['x']]]) {
      await seed(page, addons, { homeRows: junk });
      await h.openCatalogs();
      await check(`I: homeRows ${JSON.stringify(junk)} shows the default`, same(await h.onKeys(), all), JSON.stringify(await h.onKeys()));
      await check(`I: Home matches with homeRows ${JSON.stringify(junk)}`, ...await h.homeMatches());
    }
  }

  // ---- J. Add-ons removed, reinstalled, sharing a catalog id ----
  {
    const A = 'org.test.ja';
    const Bid = 'org.test.jb';
    const shared = { type: 'movie', id: 'shared', name: 'Popular' };
    const dup = { type: 'movie', id: 'dup', name: 'Dup' };
    const addonA = addon(A, 'Addon A', [...plain(3, 'a', 'Alpha'), shared, dup, dup]);
    const addonB = addon(Bid, 'Addon B', [...plain(2, 'b', 'Beta'), shared]);
    const movedB = { ...addonB, transportUrl: B.replace('127.0.0.1', 'localhost') + '/manifest.json' };

    await seed(page, [addonA, addonB], { homeRows: [catalogKey(A, 'shared'), catalogKey(Bid, 'shared'), catalogKey(A, 'a1')] });
    await h.openCatalogs();
    const rows = await h.listRows();
    const sharedRows = rows.filter((r) => r.title === 'Popular');
    await check('J: the same catalog id on two add-ons is two rows named by their add-on',
      sharedRows.length === 2 && same(sharedRows.map((r) => r.key), [catalogKey(A, 'shared'), catalogKey(Bid, 'shared')])
      && sharedRows[0].sub === 'movie · Addon A' && sharedRows[1].sub === 'movie · Addon B', JSON.stringify(sharedRows));
    await check('J: a manifest listing a catalog twice is listed once',
      rows.filter((r) => r.key === catalogKey(A, 'dup')).length === 1, JSON.stringify(rows.map((r) => r.key)));
    await h.click(catalogKey(A, 'shared'));
    await check('J: the two rows toggle independently',
      same(await h.onKeys(), [catalogKey(Bid, 'shared'), catalogKey(A, 'a1')]), JSON.stringify(await h.onKeys()));
    await h.click(catalogKey(A, 'shared'));
    await check('J: Home matches with both Popular rows', ...await h.homeMatches());

    const chosen = [catalogKey(Bid, 'b1'), catalogKey(A, 'a1'), catalogKey(Bid, 'b2'), catalogKey(A, 'a3')];
    await seed(page, [addonA, addonB], { homeRows: chosen });
    await page.evaluate((a) => localStorage.setItem('stv.addons', JSON.stringify(a)), [addonA]);
    await h.openCatalogs();
    await check('J: a removed add-on\'s rows are not listed, the rest keep their order',
      same(await h.onKeys(), [catalogKey(A, 'a1'), catalogKey(A, 'a3')])
      && !(await h.listRows()).some((r) => r.key.startsWith(`catalog:${Bid}:`)), JSON.stringify(await h.listRows()));
    await check('J: Home matches without the add-on', ...await h.homeMatches());
    await page.evaluate((a) => localStorage.setItem('stv.addons', JSON.stringify(a)), [addonA, movedB]);
    await h.openCatalogs();
    await check('J: reinstalled under another URL, its rows are On again in their old places',
      same(await h.onKeys(), chosen), JSON.stringify(await h.onKeys()));
    await check('J: Home matches after the reinstall', ...await h.homeMatches());

    // While B is away: turn a2 on, then move it above a3.
    await page.evaluate((a) => localStorage.setItem('stv.addons', JSON.stringify(a)), [addonA]);
    await h.openCatalogs();
    await h.click(catalogKey(A, 'a2'));
    await page.locator(`#screens .screen:not(.hidden) .home-row-item[data-key="${catalogKey(A, 'a2')}"] button[title="Move up"]`).dispatchEvent('click');
    await page.waitForTimeout(100);
    const awayOrder = [catalogKey(Bid, 'b1'), catalogKey(A, 'a1'), catalogKey(Bid, 'b2'), catalogKey(A, 'a2'), catalogKey(A, 'a3')];
    await check('J: while the add-on is away the screen shows the toggle and the move, its rows stay stored in their places',
      same(await h.onKeys(), [catalogKey(A, 'a1'), catalogKey(A, 'a2'), catalogKey(A, 'a3')]) && same(await h.stored(), awayOrder),
      `${JSON.stringify(await h.stored())} ${JSON.stringify(await h.onKeys())}`);
    await page.evaluate((a) => localStorage.setItem('stv.addons', JSON.stringify(a)), [addonA, movedB]);
    await h.openCatalogs();
    await check('J: a toggle and a move while the add-on is away keep its rows; reinstalled, they are On in their old places',
      same(await h.stored(), awayOrder) && same(await h.onKeys(), awayOrder),
      `${JSON.stringify(await h.stored())} ${JSON.stringify(await h.onKeys())}`);
    const [ok, info] = await h.homeMatches();
    await check('J: Home renders the add-on\'s rows back in their places',
      ok && same(await h.homeTitles(), ['Beta 1', 'Alpha 1', 'Beta 2', 'Alpha 2', 'Alpha 3']), info);
  }

  // ---- K. The last-row guard with a source and its genre row ----
  {
    const A = 'org.test.k';
    const src = catalogKey(A, 'src');
    const drama = genreKey(src, 'Drama');
    await seed(page, [addon(A, 'Addon K', [...plain(1), genreSourceCatalog])], { homeRows: [src, drama] });
    await h.openCatalogs();
    await h.clearToasts();
    await h.click(src);
    await check('K: turning off a source whose genre row is the only other row is refused',
      (await h.toasts()).includes('Home needs at least one row')
      && same(await h.onKeys(), [src, drama]) && same(await h.stored(), [src, drama]),
      `${(await h.toasts()).join(' | ')} ${JSON.stringify(await h.onKeys())}`);
  }

  // ---- D. Reordering with the remote only ----
  {
    const A = 'org.test.d';
    const k = (id) => catalogKey(A, id);
    const src = k('src');
    const drama = genreKey(src, 'Drama');
    const action = genreKey(src, 'Action');
    await seed(page, [addon(A, 'Addon D', [...plain(4), genreSourceCatalog])], { library: PROGRESS });
    await h.openCatalogsByRemote();
    await check('D: the screen opens with focus on the first row', same(await h.focused().then((f) => [f.key, f.part]), [CW, 'main']),
      JSON.stringify(await h.focused()));
    await h.press('ArrowRight');
    await check('D: Right on the first row reaches Move down (Move up is disabled)',
      same(await h.focused().then((f) => [f.key, f.part]), [CW, 'down']), JSON.stringify(await h.focused()));
    for (let i = 0; i < 4; i++) await h.press('Enter');
    const middle = [k('p1'), k('p2'), k('p3'), k('p4'), CW, src, drama, action];
    await check('D: Continue Watching moved to the middle: stored list and settings list agree',
      same(await h.stored(), middle) && same(await h.onKeys(), middle)
      && same(await h.focused().then((f) => [f.key, f.part]), [CW, 'down']),
      `${JSON.stringify(await h.stored())} ${JSON.stringify(await h.focused())}`);
    await check('D: Home renders Continue Watching in the middle', ...await h.homeMatches());

    await h.openCatalogsByRemote();
    await check('D: the remote reaches the Continue Watching row', await h.remoteTo(CW));
    await h.press('ArrowRight');
    await h.press('ArrowRight');
    await check('D: Right, Right reaches Move down', (await h.focused()).part === 'down', JSON.stringify(await h.focused()));
    for (let i = 0; i < 3; i++) await h.press('Enter');
    const last = [k('p1'), k('p2'), k('p3'), k('p4'), src, drama, action, CW];
    await check('D: Continue Watching moved to last: stored list and settings list agree, focus on its Move up',
      same(await h.stored(), last) && same(await h.onKeys(), last)
      && same(await h.focused().then((f) => [f.key, f.part]), [CW, 'up']),
      `${JSON.stringify(await h.stored())} ${JSON.stringify(await h.focused())}`);
    await check('D: Home renders Continue Watching last', ...await h.homeMatches());

    await h.openCatalogsByRemote();
    await check('D: the remote reaches the Drama row', await h.remoteTo(drama));
    await h.press('ArrowRight');
    await h.press('Enter');
    const genreFirst = [k('p1'), k('p2'), k('p3'), k('p4'), drama, src, action, CW];
    await check('D: a genre row moved above its catalog', same(await h.stored(), genreFirst) && same(await h.onKeys(), genreFirst),
      JSON.stringify(await h.stored()));
    const [ok, info] = await h.homeMatches();
    await check('D: Home renders the genre row above the catalog',
      ok && same(await h.homeTitles(), ['Plain 1', 'Plain 2', 'Plain 3', 'Plain 4', 'Drama', 'Genre Source', 'Action', 'Continue Watching']), info);
  }

  // ---- E. Remote navigation and the list's edges ----
  {
    const A = 'org.test.e';
    const k = (id) => catalogKey(A, id);
    const where = async () => { const f = await h.focused(); return [f.key, f.part]; };

    // With a choice stored, the Reset to default button sits above the list.
    await seed(page, [addon(A, 'Addon E', plain(20))], { homeRows: [k('p1'), k('p2')] });
    await h.openCatalogsByRemote();
    await h.press('ArrowUp');
    const toReset = await h.focused();
    await check('E: with a choice stored, Up on the first row reaches the Reset to default button',
      toReset.inScreen && toReset.action === 'reset-home-rows', JSON.stringify(toReset));
    await h.press('ArrowDown');
    await check('E: Down from the Reset button returns to the first row', same(await where(), [k('p1'), 'main']), JSON.stringify(await h.focused()));
    await h.press('ArrowRight');
    await check('E: with the Reset button shown, Right on the first row still skips the disabled Move up',
      same(await where(), [k('p1'), 'down']), JSON.stringify(await h.focused()));

    await seed(page, [addon(A, 'Addon E', plain(20))]);
    await h.openCatalogsByRemote();
    await h.press('ArrowUp');
    const top = await h.focused();
    // With no choice the Reset button is not displayed: nothing focusable sits
    // above the first row inside the screen, and the rail's first item is
    // level with it, so Up stays where it is.
    await check('E: with no choice stored, Up on the first row keeps focus on it', !top.body && top.inScreen && same([top.key, top.part], [CW, 'main']),
      JSON.stringify(top));
    const first = (await h.listRows())[0];
    await check('E: the first On row has its Move up disabled', first.up === 'disabled' && first.down === 'enabled', JSON.stringify(first));
    await h.press('ArrowRight');
    await check('E: Right on the first row skips the disabled Move up', same(await where(), [CW, 'down']), JSON.stringify(await h.focused()));
    await h.press('ArrowRight');
    await check('E: Right on the last button of a row stays there', same(await where(), [CW, 'down']), JSON.stringify(await h.focused()));

    await h.press('ArrowLeft');
    await check('E: the remote reaches a middle row', await h.remoteTo(k('p3')));
    await h.press('ArrowRight');
    await check('E: Right from a row goes to Move up', same(await where(), [k('p3'), 'up']), JSON.stringify(await h.focused()));
    await h.press('ArrowRight');
    await check('E: Right again goes to Move down', same(await where(), [k('p3'), 'down']), JSON.stringify(await h.focused()));

    await h.press('ArrowLeft');
    await h.press('ArrowLeft');
    await check('E: the remote reaches the last On row', await h.remoteTo(k('p8')));
    const lastOn = (await h.listRows()).find((r) => r.key === k('p8'));
    await check('E: the last On row has its Move down disabled', lastOn.up === 'enabled' && lastOn.down === 'disabled', JSON.stringify(lastOn));
    await h.press('ArrowRight');
    await check('E: Right on the last On row goes to Move up', same(await where(), [k('p8'), 'up']), JSON.stringify(await h.focused()));
    await h.press('ArrowRight');
    await check('E: Right past the last On row\'s Move up stays on that row (the disabled Move down is skipped, no jump to another row)',
      (await h.focused()).key === k('p8'), JSON.stringify(await h.focused()));

    await h.main(k('p9')).focus();
    const off = (await h.listRows()).find((r) => r.key === k('p9'));
    await check('E: an Off row has no move buttons', !off.on && off.up === 'none' && off.down === 'none', JSON.stringify(off));
    await h.press('ArrowRight');
    await check('E: Right on an Off row stays on it', same(await where(), [k('p9'), 'main']), JSON.stringify(await h.focused()));
    await h.press('ArrowLeft');
    await check('E: Left from a row goes to the side rail', (await h.focused()).inSidebar, JSON.stringify(await h.focused()));
    await h.press('ArrowRight');
    await check('E: Right from the rail returns to the same row', same(await where(), [k('p9'), 'main']), JSON.stringify(await h.focused()));

    // OK pressed several times in quick succession, then held down.
    await check('E: the remote reaches row 3 again', await h.remoteTo(k('p3')));
    await h.press('ArrowRight');
    await h.press('ArrowRight');
    const before = (await h.onKeys()).indexOf(k('p3'));
    for (let i = 0; i < 3; i++) await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
    await check('E: three quick presses on Move down move the row three steps and keep focus',
      (await h.stored()).indexOf(k('p3')) === before + 3 && same(await where(), [k('p3'), 'down']),
      `${before} ${JSON.stringify(await h.stored())} ${JSON.stringify(await h.focused())}`);
    for (let i = 0; i < 4; i++) await page.keyboard.down('Enter'); // the later ones auto-repeat
    await page.keyboard.up('Enter');
    await page.waitForTimeout(100);
    await check('E: holding OK on Move down moves the row one step only and keeps focus',
      (await h.stored()).indexOf(k('p3')) === before + 4 && same(await where(), [k('p3'), 'down']) && !(await h.focused()).body,
      `${JSON.stringify(await h.stored())} ${JSON.stringify(await h.focused())}`);

    await h.press('ArrowLeft');
    const lastKey = (await h.listRows()).at(-1).key;
    await check('E: the remote reaches the last row of a long list', await h.remoteTo(lastKey));
    await page.waitForFunction(() => {
      const r = document.activeElement.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight;
    }, null, { timeout: 3000 }).catch(() => {});
    const scrolled = await page.evaluate(() => document.querySelector('#screens .screen:not(.hidden)').scrollTop);
    await check('E: the long list scrolled the last row into view', (await h.focused()).visible && scrolled > 0,
      `${scrolled} ${JSON.stringify(await h.focused())}`);
    await h.press('ArrowDown');
    const bottom = await h.focused();
    await check('E: Down on the last row stays in the list', !bottom.body && bottom.inScreen && bottom.key === lastKey, JSON.stringify(bottom));
  }

  // ---- F. Back and focus ----
  {
    await h.show('settings');
    const items = () => page.evaluate(() => [...document.querySelectorAll('#screens .screen:not(.hidden) .setting-item .li-title')].map((n) => n.textContent));
    const settingsItems = await items();
    await h.openCatalogsByRemote();
    await h.press('Escape');
    await page.waitForFunction(() => window.stremioTV.router.current() === 'settings');
    await check('F: Back returns to Settings with focus on Home catalogs',
      (await h.focused()).setting === 'home-catalogs' && !(await page.locator('.home-catalog-list').count()),
      JSON.stringify(await h.focused()));
    await h.press('Escape');
    await page.waitForFunction(() => window.stremioTV.router.current() === 'home');
    // router.back(): Settings came from the rail (a one-screen stack that is
    // not Home), so Back shows Home.
    await check('F: Back again goes to Home', (await h.current()) === 'home');

    await h.openCatalogsByRemote();
    await h.press('Enter'); // turn the first row off
    await h.press('ArrowDown');
    await h.press('ArrowRight');
    await h.press('Enter'); // move it
    await h.press('Escape');
    await page.waitForFunction(() => window.stremioTV.router.current() === 'settings');
    await check('F: after toggling and moving, Back leaves Settings intact with focus on Home catalogs',
      (await h.focused()).setting === 'home-catalogs' && same(await items(), settingsItems)
      && (await page.locator('#screens .screen:not(.hidden) .screen-title').textContent()) === 'Settings'
      && (await page.locator('#screens .screen').count()) === 1,
      `${JSON.stringify(await h.focused())} ${JSON.stringify(await items())}`);
  }

  // ---- G. Persistence ----
  {
    const s = await h.settings();
    await check('G: other settings survive toggles and moves',
      s.trailerPreviews === 'off' && s.subtitleSize === 150 && Array.isArray(s.homeRows) && s.homeRows.length > 0, JSON.stringify(s));
    await h.openCatalogs();
    const before = await h.listRows();
    await saveJsCoverage();
    await page.reload();
    await page.waitForFunction(() => window.stremioTV?.router.current() === 'home', null, { timeout: 10000 });
    await h.openCatalogs();
    await check('G: after a reload the list shows the same On/Off state and order', same(await h.listRows(), before),
      JSON.stringify(await h.listRows()));
    await check('G: Home matches after a reload', ...await h.homeMatches());

    const savedSettings = await page.evaluate(() => localStorage.getItem('stv.settings'));
    const savedAddons = await page.evaluate(() => localStorage.getItem('stv.addons'));
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    cleanup(() => context.close());
    const fresh = await context.newPage();
    fresh.on('pageerror', (e) => pageErrors.push(`restart: ${e.message}`));
    await fresh.addInitScript(([st, ad]) => {
      localStorage.setItem('stv.firstRunDone', '1');
      localStorage.setItem('stv.settings', st);
      localStorage.setItem('stv.addons', ad);
    }, [savedSettings, savedAddons]);
    await fresh.goto(url);
    await fresh.waitForFunction(() => window.stremioTV?.router.current() === 'home', null, { timeout: 10000 });
    const f = helpers(fresh);
    await f.openCatalogs();
    await check('G: after a restart the list shows the same On/Off state and order', same(await f.listRows(), before),
      JSON.stringify(await f.listRows()));
    await check('G: Home matches after a restart', ...await f.homeMatches());
    await context.close();
  }

  // ---- H. Shared across profiles ----
  {
    await h.openCatalogs();
    const mainRows = await h.listRows();
    const second = await page.evaluate(() => {
      const p = window.stremioTV.Profiles.add('Second');
      window.stremioTV.Profiles.setActive(p.id);
      return p.id;
    });
    await h.openCatalogs();
    await check('H: a second profile shows the same rows On in the same order', same(await h.listRows(), mainRows),
      JSON.stringify(await h.listRows()));
    await check('H: Home matches in the second profile', ...await h.homeMatches());
    await h.openCatalogs();
    const offRow = (await h.listRows()).find((r) => !r.on);
    await h.click(offRow.key);
    const changed = await h.listRows();
    await page.evaluate(() => window.stremioTV.Profiles.setActive('main'));
    await h.openCatalogs();
    await check('H: a change made in the second profile is seen in the first',
      same(await h.listRows(), changed) && (await h.onKeys()).includes(offRow.key), JSON.stringify(await h.onKeys()));
    const profileKeys = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('stv.p.'))
      .map((key) => [key, localStorage.getItem(key)]));
    await check('H: nothing about Home rows is written under the profile\'s keys',
      !profileKeys.some(([key, value]) => key.startsWith(`stv.p.${second}.`) && (/settings|homeRows/.test(key) || /homeRows/.test(value || ''))),
      JSON.stringify(profileKeys));
    await page.evaluate((id) => window.stremioTV.Profiles.remove(id), second);
  }

  // ---- L. Focus after a catalog takes its genre rows off with it ----
  {
    const A = 'org.test.l';
    const src = catalogKey(A, 'src');
    const [p1, p2] = [catalogKey(A, 'p1'), catalogKey(A, 'p2')];
    await seed(page, [addon(A, 'Addon L', [...plain(3), genreSourceCatalog])],
      { homeRows: [p1, src, genreKey(src, 'Drama'), genreKey(src, 'Action'), p2] });
    await h.openCatalogs();
    await h.click(src);
    const f = await h.focused();
    await check('L: turning off a catalog focuses the next row that stays, not a genre row that left with it',
      f.key === p2 && f.part === 'main' && f.visible && same(await h.onKeys(), [p1, p2]),
      `${JSON.stringify(f)} ${JSON.stringify(await h.onKeys())}`);
  }

  // ---- M. A stored choice, but no add-on has a catalog any more ----
  {
    const A = 'org.test.m';
    await seed(page, [addon(A, 'Addon M', [])], { homeRows: [catalogKey(A, 'p1'), CW] });
    await h.showHome();
    await check('M: with no catalogs installed Home points to Add-ons, not to choosing rows',
      (await h.homeNote()).startsWith('No catalogs yet.'), await h.homeNote());
  }

  // ---- N. Genre rows keep their catalog when the add-ons change places ----
  {
    const GA = 'org.test.na';
    const GB = 'org.test.nb';
    const sourceOf = (name, options) => ({ type: 'movie', id: 'src', name, extra: [{ name: 'genre', options }] });
    const addonA = addon(GA, 'Addon NA', [sourceOf('Source A', ['Drama', 'Action'])]);
    const addonB = addon(GB, 'Addon NB', [sourceOf('Source B', ['Drama', 'Comedy'])]);
    const [srcA, srcB] = [catalogKey(GA, 'src'), catalogKey(GB, 'src')];
    const [dramaA, dramaB] = [genreKey(srcA, 'Drama'), genreKey(srcB, 'Drama')];
    const homeRowsWithSubs = () => page.evaluate(() => [...document.querySelectorAll('#screens .screen:not(.hidden) .home-rows > .row-section h2.row-title')]
      .map((t) => [t.firstChild.textContent.trim(), t.querySelector('.row-sub')?.textContent || '']));
    const dramaARow = (rows) => rows.find((r) => r.key === dramaA);

    await seed(page, [addonA, addonB], { homeRows: [srcA, dramaA, srcB] });
    await h.openCatalogs();
    const before = (await h.listRows()).filter((r) => r.on);
    // Reinstalling A puts it after B: B's catalog is now the first genre source.
    await page.evaluate((a) => localStorage.setItem('stv.addons', JSON.stringify(a)), [addonB, addonA]);
    await h.openCatalogs();
    const after = await h.listRows();
    await check('N: after the add-ons change places A\'s Drama is still On, in its place, named by its catalog',
      same(after.filter((r) => r.on), before) && same(await h.onKeys(), [srcA, dramaA, srcB])
      && dramaARow(after)?.sub === 'movie · Addon NA · from Source A', JSON.stringify(after));
    await check('N: B\'s genre rows are now offered, Off',
      same(after.filter((r) => r.key.startsWith(`genre:${enc(srcB)}:`)).map((r) => [r.key, r.on, r.sub]),
        [[dramaB, false, 'movie · Addon NB · from Source B'], [genreKey(srcB, 'Comedy'), false, 'movie · Addon NB · from Source B']]),
      JSON.stringify(after));
    await check('N: Home matches after the add-ons change places', ...await h.homeMatches());

    await h.openCatalogs();
    await h.clearToasts();
    await h.click(dramaB);
    await check('N: a genre row of B can be turned on (its catalog is On)',
      same(await h.onKeys(), [srcA, dramaA, srcB, dramaB]) && same(await h.stored(), [srcA, dramaA, srcB, dramaB]),
      `${(await h.toasts()).join(' | ')} ${JSON.stringify(await h.stored())}`);
    const [ok, info] = await h.homeMatches();
    const subs = await homeRowsWithSubs();
    await check('N: Home shows both Drama rows, each named by its own add-on',
      ok && same(subs, [['Source A', 'movie · Addon NA'], ['Drama', 'movie · Addon NA'], ['Source B', 'movie · Addon NB'], ['Drama', 'movie · Addon NB']]),
      `${info} ${JSON.stringify(subs)}`);

    await h.openCatalogs();
    await h.click(srcA);
    await check('N: turning A\'s catalog off turns off A\'s genre rows only',
      same(await h.onKeys(), [srcB, dramaB]) && same(await h.stored(), [srcB, dramaB]),
      `${JSON.stringify(await h.onKeys())} ${JSON.stringify(await h.stored())}`);
    await check('N: Home matches after A\'s catalog is off', ...await h.homeMatches());
  }

  // ---- O. The new add-on hint on the Add-ons screen ----
  {
    const X = 'org.test.ox';
    const HINT = 'org.test.hint';
    const hintUrl = 'https://hint.example/manifest.json';
    const hintMsg = 'To see the new catalogs on Home, turn them on in Settings → Home catalogs';
    const hintManifest = {
      id: HINT, name: 'Hint Addon', version: '1.0.0', resources: ['catalog'], types: ['movie'], idPrefixes: ['mock:'],
      catalogs: [{ type: 'movie', id: 'h1', name: 'Hint One' }, { type: 'movie', id: 'h2', name: 'Hint Two' }],
    };
    // The manifest from a second host; its catalog requests go to the mock add-on.
    await page.route('https://hint.example/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/manifest.json') {
        return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(hintManifest) });
      }
      const response = await route.fetch({ url: B + path });
      return route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } });
    });
    const installByUrl = async () => {
      await h.show('addons');
      await h.clearToasts();
      await page.locator('#screens .screen:not(.hidden) .btn', { hasText: 'Add addon by URL' }).dispatchEvent('click');
      await page.waitForSelector('.osk-rows', { timeout: 5000 });
      await page.keyboard.type(hintUrl, { delay: 5 });
      await page.locator('.osk-key', { hasText: /^Done$/ }).dispatchEvent('click');
      await page.waitForFunction(() => [...document.querySelectorAll('#toast-root .toast')].some((t) => /^(Installed|Could not install)/.test(t.textContent)),
        null, { timeout: 5000 });
    };
    const installedIds = () => page.evaluate(() => JSON.parse(localStorage.getItem('stv.addons') || '[]').map((a) => a.manifest.id));
    const [x1, h1, h2] = [catalogKey(X, 'p1'), catalogKey(HINT, 'h1'), catalogKey(HINT, 'h2')];
    const addonX = addon(X, 'Addon OX', plain(2));

    await seed(page, [addonX], { homeRows: [x1] });
    await installByUrl();
    await check('O: with a choice stored, installing an add-on by URL says how to put its catalogs on Home',
      (await h.toasts()).includes('Installed: Hint Addon') && (await h.toasts()).includes(hintMsg)
      && same(await installedIds(), [X, HINT]), `${(await h.toasts()).join(' | ')} ${JSON.stringify(await installedIds())}`);
    await h.showHome();
    await check('O: Home does not show the new add-on\'s catalogs', same(await h.homeTitles(), ['Plain 1']), JSON.stringify(await h.homeTitles()));
    await h.openCatalogs();
    await check('O: the settings list offers the new catalogs, Off',
      same(await h.onKeys(), [x1]) && (await h.offKeys()).includes(h1) && (await h.offKeys()).includes(h2),
      JSON.stringify(await h.listRows()));

    await seed(page, [addonX]);
    await installByUrl();
    await check('O: with no choice stored there is no such hint',
      (await h.toasts()).includes('Installed: Hint Addon') && !(await h.toasts()).includes(hintMsg),
      (await h.toasts()).join(' | '));

    // A reinstall: one of its catalogs is already in the stored list.
    await seed(page, [addonX], { homeRows: [x1, h1] });
    await installByUrl();
    await check('O: reinstalling an add-on whose catalog is chosen gives no such hint',
      (await h.toasts()).includes('Installed: Hint Addon') && !(await h.toasts()).includes(hintMsg),
      (await h.toasts()).join(' | '));
    await h.openCatalogs();
    await check('O: the reinstalled add-on\'s chosen catalog is On again', same(await h.onKeys(), [x1, h1]), JSON.stringify(await h.onKeys()));
    await check('O: Home matches after the reinstall', ...await h.homeMatches());
    await page.unroute('https://hint.example/**');
  }

  // ---- R. Reset to default ----
  {
    const A = 'org.test.r';
    const k = (id) => catalogKey(A, id);
    const addonsR = [addon(A, 'Addon R', [...plain(9), genreSourceCatalog])];
    const where = async () => { const f = await h.focused(); return [f.key, f.part]; };
    const resetRow = () => page.evaluate(() => {
      const row = document.querySelector('#screens .screen:not(.hidden) .btn-row');
      const btn = row?.querySelector('[data-action="reset-home-rows"]');
      return {
        button: btn ? btn.textContent.trim() : '',
        display: row ? getComputedStyle(row).display : '',
        height: row ? row.getBoundingClientRect().height : -1,
      };
    });
    const shown = (r) => r.button === 'Reset to default' && r.display !== 'none' && r.height > 0;
    const hidden = (r) => r.button === 'Reset to default' && r.display === 'none' && r.height === 0;
    const modal = () => page.evaluate(() => ({
      title: document.querySelector('#modal-root .modal-title')?.textContent || '',
      items: [...document.querySelectorAll('#modal-root .modal-body .li-title')].map((n) => n.textContent),
      focus: document.activeElement?.closest?.('#modal-root') ? document.activeElement.textContent.trim() : '',
    }));
    const waitNoModal = () => page.waitForFunction(() => !document.querySelector('#modal-root .modal'), null, { timeout: 3000 });
    // From the first row of the list, Up to the button and OK.
    const openResetDialog = async () => {
      await h.press('ArrowUp');
      await h.press('Enter');
      await page.waitForSelector('#modal-root .modal-title', { timeout: 3000 });
    };
    const confirmReset = async () => {
      await openResetDialog();
      await h.press('ArrowDown');
      const m = await modal();
      await check('R: Down in the dialog reaches Reset', m.focus === 'Reset', JSON.stringify(m));
      await h.press('Enter');
      await waitNoModal();
      await page.waitForFunction(() => [...document.querySelectorAll('#toast-root .toast')].some((t) => t.textContent === 'Home is back to its default rows'),
        null, { timeout: 3000 });
    };

    // No choice stored: the button is not displayed and not reachable.
    await seed(page, addonsR);
    await h.openCatalogsByRemote();
    const defaultRows = await h.listRows();
    const defaultIntro = await h.intro();
    await check('R: with no choice stored the Reset row is not displayed and takes no space', hidden(await resetRow()),
      JSON.stringify(await resetRow()));
    await check('R: with no choice stored the screen opens on the first row', same(await where(), [CW, 'main']), JSON.stringify(await h.focused()));
    await h.press('ArrowUp');
    await check('R: with no choice stored Up on the first row does not reach the button',
      same(await where(), [CW, 'main']) && (await h.focused()).action === '', JSON.stringify(await h.focused()));

    // One change stores a choice: the button appears above the list.
    await h.clearToasts();
    await h.click(k('p3'));
    await check('R: after one change the Reset button is displayed', shown(await resetRow()), JSON.stringify(await resetRow()));
    await h.openCatalogsByRemote();
    await check('R: with a choice stored the screen still opens on the first row of the list',
      same(await where(), [CW, 'main']), JSON.stringify(await h.focused()));
    await h.press('ArrowUp');
    await check('R: Up from the first row focuses the Reset button', (await h.focused()).action === 'reset-home-rows', JSON.stringify(await h.focused()));
    await h.press('ArrowDown');
    await check('R: Down from the Reset button returns to the list', same(await where(), [CW, 'main']), JSON.stringify(await h.focused()));

    // Cancel, then Back, change nothing.
    const chosenRows = await h.listRows();
    const chosenStored = await h.stored();
    await openResetDialog();
    const asked = await modal();
    await check('R: OK on the button asks "Reset Home to its default rows?" with Cancel focused',
      asked.title === 'Reset Home to its default rows?' && same(asked.items, ['Cancel', 'Reset']) && asked.focus === 'Cancel',
      JSON.stringify(asked));
    await h.press('Enter');
    await waitNoModal();
    await check('R: Cancel changes nothing and focus returns to the Reset button',
      same(await h.stored(), chosenStored) && same(await h.listRows(), chosenRows)
      && (await h.focused()).action === 'reset-home-rows' && (await h.current()) === 'home-catalogs',
      `${JSON.stringify(await h.stored())} ${JSON.stringify(await h.focused())}`);
    await h.press('ArrowDown');
    await openResetDialog();
    await h.press('Escape');
    await waitNoModal();
    await check('R: Back closes the dialog, changes nothing, stays on the screen with focus on the Reset button',
      same(await h.stored(), chosenStored) && same(await h.listRows(), chosenRows)
      && (await h.focused()).action === 'reset-home-rows' && (await h.current()) === 'home-catalogs',
      `${await h.current()} ${JSON.stringify(await h.stored())} ${JSON.stringify(await h.focused())}`);

    // Reset.
    await h.press('ArrowDown');
    await h.clearToasts();
    await confirmReset();
    const s = await h.settings();
    await check('R: Reset stores an empty list and leaves the other settings alone',
      same(s.homeRows, []) && s.trailerPreviews === 'off' && s.subtitleSize === 150, JSON.stringify(s));
    await check('R: after Reset the list is the default list exactly', same(await h.listRows(), defaultRows),
      JSON.stringify(await h.listRows()));
    await check('R: after Reset the count matches the default', (await h.intro()) === defaultIntro, `${await h.intro()} / ${defaultIntro}`);
    await check('R: after Reset the button row is no longer displayed', hidden(await resetRow()), JSON.stringify(await resetRow()));
    const afterReset = await h.focused();
    await check('R: after Reset focus is on the first row of the list',
      !afterReset.body && afterReset.inScreen && same([afterReset.key, afterReset.part], [CW, 'main']), JSON.stringify(afterReset));
    await check('R: after Reset the toast says so', (await h.toasts()).includes('Home is back to its default rows'), (await h.toasts()).join(' | '));
    await check('R: Home matches the default after Reset', ...await h.homeMatches());

    // The reset survives a reload.
    await saveJsCoverage();
    await page.reload();
    await page.waitForFunction(() => window.stremioTV?.router.current() === 'home', null, { timeout: 10000 });
    await h.openCatalogs();
    await check('R: after a reload the list is still the default and the button is not displayed',
      same(await h.listRows(), defaultRows) && hidden(await resetRow()) && same(await h.stored(), []),
      `${JSON.stringify(await h.listRows())} ${JSON.stringify(await resetRow())}`);

    // A new change after the reset stores a fresh list.
    await h.click(k('p2'));
    await check('R: a change after Reset stores a fresh list and the button comes back',
      same(await h.stored(), [CW, ...['p1', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'].map(k)]) && shown(await resetRow()),
      `${JSON.stringify(await h.stored())} ${JSON.stringify(await resetRow())}`);
    await check('R: Home matches the new change', ...await h.homeMatches());
  }

  // ---- S. Reset after a choice with a second genre source and rows of a removed add-on ----
  {
    const SA = 'org.test.sa';
    const SB = 'org.test.sb';
    const SC = 'org.test.sc';
    const sourceOf = (name, options) => ({ type: 'movie', id: 'src', name, extra: [{ name: 'genre', options }] });
    const addonA = addon(SA, 'Addon SA', [...plain(8, 'a', 'Alpha'), sourceOf('Source A', ['Drama', 'Action'])]);
    const addonB = addon(SB, 'Addon SB', [sourceOf('Source B', ['Drama', 'Comedy'])]);
    const addonC = addon(SC, 'Addon SC', plain(2, 'c', 'Gamma'));
    const [srcA, srcB] = [catalogKey(SA, 'src'), catalogKey(SB, 'src')];
    const [a1, c1] = [catalogKey(SA, 'a1'), catalogKey(SC, 'c1')];
    const dramaB = genreKey(srcB, 'Drama');
    const setAddons = (a) => page.evaluate((list) => localStorage.setItem('stv.addons', JSON.stringify(list)), a);
    const reset = async () => {
      await h.openCatalogsByRemote();
      await h.press('ArrowUp');
      await h.press('Enter');
      await page.waitForSelector('#modal-root .modal-title', { timeout: 3000 });
      await h.press('ArrowDown');
      await h.press('Enter');
      await page.waitForFunction(() => !document.querySelector('#modal-root .modal'), null, { timeout: 3000 });
    };

    // The default lists, with and without C, before any choice.
    await seed(page, [addonA, addonB]);
    await h.openCatalogs();
    const defaultAB = await h.listRows();
    await setAddons([addonA, addonB, addonC]);
    await h.openCatalogs();
    const defaultABC = await h.listRows();

    // A choice with B's genre row and C's catalog; then C is removed and a
    // toggle keeps C's key stored.
    await seed(page, [addonA, addonB, addonC], { homeRows: [srcB, dramaB, c1, a1] });
    await setAddons([addonA, addonB]);
    await h.openCatalogs();
    await h.click(srcA);
    await check('S: the choice holds B\'s genre row and the removed add-on\'s catalog',
      same(await h.stored(), [srcB, dramaB, c1, a1, srcA]), JSON.stringify(await h.stored()));

    await reset();
    await check('S: after Reset the stored list is empty (the removed add-on\'s row is forgotten)', same(await h.stored(), []),
      JSON.stringify(await h.stored()));
    const rows = await h.listRows();
    await check('S: after Reset only the first source\'s genre rows are listed, and the list is the default',
      same(rows, defaultAB) && !rows.some((r) => r.key.startsWith(`genre:${enc(srcB)}:`)), JSON.stringify(rows));
    await check('S: Home matches the default after Reset', ...await h.homeMatches());

    await setAddons([addonA, addonB, addonC]);
    await h.openCatalogs();
    await check('S: reinstalling the removed add-on brings back nothing beyond the default',
      same(await h.listRows(), defaultABC) && !(await h.onKeys()).includes(c1) && same(await h.stored(), []),
      JSON.stringify(await h.listRows()));
    await check('S: Home matches the default after the reinstall', ...await h.homeMatches());
  }

  // ---- T. Reset from a list where nothing resolves ----
  {
    const T = 'org.test.t';
    const addonsT = [addon(T, 'Addon T', plain(3))];
    await seed(page, addonsT);
    await h.openCatalogs();
    const defaultT = await h.listRows();
    await seed(page, addonsT, { homeRows: ['catalog:org.gone:movie:p1'] });
    await h.showHome();
    await check('T: Home shows the choose-rows note before Reset', (await h.homeNote()).startsWith('Nothing to show. Choose rows'),
      await h.homeNote());
    await h.openCatalogsByRemote();
    await check('T: every row is Off and the screen opens on the first row',
      (await h.onKeys()).length === 0 && (await h.focused()).part === 'main', JSON.stringify(await h.focused()));
    await h.press('ArrowUp');
    await h.press('Enter');
    await page.waitForSelector('#modal-root .modal-title', { timeout: 3000 });
    await h.press('ArrowDown');
    await h.press('Enter');
    await page.waitForFunction(() => !document.querySelector('#modal-root .modal'), null, { timeout: 3000 });
    await check('T: after Reset the list is the default', same(await h.listRows(), defaultT) && same(await h.stored(), []),
      JSON.stringify(await h.listRows()));
    const [ok, info] = await h.homeMatches();
    await check('T: after Reset Home shows the default rows', ok && same(await h.homeTitles(), ['Plain 1', 'Plain 2', 'Plain 3'])
      && (await h.homeNote()) === '', `${info} ${await h.homeNote()}`);
  }

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
