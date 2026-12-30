// Home with the rows chosen in Settings → Home catalogs, in headless Chromium,
// checked on the rendered page: the order of Continue Watching, catalog and genre
// rows; the eight-row default; catalogs that answer late, out of order, empty or
// not at all; the hero and focus while rows arrive; opening and resuming titles
// from a reordered Home; and the choice surviving a reload, a restart, a profile
// switch and add-on changes.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8087;
const B = mockAddon.BASE;
const ADDON = 'org.stremiotv.mock';
const CW = 'builtin:continue-watching';
const TWO = 'org.example.two';
const enc = encodeURIComponent;
const ck = (id, addonId = ADDON) => `catalog:${enc(addonId)}:movie:${enc(id)}`;
const gk = (sourceKey, genre) => `genre:${enc(sourceKey)}:${enc(genre)}`;
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const NOTHING_NOW = 'Nothing to show right now';
const NOTHING_CHOSEN = 'Nothing to show. Choose rows in Settings → Home catalogs';

const cat = (id, name, extra) => ({ type: 'movie', id, name, ...(extra ? { extra } : {}) });
const plain = (prefix, name, n) => Array.from({ length: n }, (_, i) => cat(`${prefix}${i + 1}`, `${name} ${i + 1}`));
// Saved progress for a movie of the mock add-on: enough for Continue Watching.
const progress = (n, over = {}) => ({
  [`movie:mock:movie${n}`]: { type: 'movie', id: `mock:movie${n}`, name: `Mock Movie ${n}`, poster: '', time: 120, duration: 1000, updatedAt: Date.now() + n, ...over },
});

// The catalog requests of a page: each one is recorded, and answered by its
// rule ('ok', 'empty', 'fail' = HTTP 500, 'abort') or held until released.
// A request is named by its catalog id, or "id|genre" when it asks for a genre.
function catalogNetwork(movies) {
  const net = { seen: [], rules: {}, gates: new Map() };
  const json = (body) => ({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
  // Each catalog answers with its own titles (catalog c3 starts at Mock Movie 4),
  // so rows can be told apart.
  const metasFor = (key) => {
    const start = Number((key.match(/(\d+)/) || [0, 0])[1]) % movies.length;
    return Array.from({ length: 5 }, (_, i) => movies[(start + i) % movies.length]);
  };
  net.reset = ({ rules = {}, hold = [] } = {}) => {
    for (const gate of net.gates.values()) gate.open('ok');
    net.gates.clear();
    net.rules = rules;
    net.seen = [];
    for (const key of hold) {
      let open;
      const promise = new Promise((r) => { open = r; });
      net.gates.set(key, { promise, open });
    }
  };
  net.release = (key, outcome = 'ok') => net.gates.get(key).open(outcome);
  net.handler = async (route) => {
    const url = route.request().url();
    const m = new URL(url).pathname.match(/\/catalog\/([^/]+)\/([^/]+?)(?:\/([^/]+))?\.json$/);
    if (!m) return route.fallback();
    const id = decodeURIComponent(m[2]);
    const genre = new URLSearchParams(m[3] || '').get('genre');
    const key = genre ? `${id}|${genre}` : id;
    net.seen.push({ key, url });
    const gate = net.gates.get(key);
    const outcome = gate ? await gate.promise : (net.rules[key] || net.rules[id] || 'ok');
    if (outcome === 'abort') return route.abort('failed');
    if (outcome === 'fail') return route.fulfill({ status: 500, headers: { 'Access-Control-Allow-Origin': '*' }, body: 'down' });
    return route.fulfill(json({ metas: outcome === 'empty' ? [] : metasFor(key) }));
  };
  return net;
}

// Everything a check needs to know about the Home on screen.
function homeState(page) {
  return page.evaluate(() => {
    const scr = document.querySelector('#screens .screen:not(.hidden)');
    const rows = scr?.querySelector('.home-rows');
    const secs = rows ? [...rows.querySelectorAll(':scope > .row-section')] : [];
    const title = (s) => s.querySelector('h2.row-title').firstChild.textContent.trim();
    const a = document.activeElement;
    const fsec = a?.closest?.('.row-section');
    const hero = scr?.querySelector('.hero-content');
    return {
      screen: window.stremioTV.router.current(),
      titles: secs.map(title),
      subs: secs.map((s) => s.querySelector('.row-sub')?.textContent || ''),
      loading: secs.filter((s) => s.querySelector('.meta-row > .empty-note')).map(title),
      cards: secs.map((s) => s.querySelectorAll('.meta-card').length),
      note: rows?.querySelector(':scope > .empty-note')?.textContent || '',
      focusId: a?._meta?.id || '',
      focusRow: fsec && rows?.contains(fsec) ? title(fsec) : '',
      focusCard: fsec ? [...fsec.querySelectorAll('.meta-card')].indexOf(a) : -1,
      focusInRail: !!a?.closest?.('#sidebar'),
      focusScreen: a?.dataset?.screen || '',
      focusInHero: !!(hero && hero.contains(a)),
      heroId: hero?.dataset.id || '',
      heroHidden: hero ? hero.classList.contains('hidden') : true,
      browsing: !!scr?.classList.contains('browsing'),
      playLabel: hero?.querySelector('.hero-play')?.textContent.trim() || '',
    };
  });
}

// Opens the UI with the mock add-on's manifest seeded, and returns the helpers
// the flows share.
async function homeSession(cleanup) {
  const session = await openUi({ uiPort: UI_PORT, cleanup });
  const { page } = session;
  const manifest = await (await fetch(`${B}/manifest.json`)).json();
  const movies = (await (await fetch(`${B}/catalog/movie/mock-movies.json`)).json()).metas;
  const net = catalogNetwork(movies);
  cleanup(() => net.reset());
  await page.route('**/catalog/**', net.handler);

  const addon = (catalogs, { id = ADDON, name = 'Mock Addon', base = B } = {}) => ({
    transportUrl: `${base}/manifest.json`,
    manifest: id === ADDON ? { ...manifest, catalogs } : { id, name, version: '1.0.0', resources: ['catalog'], types: ['movie'], catalogs },
  });
  const seed = ([addons, settings]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify(addons));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify(settings));
  };
  await page.addInitScript(seed, [[addon(plain('c', 'Cat', 2))], { trailerPreviews: 'off' }]);
  await page.goto(session.url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  const state = () => homeState(page);
  // Polls the page until pred holds (or the time is up); the last state is
  // returned either way, for the check and its message.
  const waitState = async (pred, timeout = 5000, p = page) => {
    const end = Date.now() + timeout;
    let s = await homeState(p);
    while (!pred(s) && Date.now() < end) {
      await p.waitForTimeout(50);
      s = await homeState(p);
    }
    return s;
  };
  // Every catalog row has filled or left.
  const settled = async (p = page) => {
    const s = await waitState((x) => x.loading.length === 0, 10000, p);
    await p.waitForTimeout(200);
    return s.loading.length ? s : homeState(p);
  };
  const show = (name) => page.evaluate((n) => window.stremioTV.router.show(n), name);
  const press = async (key, wait = 300) => { await page.keyboard.press(key); await page.waitForTimeout(wait); };
  // Stores add-ons, the row choice (undefined: none) and the main profile's
  // progress, sets the network's rules and holds, and shows Home.
  const openHome = async ({ addons, homeRows, library = {}, rules, hold } = {}) => {
    await page.evaluate(([a, s, lib]) => {
      localStorage.setItem('stv.addons', JSON.stringify(a));
      localStorage.setItem('stv.settings', JSON.stringify(s));
      localStorage.setItem('stv.library', JSON.stringify(lib));
    }, [addons, { trailerPreviews: 'off', ...(homeRows === undefined ? {} : { homeRows }) }, library]);
    net.reset({ rules, hold });
    await show('home');
  };
  return { ...session, manifest, movies, net, addon, seed, state, waitState, settled, show, press, openHome };
}

flow('home rows: order, Continue Watching, genre rows and the default', async ({ check, cleanup }) => {
  const { pageErrors, saveJsCoverage, net, addon, settled, openHome } = await homeSession(cleanup);

  // ---- A: Continue Watching where it was put, with saved progress ----
  const three = [addon(plain('c', 'Cat', 3))];
  const cw = progress(12);
  const placed = [
    ['first', [CW, ck('c1'), ck('c2')], ['Continue Watching', 'Cat 1', 'Cat 2']],
    ['in the middle', [ck('c1'), CW, ck('c2')], ['Cat 1', 'Continue Watching', 'Cat 2']],
    ['last', [ck('c1'), ck('c2'), CW], ['Cat 1', 'Cat 2', 'Continue Watching']],
    ['left out', [ck('c1'), ck('c2')], ['Cat 1', 'Cat 2']],
  ];
  for (const [where, homeRows, expected] of placed) {
    await openHome({ addons: three, homeRows, library: cw });
    const s = await settled();
    await check(`with progress, Continue Watching ${where}: the rows are in the chosen order`,
      eq(s.titles, expected) && s.cards.every((n) => n > 0), JSON.stringify(s));
  }
  await openHome({ addons: three, library: cw });
  let s = await settled();
  await check('with progress and no choice: Continue Watching comes first, then the catalogs',
    eq(s.titles, ['Continue Watching', 'Cat 1', 'Cat 2', 'Cat 3']), JSON.stringify(s.titles));

  // ---- B: the same choices without progress ----
  for (const [where, homeRows, expected] of placed) {
    await openHome({ addons: three, homeRows });
    s = await settled();
    const rest = expected.filter((t) => t !== 'Continue Watching');
    await check(`without progress, Continue Watching ${where}: no Continue Watching row and no gap`,
      eq(s.titles, rest) && s.cards.length === rest.length && s.cards.every((n) => n > 0) && !s.note
      && pageErrors.length === 0, JSON.stringify(s));
  }
  await openHome({ addons: three });
  s = await settled();
  await check('without progress and no choice: just the catalogs',
    eq(s.titles, ['Cat 1', 'Cat 2', 'Cat 3']), JSON.stringify(s.titles));
  await openHome({ addons: three, homeRows: [CW] });
  s = await settled();
  await check('only Continue Watching chosen and no progress: Home says to choose rows',
    s.titles.length === 0 && s.note.startsWith(NOTHING_CHOSEN), JSON.stringify(s));

  // ---- C: built-in, catalog and genre rows mixed ----
  const genres = cat('gen', 'Genres', [{ name: 'genre', options: ['Drama', 'Comedy', 'Action'] }]);
  const newest = cat('req', 'New', [{ name: 'genre', options: ['2024', '2023'], isRequired: true }]);
  const mixed = [addon([...plain('c', 'Cat', 2), genres, newest])];
  await openHome({
    addons: mixed,
    homeRows: [gk(ck('gen'), 'Drama'), ck('c1'), CW, gk(ck('gen'), 'Action'), ck('req'), ck('c2'), ck('gen')],
    library: cw,
  });
  s = await settled();
  await check('mixed rows: genre, catalog, Continue Watching, genre, catalog render in that order',
    eq(s.titles, ['Drama', 'Cat 1', 'Continue Watching', 'Action', 'New', 'Cat 2', 'Genres']), JSON.stringify(s.titles));
  await check('mixed rows: a catalog row reads "movie · Mock Addon"', s.subs[1] === 'movie · Mock Addon' && s.subs[5] === 'movie · Mock Addon',
    JSON.stringify(s.subs));
  await check('mixed rows: a genre row reads "movie · Mock Addon", with no "from …"',
    s.subs[0] === 'movie · Mock Addon' && s.subs[3] === 'movie · Mock Addon' && !s.subs.some((x) => x.includes('from')), JSON.stringify(s.subs));
  await check('mixed rows: a catalog that needs a genre names its first option',
    s.subs[4] === 'movie · 2024 · Mock Addon', JSON.stringify(s.subs));
  await check('mixed rows: that catalog is asked for its first option',
    net.seen.some((r) => r.key === 'req|2024' && r.url.includes('/catalog/movie/req/genre=2024.json'))
    && !net.seen.some((r) => r.key === 'req'), JSON.stringify(net.seen.map((r) => r.url)));
  await check('mixed rows: the genre rows ask their catalog for the genre',
    net.seen.some((r) => r.url.includes('/catalog/movie/gen/genre=Drama.json'))
    && net.seen.some((r) => r.url.includes('/catalog/movie/gen/genre=Action.json')), JSON.stringify(net.seen.map((r) => r.url)));

  // ---- E: the default eight skip catalogs that can never be fetched ----
  const noOptions = [cat('r1', 'Needs Genre 1', [{ name: 'genre', isRequired: true }]), cat('r2', 'Needs Genre 2', [{ name: 'genre', isRequired: true }])];
  const normal = plain('n', 'Normal', 10);
  const eGenres = cat('gen', 'Genres', [{ name: 'genre', options: ['Drama', 'Action'] }]);
  await openHome({ addons: [addon([...noOptions, ...normal, eGenres])] });
  s = await settled();
  await check('no choice: catalogs that need a genre with no options are skipped and do not use up the eight',
    eq(s.titles, [...normal.slice(0, 8).map((c) => c.name), 'Drama', 'Action']), JSON.stringify(s.titles));
  await check('no choice: the unfetchable catalogs are never asked for',
    !net.seen.some((r) => r.key.startsWith('r')), JSON.stringify(net.seen.map((r) => r.key)));
  await openHome({ addons: [addon([...noOptions, ...normal, eGenres])], homeRows: [...normal.map((c) => ck(c.id)), ck('gen')] });
  s = await settled();
  await check('a chosen list of eleven catalogs shows eleven rows',
    eq(s.titles, [...normal.map((c) => c.name), 'Genres']), JSON.stringify(s.titles));

  // ---- F: the genre rows' catalog beyond the first eight ----
  const nine = plain('p', 'Plain', 9);
  const fGenres = cat('gen', 'Genres', [{ name: 'genre', options: ['Drama', 'Comedy', 'Thriller', 'Horror'] }]);
  const fAddons = [addon([...nine, fGenres])];
  await openHome({ addons: fAddons });
  s = await settled();
  await check('no choice: genre rows show though their catalog is ninth or later, and that catalog has no row',
    eq(s.titles, [...nine.slice(0, 8).map((c) => c.name), 'Drama', 'Comedy', 'Thriller']), JSON.stringify(s.titles));
  await openHome({ addons: fAddons, homeRows: [ck('p1'), gk(ck('gen'), 'Drama'), gk(ck('gen'), 'Comedy'), ck('p2')] });
  s = await settled();
  await check('a chosen list with genre rows but not their catalog shows no genre rows',
    eq(s.titles, ['Plain 1', 'Plain 2']), JSON.stringify(s.titles));
  await openHome({
    addons: fAddons,
    homeRows: [
      ck('p1'),
      gk('catalog:org.gone:movie:x', 'Drama'), // orphaned: its add-on is gone
      gk(ck('gen'), 'Action'), // stale: the catalog no longer offers Action
      gk(ck('gen'), 'Horror'), // not one of the genre rows
      'genre:', 'genre:%E0%A4%A:Drama', 'catalog:a:b', 'catalog:%:movie:x', '', 42, null, { key: 'x' }, ['genre'],
      ck('p2'), ck('p2'), ck('gen'),
    ],
  });
  s = await settled();
  await check('orphaned, stale and malformed keys render nothing; the rest keep their order',
    eq(s.titles, ['Plain 1', 'Plain 2', 'Genres']) && pageErrors.length === 0, `${JSON.stringify(s.titles)} ${pageErrors.join('; ')}`);

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

flow('home rows: responses in any order, and catalogs that fail', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, net, addon, state, waitState, settled, press, openHome } = await homeSession(cleanup);

  // ---- D: rows keep their places whatever order the catalogs answer in ----
  const four = [addon(plain('c', 'Cat', 4))];
  const order = ['Cat 1', 'Cat 2', 'Continue Watching', 'Cat 3', 'Cat 4'];
  for (const [label, releases] of [['reverse', ['c4', 'c3', 'c2', 'c1']], ['shuffled', ['c2', 'c4', 'c1', 'c3']]]) {
    await openHome({ addons: four, homeRows: [ck('c1'), ck('c2'), CW, ck('c3'), ck('c4')], library: progress(12), hold: ['c1', 'c2', 'c3', 'c4'] });
    let s = await state();
    await check(`${label}: every row is in place before any catalog answers`,
      eq(s.titles, order) && eq(s.loading, ['Cat 1', 'Cat 2', 'Cat 3', 'Cat 4']) && s.cards[2] === 1, JSON.stringify(s));
    for (const id of releases) {
      const name = `Cat ${id.slice(1)}`;
      net.release(id);
      s = await waitState((x) => !x.loading.includes(name));
      await check(`${label}: after ${name} answers the order is unchanged`,
        eq(s.titles, order) && !s.loading.includes(name) && s.cards[order.indexOf(name)] === 5, JSON.stringify(s));
    }
    s = await settled();
    await check(`${label}: the final order is the stored order`, eq(s.titles, order) && s.loading.length === 0, JSON.stringify(s));
  }

  // ---- G: failing and empty catalogs ----
  const six = [addon(plain('c', 'Cat', 6))];
  const allSix = plain('c', 'Cat', 6).map((c) => ck(c.id));
  await openHome({ addons: six, homeRows: allSix, rules: { c2: 'fail', c3: 'abort', c4: 'empty' } });
  let s = await settled();
  await check('a failing, an aborted and an empty catalog leave; the others stay in order with no note',
    eq(s.titles, ['Cat 1', 'Cat 5', 'Cat 6']) && !s.note, JSON.stringify(s));

  await openHome({ addons: six, homeRows: allSix.slice(0, 3), rules: { c1: 'empty', c2: 'empty' }, hold: ['c3'] });
  await waitState((x) => eq(x.titles, ['Cat 3']));
  await page.waitForTimeout(300);
  s = await state();
  await check('every catalog empty: no note while one is still loading', eq(s.titles, ['Cat 3']) && !s.note, JSON.stringify(s));
  net.release('c3', 'empty');
  s = await waitState((x) => !!x.note);
  await check('every catalog empty: once the last answers, Home says there is nothing to show right now',
    s.titles.length === 0 && s.note.startsWith(NOTHING_NOW), JSON.stringify(s));

  await openHome({ addons: six, homeRows: allSix.slice(0, 3), rules: { c1: 'fail', c2: 'abort', c3: 'fail' } });
  s = await settled();
  await check('every catalog failing: Home says there is nothing to show right now',
    s.titles.length === 0 && s.note.startsWith(NOTHING_NOW), JSON.stringify(s));

  await openHome({ addons: six, homeRows: [ck('c1'), CW, ck('c2')], library: progress(12), rules: { c1: 'fail', c2: 'fail' } });
  s = await settled();
  await check('every catalog failing with progress: Continue Watching stays and there is no note',
    eq(s.titles, ['Continue Watching']) && !s.note, JSON.stringify(s));

  await openHome({ addons: six, homeRows: [ck('c1'), ck('c2')], rules: { c1: 'fail', c2: 'fail' } });
  s = await settled();
  await check('two chosen catalogs failing: no other catalog takes their place',
    s.titles.length === 0 && s.note.startsWith(NOTHING_NOW)
    && eq(net.seen.map((r) => r.key).sort(), ['c1', 'c2']), `${JSON.stringify(s)} ${JSON.stringify(net.seen.map((r) => r.key))}`);

  // From the empty Home the remote still reaches the rail and Settings.
  await press('ArrowDown');
  s = await state();
  await check('empty Home: an arrow key moves focus to the side rail', s.focusInRail, JSON.stringify(s));
  for (let i = 0; i < 8 && (await state()).focusScreen !== 'settings'; i++) await press('ArrowDown', 150);
  await press('Enter', 500);
  s = await state();
  await check('empty Home: Settings opens from the rail', s.screen === 'settings', JSON.stringify(s));

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

flow('home rows: the hero, focus and the remote on a reordered Home', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, net, addon, state, waitState, settled, press, openHome } = await homeSession(cleanup);
  const three = [addon(plain('c', 'Cat', 3))];
  const twoTitles = { ...progress(12), ...progress(13) };
  const cwIds = ['mock:movie13', 'mock:movie12']; // newest first

  // ---- H1: Continue Watching first ----
  await openHome({ addons: three, homeRows: [CW, ck('c1'), ck('c2')], library: progress(12) });
  let s = await waitState((x) => !x.heroHidden && x.heroId === 'mock:movie12');
  await check('Continue Watching first: focus is on its first card and the hero describes it',
    s.focusRow === 'Continue Watching' && s.focusCard === 0 && s.heroId === 'mock:movie12' && !s.heroHidden && !s.browsing, JSON.stringify(s));
  await check('Continue Watching first: the hero offers Resume', s.playLabel.startsWith('Resume'), s.playLabel);

  // ---- H2: a catalog row arrives above Continue Watching before any key ----
  const middle = [ck('c1'), CW, ck('c2')];
  await openHome({ addons: three, homeRows: middle, library: twoTitles, hold: ['c1', 'c2'] });
  s = await waitState((x) => x.focusRow === 'Continue Watching');
  await check('catalog first, still loading: focus starts on a Continue Watching card',
    s.focusRow === 'Continue Watching' && cwIds.includes(s.focusId), JSON.stringify(s));
  net.release('c1');
  s = await waitState((x) => x.focusRow === 'Cat 1' && x.heroId === 'mock:movie2' && !x.heroHidden && !x.browsing);
  await check('catalog first: when it arrives focus moves up to its first card, the hero describes it and browsing is off',
    s.focusRow === 'Cat 1' && s.focusCard === 0 && s.focusId === 'mock:movie2' && s.heroId === 'mock:movie2' && !s.heroHidden && !s.browsing,
    JSON.stringify(s));
  net.release('c2');
  await settled();

  // ---- H3: after a key press focus stays where the user put it ----
  await openHome({ addons: three, homeRows: middle, library: twoTitles, hold: ['c1', 'c2'] });
  await waitState((x) => x.focusRow === 'Continue Watching');
  await press('ArrowRight');
  s = await state();
  await check('catalog first, still loading: Right moves along Continue Watching',
    s.focusRow === 'Continue Watching' && s.focusCard === 1 && s.browsing, JSON.stringify(s));
  net.release('c1');
  await waitState((x) => !x.loading.includes('Cat 1'));
  await page.waitForTimeout(400);
  s = await state();
  await check('after a key press: the row arriving above leaves focus on Continue Watching, still browsing',
    s.focusRow === 'Continue Watching' && s.focusCard === 1 && s.focusId === cwIds[1] && s.browsing, JSON.stringify(s));
  net.release('c2');
  await settled();

  // ---- H4: the row above fails, Continue Watching becomes the first row ----
  await openHome({ addons: three, homeRows: middle, library: twoTitles, hold: ['c1'] });
  s = await waitState((x) => x.focusRow === 'Continue Watching' && x.loading.length === 1);
  await check('first catalog still loading: Continue Watching is a lower row (browsing)',
    s.focusRow === 'Continue Watching' && s.browsing, JSON.stringify(s));
  net.release('c1', 'fail');
  s = await waitState((x) => !x.browsing && !x.heroHidden && x.heroId === x.focusId);
  await check('first catalog failed: Continue Watching is the first row, browsing is off and the hero describes the focused card',
    eq(s.titles, ['Continue Watching', 'Cat 2']) && s.focusRow === 'Continue Watching' && cwIds.includes(s.focusId)
    && s.heroId === s.focusId && !s.heroHidden && !s.browsing, JSON.stringify(s));

  // ---- H4b: nothing watched, so nothing on Home can take focus when it opens ----
  await openHome({ addons: three, homeRows: [ck('c1'), ck('c2')], hold: ['c1', 'c2'] });
  s = await waitState((x) => x.loading.length === 2);
  await check('no Continue Watching, catalogs still loading: focus is not on a card', s.focusRow === '', JSON.stringify(s));
  net.release('c2');
  net.release('c1');
  s = await waitState((x) => x.focusRow === 'Cat 1' && !x.heroHidden && x.heroId === x.focusId);
  await check('when the rows arrive Home takes focus on its top row and the hero describes that card',
    s.focusRow === 'Cat 1' && s.focusCard === 0 && !s.browsing && !s.heroHidden && s.heroId === s.focusId, JSON.stringify(s));
  // The rail was chosen with the remote: it keeps focus.
  await openHome({ addons: three, homeRows: [ck('c1'), ck('c2')], hold: ['c1', 'c2'] });
  await waitState((x) => x.loading.length === 2);
  await press('ArrowLeft');
  await press('ArrowDown');
  s = await state();
  const railItem = s.focusScreen;
  await check('with the catalogs still loading the remote moves on the rail', s.focusInRail && !!railItem, JSON.stringify(s));
  net.release('c1');
  net.release('c2');
  s = await settled();
  await check('after a key press the arriving rows leave focus on the rail',
    s.focusInRail && s.focusScreen === railItem && eq(s.titles, ['Cat 1', 'Cat 2']), JSON.stringify(s));

  // ---- H5: moving between rows ----
  await openHome({ addons: three, homeRows: middle, library: progress(12) });
  s = await waitState((x) => x.focusRow === 'Cat 1' && x.heroId === 'mock:movie2' && !x.heroHidden);
  await check('rows settled: focus on the first row\'s first card, not browsing', s.focusRow === 'Cat 1' && s.focusCard === 0 && !s.browsing, JSON.stringify(s));
  await press('ArrowDown');
  s = await state();
  await check('Down: Continue Watching, browsing', s.focusRow === 'Continue Watching' && s.browsing, JSON.stringify(s));
  await press('ArrowDown');
  s = await state();
  await check('Down: the last row, browsing', s.focusRow === 'Cat 2' && s.browsing, JSON.stringify(s));
  const last = s.focusId;
  await press('ArrowDown');
  s = await state();
  await check('Down on the last row stays on it', s.focusRow === 'Cat 2' && s.focusId === last && !s.focusInRail, JSON.stringify(s));
  await press('ArrowUp');
  await press('ArrowUp');
  // Up lands on the geometrically nearest card of the first row; the hero follows it.
  s = await waitState((x) => x.focusRow === 'Cat 1' && x.heroId === x.focusId);
  await check('Up twice: back on the first row, browsing off, the hero follows',
    s.focusRow === 'Cat 1' && !s.browsing && s.heroId === s.focusId, JSON.stringify(s));
  const onTop = s.focusId;
  await press('ArrowUp');
  s = await state();
  await check('Up from the first row reaches the hero buttons', s.focusInHero, JSON.stringify(s));
  await press('ArrowDown');
  s = await state();
  await check('Down from the hero returns to the same card', s.focusRow === 'Cat 1' && s.focusId === onTop, JSON.stringify(s));
  for (let i = 0; i < 5 && (await state()).focusCard > 0; i++) await press('ArrowLeft');
  s = await state();
  await check('Left along the first row reaches its first card', s.focusRow === 'Cat 1' && s.focusCard === 0, JSON.stringify(s));
  await press('ArrowLeft');
  s = await state();
  await check('Left from the first card reaches the side rail', s.focusInRail, JSON.stringify(s));
  // The rail is entered at its Home item, which sits level with the hero, so
  // Right lands on the hero's buttons (or the row): either way back on Home.
  await press('ArrowRight');
  s = await state();
  await check('Right from the rail comes back to Home', !s.focusInRail && (s.focusRow === 'Cat 1' || s.focusInHero), JSON.stringify(s));

  // ---- I: opening and resuming from a reordered Home ----
  await openHome({ addons: three, homeRows: middle, library: progress(12) });
  await waitState((x) => x.focusRow === 'Cat 1' && x.heroId === 'mock:movie2' && !x.heroHidden);
  await press('ArrowDown');
  await press('ArrowDown');
  const before = await state();
  await press('Enter', 100);
  await page.waitForSelector('.screen:not(.hidden) .detail-title', { timeout: 5000 }).catch(() => null);
  s = await state();
  const detailTitle = await page.locator('.screen:not(.hidden) .detail-title').textContent().catch(() => '');
  await check('OK on a catalog card opens its page', s.screen === 'detail' && detailTitle.includes(before.focusId.replace('mock:movie', 'Mock Movie ')),
    `${s.screen} ${detailTitle} ${before.focusId}`);
  await press('Escape', 500);
  s = await state();
  await check('Back returns to Home with focus on that card and the rows unchanged',
    s.screen === 'home' && s.focusRow === 'Cat 2' && s.focusId === before.focusId && eq(s.titles, before.titles), JSON.stringify(s));

  await press('ArrowUp');
  s = await state();
  await check('Up: a Continue Watching card that is not on the first row', s.focusRow === 'Continue Watching' && s.titles[0] === 'Cat 1', JSON.stringify(s));
  await press('Enter', 100);
  const modalTitle = await page.waitForFunction(() => {
    const t = [...document.querySelectorAll('.modal .modal-title')].at(-1)?.textContent.trim() || '';
    return t.startsWith('Streams') && document.querySelector('.modal .list-item') ? t : null;
  }, null, { timeout: 10000 }).then((h) => h.jsonValue()).catch(() => '');
  await check('OK on that card resumes: the streams of the title open', modalTitle.startsWith('Streams — Mock Movie 12'), modalTitle);
  while (await page.locator('.modal').count()) await press('Escape', 200);

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

flow('home rows: the choice survives a reload, a restart, a profile switch and add-on changes', async ({ check, cleanup }) => {
  const {
    page, browser, url, pageErrors, saveJsCoverage, net, addon, seed, settled, show, openHome,
  } = await homeSession(cleanup);
  const three = [addon(plain('c', 'Cat', 3))];
  const chosen = [ck('c2'), CW, ck('c1')];

  // ---- J: reload, restart, profiles ----
  await openHome({ addons: three, homeRows: chosen, library: progress(12) });
  let s = await settled();
  await check('the stored order renders', eq(s.titles, ['Cat 2', 'Continue Watching', 'Cat 1']), JSON.stringify(s.titles));
  await saveJsCoverage();
  await page.reload();
  await page.waitForSelector('.screen:not(.hidden) .home-rows .row-section', { timeout: 10000 });
  s = await settled();
  await check('after a reload the stored order renders again', eq(s.titles, ['Cat 2', 'Continue Watching', 'Cat 1']), JSON.stringify(s.titles));

  // A fresh start with only the settings and the add-ons.
  const settingsNow = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings')));
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  cleanup(() => context.close());
  const fresh = await context.newPage();
  fresh.on('pageerror', (e) => pageErrors.push(e.message));
  await fresh.route('**/catalog/**', net.handler);
  await fresh.addInitScript(seed, [three, settingsNow]);
  net.reset();
  await fresh.goto(url);
  await fresh.waitForSelector('.screen:not(.hidden) .home-rows .row-section', { timeout: 10000 });
  s = await settled(fresh);
  await check('a fresh start with the same settings and add-ons shows the same rows (no progress there)',
    eq(s.titles, ['Cat 2', 'Cat 1']), JSON.stringify(s.titles));
  await context.close();

  // Another profile: the same rows, its own Continue Watching.
  const kid = await page.evaluate(() => window.stremioTV.Profiles.add('Kid'));
  await page.evaluate((id) => window.stremioTV.Profiles.setActive(id), kid.id);
  await show('home');
  s = await settled();
  await check('another profile without progress: the same catalog rows, no Continue Watching',
    eq(s.titles, ['Cat 2', 'Cat 1']), JSON.stringify(s.titles));
  await page.evaluate(([id, lib]) => localStorage.setItem(`stv.p.${id}.library`, JSON.stringify(lib)), [kid.id, progress(13)]);
  await show('home');
  s = await settled();
  const cwCards = () => page.evaluate(() => [...document.querySelectorAll('#screens .screen:not(.hidden) .row-section')]
    .filter((sec) => sec.querySelector('h2.row-title').firstChild.textContent.trim() === 'Continue Watching')
    .flatMap((sec) => [...sec.querySelectorAll('.meta-card')].map((c) => c._meta.id)));
  await check('another profile with its own progress: its Continue Watching in the same place',
    eq(s.titles, ['Cat 2', 'Continue Watching', 'Cat 1']) && eq(await cwCards(), ['mock:movie13']), `${JSON.stringify(s.titles)} ${JSON.stringify(await cwCards())}`);
  await page.evaluate(() => window.stremioTV.Profiles.setActive('main'));
  await show('home');
  s = await settled();
  await check('back on the main profile: its own Continue Watching, same rows',
    eq(s.titles, ['Cat 2', 'Continue Watching', 'Cat 1']) && eq(await cwCards(), ['mock:movie12']), `${JSON.stringify(s.titles)} ${JSON.stringify(await cwCards())}`);
  await page.evaluate((id) => window.stremioTV.Profiles.remove(id), kid.id);

  // ---- K: add-ons removed, reinstalled elsewhere, catalogs dropped, shared ids ----
  const TWO_BASE = 'http://two.test';
  const MOVED_BASE = 'http://two-moved.test';
  const main = (catalogs = plain('c', 'Cat', 2)) => addon(catalogs);
  const two = (base) => addon([cat('c1', 'Cat 1'), cat('x1', 'X 1')], { id: TWO, name: 'Second Addon', base });
  const kRows = [ck('c1'), ck('x1', TWO), CW, ck('c2')];
  await openHome({ addons: [main(), two(TWO_BASE)], homeRows: kRows, library: progress(12) });
  s = await settled();
  await check('rows from two add-ons in the chosen order', eq(s.titles, ['Cat 1', 'X 1', 'Continue Watching', 'Cat 2']), JSON.stringify(s.titles));
  await openHome({ addons: [main()], homeRows: kRows, library: progress(12) });
  s = await settled();
  await check('the add-on of a chosen row removed: the row is skipped, the rest keep their order',
    eq(s.titles, ['Cat 1', 'Continue Watching', 'Cat 2']), JSON.stringify(s.titles));
  await openHome({ addons: [main(), two(MOVED_BASE)], homeRows: kRows, library: progress(12) });
  s = await settled();
  await check('reinstalled at another address: the row is back in its place',
    eq(s.titles, ['Cat 1', 'X 1', 'Continue Watching', 'Cat 2'])
    && net.seen.some((r) => r.url.startsWith(`${MOVED_BASE}/catalog/movie/x1`)), `${JSON.stringify(s.titles)} ${JSON.stringify(net.seen.map((r) => r.url))}`);
  await openHome({ addons: [main([cat('c1', 'Cat 1')]), two(MOVED_BASE)], homeRows: kRows, library: progress(12) });
  s = await settled();
  await check('a catalog gone from its manifest: its row is gone', eq(s.titles, ['Cat 1', 'X 1', 'Continue Watching']), JSON.stringify(s.titles));
  await openHome({ addons: [main(), two(TWO_BASE)], homeRows: [ck('c1'), ck('c1', TWO)] });
  s = await settled();
  await check('the same catalog id on two add-ons: two rows, each with its add-on\'s name',
    eq(s.titles, ['Cat 1', 'Cat 1']) && eq(s.subs, ['movie · Mock Addon', 'movie · Second Addon'])
    && net.seen.some((r) => r.url.startsWith(`${B}/catalog/movie/c1`)) && net.seen.some((r) => r.url.startsWith(`${TWO_BASE}/catalog/movie/c1`)),
    `${JSON.stringify(s)} ${JSON.stringify(net.seen.map((r) => r.url))}`);

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

flow('home rows: long lists, the request cap, genre sources and stored junk', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, net, addon, state, waitState, settled, openHome } = await homeSession(cleanup);
  const keysSeen = () => net.seen.map((r) => r.key);
  // Waits until at least n catalog requests were made, then a short settle
  // so any request beyond them would show up too.
  const requested = async (n) => {
    const end = Date.now() + 5000;
    while (net.seen.length < n && Date.now() < end) await page.waitForTimeout(50);
    await page.waitForTimeout(300);
    return keysSeen();
  };
  const twenty = plain('c', 'Cat', 20);
  const ids = twenty.map((c) => c.id);
  const names = twenty.map((c) => c.name);
  const twentyAddons = [addon(twenty)];
  const twentyRows = ids.map((id) => ck(id));

  // ---- L: at most thirteen catalogs are asked for at once, in row order ----
  await openHome({ addons: twentyAddons, homeRows: twentyRows, hold: ids });
  let s = await waitState((x) => x.titles.length === 20);
  await check('twenty rows, all held: every section is there in order, each showing Loading…',
    eq(s.titles, names) && eq(s.loading, names), JSON.stringify(s));
  let seen = await requested(13);
  await check('twenty rows, all held: exactly the first thirteen catalogs are asked for',
    eq(seen, ids.slice(0, 13)), JSON.stringify(seen));
  net.release('c5');
  await waitState((x) => !x.loading.includes('Cat 5'));
  seen = await requested(14);
  await check('one row fills: exactly one more catalog is asked for, the fourteenth',
    eq(seen, ids.slice(0, 14)), JSON.stringify(seen));
  net.release('c1', 'fail');
  net.release('c2', 'empty');
  s = await waitState((x) => !x.titles.includes('Cat 1') && !x.titles.includes('Cat 2'));
  seen = await requested(16);
  await check('a failing and an empty row: the fifteenth and sixteenth are asked for, no more',
    seen.length === 16 && eq(seen.slice(14).sort(), ['c15', 'c16']), JSON.stringify(seen));
  await check('a failing and an empty row: both sections leave, the rest keep their order',
    eq(s.titles, names.slice(2)) && eq(s.loading, names.slice(2).filter((n) => n !== 'Cat 5')), JSON.stringify(s));
  for (const id of ids.slice(2)) if (id !== 'c5') net.release(id);
  s = await settled();
  seen = keysSeen();
  await check('everything released: the remaining rows are filled, in the stored order',
    eq(s.titles, names.slice(2)) && s.cards.every((n) => n === 5) && !s.note, JSON.stringify(s));
  await check('everything released: each of the twenty catalogs was asked for exactly once',
    seen.length === 20 && eq([...seen].sort(), [...ids].sort()), JSON.stringify(seen));

  // The default Home (eight catalogs and the genre rows) asks for all of them at once.
  const dGenres = cat('gen', 'Genres', [{ name: 'genre', options: ['Drama', 'Comedy', 'Action', 'Thriller', 'Sci-Fi'] }]);
  const dKeys = [...ids.slice(0, 8), 'gen|Drama', 'gen|Comedy', 'gen|Action', 'gen|Thriller', 'gen|Sci-Fi'];
  await openHome({ addons: [addon([...twenty.slice(0, 8), dGenres])], hold: dKeys });
  s = await waitState((x) => x.titles.length === 13);
  seen = await requested(13);
  await check('no choice, all held: the thirteen default rows are all asked for at once',
    s.loading.length === 13 && eq([...seen].sort(), [...dKeys].sort()), `${JSON.stringify(s.titles)} ${JSON.stringify(seen)}`);
  net.reset();
  await settled();

  // ---- M: no "nothing to show" note while a row is still waiting or held ----
  const emptyRules = Object.fromEntries(ids.map((id) => [id, 'empty']));
  await openHome({ addons: twentyAddons, homeRows: twentyRows, rules: emptyRules, hold: ids.slice(0, 13) });
  seen = await requested(13);
  s = await state();
  await check('twenty empty rows, the first thirteen held: all twenty sections wait, no note',
    eq(seen, ids.slice(0, 13)) && eq(s.loading, names) && !s.note, `${JSON.stringify(s)} ${JSON.stringify(seen)}`);
  for (const id of ids.slice(0, 12)) net.release(id, 'empty');
  await waitState((x) => eq(x.titles, ['Cat 13']) && net.seen.length === 20);
  await page.waitForTimeout(300);
  s = await state();
  await check('every row empty but the last held one: no note yet',
    eq(s.titles, ['Cat 13']) && !s.note && net.seen.length === 20, `${JSON.stringify(s)} ${JSON.stringify(keysSeen())}`);
  net.release('c13', 'empty');
  s = await waitState((x) => !!x.note);
  await check('the last row settles empty: Home says there is nothing to show right now',
    s.titles.length === 0 && s.note.startsWith(NOTHING_NOW), JSON.stringify(s));

  // ---- N: Continue Watching as row fifteen, behind fourteen held catalogs ----
  const fourteen = ids.slice(0, 14);
  await openHome({ addons: twentyAddons, homeRows: [...fourteen.map((id) => ck(id)), CW], library: progress(12), hold: fourteen });
  s = await waitState((x) => x.titles.length === 15 && x.cards[14] === 1);
  seen = await requested(13);
  await check('Continue Watching fifteenth, catalogs held: it is already shown at the end',
    eq(s.titles, [...names.slice(0, 14), 'Continue Watching']) && s.cards[14] === 1 && s.loading.length === 14
    && eq(seen, ids.slice(0, 13)), `${JSON.stringify(s)} ${JSON.stringify(seen)}`);
  for (const id of fourteen) net.release(id);
  s = await settled();
  await check('Continue Watching fifteenth: once every catalog answers the rows are in order and filled',
    eq(s.titles, [...names.slice(0, 14), 'Continue Watching']) && s.cards.every((n) => n > 0)
    && eq([...keysSeen()].sort(), [...fourteen].sort()) && pageErrors.length === 0, `${JSON.stringify(s)} ${pageErrors.join('; ')}`);

  // ---- O: genre rows keep their catalog when the add-on order changes ----
  const TWO_BASE = 'http://two.test';
  const aAddon = addon([cat('ga', 'A catalog', [{ name: 'genre', options: ['Drama', 'Comedy'] }])]);
  const bAddon = addon([cat('gb', 'B catalog', [{ name: 'genre', options: ['Drama', 'Action'] }])], { id: TWO, name: 'Second Addon', base: TWO_BASE });
  const oRows = [ck('ga'), gk(ck('ga'), 'Drama'), ck('gb', TWO)];
  const aDrama = `${B}/catalog/movie/ga/genre=Drama.json`;
  const fromA = (x) => x.subs[1] === 'movie · Mock Addon';
  for (const [label, addons] of [['A first', [aAddon, bAddon]], ['B moved first', [bAddon, aAddon]]]) {
    await openHome({ addons, homeRows: oRows });
    s = await settled();
    seen = net.seen.map((r) => r.url);
    await check(`genre row from A, ${label}: the rows are A catalog, Drama, B catalog`,
      eq(s.titles, ['A catalog', 'Drama', 'B catalog']) && s.cards.every((n) => n === 5), JSON.stringify(s));
    await check(`genre row from A, ${label}: Drama names add-on A and asks A's catalog for Drama`,
      fromA(s) && seen.includes(aDrama) && !seen.some((u) => u.includes('/gb/genre=')), `${JSON.stringify(s.subs)} ${JSON.stringify(seen)}`);
  }
  await openHome({ addons: [bAddon, aAddon] });
  s = await settled();
  seen = net.seen.map((r) => r.url);
  await check('no choice with B first: the genre rows come from B',
    eq(s.titles, ['B catalog', 'A catalog', 'Drama', 'Action']) && s.subs[2] === 'movie · Second Addon' && s.subs[3] === 'movie · Second Addon'
    && seen.includes(`${TWO_BASE}/catalog/movie/gb/genre=Drama.json`) && !seen.some((u) => u.includes('/ga/genre=')),
    `${JSON.stringify(s)} ${JSON.stringify(seen)}`);

  // ---- P: a stored list with no text in it is no choice ----
  const three = [addon(plain('c', 'Cat', 3))];
  await openHome({ addons: three, homeRows: [null, 5, {}] });
  s = await settled();
  await check('a stored list of only non-strings: the default Home', eq(s.titles, ['Cat 1', 'Cat 2', 'Cat 3']) && !s.note, JSON.stringify(s));
  await openHome({ addons: three, homeRows: ['nonsense'] });
  s = await settled();
  await check('a stored list of text that resolves to nothing: Home says to choose rows',
    s.titles.length === 0 && s.note.startsWith(NOTHING_CHOSEN), JSON.stringify(s));

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
