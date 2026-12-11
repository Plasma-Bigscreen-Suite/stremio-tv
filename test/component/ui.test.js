// End-to-end "remote control" test: drives the whole UI with arrow keys in
// headless Chromium against the local mock addon.
//   npm run test:component     (HEADED=1 to watch, SHOTS=1 for screenshots)

const path = require('path');
const fs = require('fs');
const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8099;
const SHOT_DIR = process.env.SHOT_DIR || path.join(__dirname, '..', 'shots');

flow('remote-control UI flow', async ({ check, cleanup }) => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const { page, pageErrors, saveJsCoverage, url } = await openUi({
    uiPort: UI_PORT,
    launchArgs: ['--autoplay-policy=no-user-gesture-required'],
    pageOptions: { permissions: ['clipboard-read', 'clipboard-write'] },
    cleanup,
  });

  const shot = async (name) => {
    if (process.env.SHOTS) await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  };
  const key = async (k, times = 1, delay = 120) => {
    for (let i = 0; i < times; i++) { await page.keyboard.press(k); await page.waitForTimeout(delay); }
  };
  // A held key: the second keydown carries repeat, as a remote's auto-repeat does.
  const holdKey = async (k) => {
    await page.keyboard.down(k);
    await page.waitForTimeout(150);
    await page.keyboard.down(k);
    await page.waitForTimeout(150);
    await page.keyboard.up(k);
    await page.waitForTimeout(300);
  };
  const focusedText = () => page.evaluate(() => document.activeElement?.textContent?.trim().slice(0, 60) || '');
  const focusedClass = () => page.evaluate(() => document.activeElement?.className || '');

  // Seed the mock addon + skip first-run before the app boots.
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    if (window !== window.top) return; // not in the (fake) YouTube frame
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    // Trailers would start during any pause and swallow the next key; the
    // trailer checks turn them on.
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
    // a Stremio session saved by 0.6.1 or earlier
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('stv.auth', JSON.stringify({ authKey: 'legacyKey', email: 'old@example.com' }));
      sessionStorage.setItem('seeded', '1');
    }
  }, [manifest, mockAddon.BASE]);

  // Offline stand-in for api.strem.io, recording what it is asked.
  const stremioApi = [];
  await page.route('https://api.strem.io/api/**', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    stremioApi.push({ type: body.type, authKey: body.authKey });
    const result = body.type === 'Login' ? { authKey: 'sessionKey' }
      : body.type === 'AddonCollectionGet' ? { addons: [{ transportUrl: `${mockAddon.BASE}/manifest.json`, manifest }] }
      : {};
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result }) });
  });

  // Offline stand-in for YouTube's embedded player: reports "playing" to a
  // page that is listening, or an embedding error for ids starting mockBroken.
  await page.route('https://www.youtube-nocookie.com/embed/**', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<body style="background:#246"><script>
      const id = location.pathname.split('/').pop();
      addEventListener('message', (e) => {
        const d = JSON.parse(e.data);
        if (d.event === 'command') document.body.dataset[d.func] = '1';
        if (d.event !== 'listening') return;
        parent.postMessage(JSON.stringify(id.startsWith('mockBroken')
          ? { event: 'onError', info: 150 } : { event: 'infoDelivery', info: { playerState: 1, currentTime: 0 } }), '*');
      });
    </script></body>`,
  }));
  const trailers = (on) => page.evaluate((v) => window.stremioTV.Storage.setSettings({ trailerPreviews: v }), on ? 'sound' : 'off');
  const TRAILER_WAIT = 3800; // dwell (3 s) + meta fetch + fade

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  await page.waitForTimeout(400);

  // ---- Home renders + something is focused ----
  await check('home shows mock catalog rows', await page.locator('h2.row-title').count() >= 2);
  await check('a card is focused on boot', (await focusedClass()).includes('meta-card'), await focusedText());
  await shot('01-home');

  // ---- Past the first row the hero gives way to three rows ----
  const browsing = () => page.evaluate(() => document.querySelector('.home-screen').classList.contains('browsing'));
  // Which of the three lanes (0 top … 2 bottom) the focused row sits in, and
  // the one above it; null when off the lane grid.
  const lanes = () => page.evaluate(() => {
    if (!document.activeElement.closest(".row-section")) return { focused: null, outside: document.activeElement.className };
    const safeY = innerHeight * 0.05;
    const lane = (innerHeight - safeY) / 3;
    const laneOf = (sec) => {
      if (!sec) return null;
      const n = (sec.getBoundingClientRect().top - safeY) / lane;
      return Math.abs(n - Math.round(n)) < 0.03 ? Math.round(n) : +n.toFixed(2);
    };
    const sec = document.activeElement.closest('.row-section');
    return { focused: laneOf(sec), above: laneOf(sec.previousElementSibling) };
  });
  await check('the first row sits in the bottom lane under the hero', (await lanes()).focused === 2, JSON.stringify(await lanes()));
  await key('ArrowDown', 1, 0);
  await page.waitForTimeout(150);
  const midway = (await lanes()).focused;
  await check('the rows glide to the next lane rather than jump', typeof midway === 'number' && midway > 1.05 && midway < 2.95, String(midway));
  await page.waitForTimeout(800);
  await check('Down past the first row hides the hero', await browsing());
  await check('the focused row moves to the middle lane, the first row to the top', JSON.stringify(await lanes()) === '{"focused":1,"above":0}', JSON.stringify(await lanes()));
  const fullRows = await page.evaluate(() => [...document.querySelectorAll('.home-screen .row-section')].filter((sec) => {
    const r = sec.querySelector('.meta-card .poster')?.getBoundingClientRect();
    return r && r.top >= 0 && r.bottom <= innerHeight;
  }).length);
  await check('three rows fit on screen while browsing', fullRows >= 3, `${fullRows} rows`);
  await check('genre rows are listed', (await page.locator('.home-screen h2.row-title').allTextContents()).some((t) => t.startsWith('Drama')));
  await shot('01b-home-browsing');
  await key('ArrowDown');
  await page.waitForTimeout(800);
  await check('each Down keeps the focused row in the middle lane', JSON.stringify(await lanes()) === '{"focused":1,"above":0}', JSON.stringify(await lanes()));
  const rowCount = await page.locator('.home-screen .row-section').count();
  await key('ArrowDown', rowCount, 150);
  await page.waitForTimeout(900);
  await check('Down on the last row stays there', await page.evaluate(() => !!document.activeElement.closest('.row-section') && !document.activeElement.closest('.row-section').nextElementSibling), await focusedText());
  await check('the last row also stops in the middle lane', (await lanes()).focused === 1, JSON.stringify(await lanes()));
  await key('ArrowUp', rowCount - 2, 150);
  await page.waitForTimeout(800);
  await check('Up keeps the focused row in the middle lane', JSON.stringify(await lanes()) === '{"focused":1,"above":0}', JSON.stringify(await lanes()));
  await key('ArrowUp');
  await page.waitForTimeout(800);
  await check('Up to the first row brings the hero back', !(await browsing()), await focusedText());
  await check('the first row is back in the bottom lane', (await lanes()).focused === 2, JSON.stringify(await lanes()));

  // ---- Focus zoom: animated once the app has settled ----
  await page.waitForFunction(() => document.documentElement.classList.contains('motion'), null, { timeout: 8000 }).catch(() => {});
  const poster = () => page.evaluate(() => {
    const cs = getComputedStyle(document.activeElement.querySelector('.poster'));
    return { scale: new DOMMatrix(cs.transform).a, transition: cs.transitionDuration };
  });
  await check('card focus animates once the app has settled', (await poster()).transition !== '0s', JSON.stringify(await poster()));
  await key('ArrowRight');
  const midZoom = (await poster()).scale;
  await page.waitForTimeout(400);
  const zoom = (await poster()).scale;
  await check('the focused card grows', zoom > 1.12, String(zoom));
  await check('the zoom animates in', midZoom < zoom, `${midZoom} -> ${zoom}`);
  await key('ArrowLeft');
  await page.waitForTimeout(400);

  // ---- Trailer previews ----
  await trailers(true);
  await key('ArrowRight');
  await key('ArrowLeft');
  await page.waitForTimeout(400);
  await check('no trailer before resting on a title', (await page.locator('.hero-trailer.on').count()) === 0);
  await page.waitForTimeout(TRAILER_WAIT);
  await check('resting on a first-row title plays its trailer in the hero', (await page.locator('.hero-trailer.on').count()) === 1);
  await check('a trailer that cannot be embedded falls back to the next',
    (await page.locator('.hero-trailer .trailer-frame').getAttribute('src').catch(() => '')).includes('/mockTrailer'),
    await page.locator('.hero-trailer .trailer-frame').first().getAttribute('src').catch(() => 'none'));
  await check('the hero trailer leaves focus on the card', (await focusedClass()).includes('meta-card'), await focusedText());
  await shot('01c-home-trailer');
  await key('ArrowUp');
  await check('the trailer keeps playing on the hero buttons', (await page.locator('.hero-trailer.on').count()) === 1);
  await key('ArrowRight', 2);
  await check('the hero has a Trailer button after Play and Details', (await focusedText()) === 'Trailer', await focusedText());
  await key('Enter');
  await page.waitForTimeout(800);
  await check('the Trailer button plays it full screen', (await page.locator('.trailer-stage.on').count()) === 1);
  const stageTitle = await page.locator('.trailer-stage .title-text').textContent().catch(() => '');
  await check('the full-screen trailer names the title', stageTitle === 'Mock Movie 1', stageTitle);
  await shot('01d-home-trailer-full');
  await key('ArrowLeft');
  await page.waitForTimeout(700);
  await check('a key closes the full-screen trailer', (await page.locator('.trailer-stage').count()) === 0);
  await check('the key that closes it does not move focus', (await focusedText()) === 'Trailer', await focusedText());
  await key('Enter');
  await page.waitForTimeout(800);
  await check('the Trailer button plays it again', (await page.locator('.trailer-stage.on').count()) === 1);
  await holdKey('Escape');
  await page.waitForTimeout(400);
  await check('a held Back closes the full-screen trailer', (await page.locator('.trailer-stage').count()) === 0);
  await check('a held Back on the trailer stays on Home, with no exit prompt',
    (await focusedText()) === 'Trailer' && (await page.locator('.modal-backdrop').count()) === 0, await focusedText());
  await key('ArrowDown');
  await key('ArrowRight');
  await check('moving on stops the trailer', (await page.locator('.hero-trailer.on').count()) === 0);
  await key('ArrowLeft');
  // down to a row of movies (the mock series has no trailer)
  let downs = 0;
  do { await key('ArrowDown'); downs++; } while (!(await focusedText()).startsWith('Mock Movie') && downs < 5);
  await page.waitForTimeout(TRAILER_WAIT + 400);
  const previewing = () => page.evaluate(() => document.querySelector('.home-screen').classList.contains('previewing'));
  await check('below the first row the trailer plays in the hero', (await previewing()) && (await page.locator('.hero-trailer.on').count()) === 1);
  const heroTitle = await page.locator('.hero-content .title-text').textContent().catch(() => '');
  await check('the hero comes back for that title', heroTitle && (await focusedText()).includes(heroTitle), `${heroTitle} / ${await focusedText()}`);
  await check('its row slides down to the bottom lane', (await lanes()).focused === 2, JSON.stringify(await lanes()));
  await check('the rows above it fade out', await page.evaluate(() =>
    getComputedStyle(document.activeElement.closest('.row-section').previousElementSibling).opacity === '0'));
  await check('no full-screen trailer on Home', (await page.locator('.trailer-stage').count()) === 0);
  await shot('01e-home-trailer-preview');
  const beforeKey = await focusedText();
  await key('ArrowRight');
  await page.waitForTimeout(800);
  await check('moving on ends the preview', !(await previewing()) && (await page.locator('.hero-trailer.on').count()) === 0);
  await check('the key still moves focus', (await focusedText()) !== beforeKey, await focusedText());
  await check('the rows slide back: focused row in the middle lane', (await lanes()).focused === 1, JSON.stringify(await lanes()));
  await check('the rows above show again', await page.evaluate(() =>
    getComputedStyle(document.activeElement.closest('.row-section').previousElementSibling).opacity === '1'));
  await key('ArrowLeft');
  await trailers(false);
  await key('ArrowUp', downs);
  await page.waitForTimeout(800);

  // ---- Arrow key navigation within a row ----
  const before = await focusedText();
  await key('ArrowRight');
  const after = await focusedText();
  await check('ArrowRight moves to the next card', before !== after, `${before} -> ${after}`);
  await key('ArrowLeft');
  await check('ArrowLeft moves back', (await focusedText()) === before);

  // ---- Hero follows focus (debounced) and is one press Up ----
  const heroId = () => page.evaluate(() => document.querySelector('.screen:not(.hidden) .hero-content')?.dataset.id || '');
  await page.waitForTimeout(600);
  await check('hero shows the focused title', (await heroId()) === 'mock:movie1', await heroId());
  await key('ArrowRight');
  await check('hero waits while focus is moving (debounce)', (await heroId()) === 'mock:movie1', await heroId());
  await page.waitForTimeout(700);
  await check('hero updates when focus moves along the row', (await heroId()) === 'mock:movie2', await heroId());
  await check('hero shows the title name', (await page.locator('.hero-content .title-text').textContent()).includes('Mock Movie 2'));
  await key('ArrowUp');
  await check('Up from the row reaches the hero Play button', (await focusedClass()).includes('hero-play'), await focusedText());
  await key('ArrowRight');
  await check('Details sits next to Play', (await focusedClass()).includes('hero-details'), await focusedText());
  await key('Enter');
  await page.waitForSelector('.detail-title', { timeout: 10000 });
  await check('hero Details opens the focused title', (await page.locator('.detail-title').textContent()).includes('Mock Movie 2'));
  await key('Escape');
  await page.waitForTimeout(300);
  await check('Back returns to the hero button', (await focusedClass()).includes('hero-details'), await focusedText());
  // A held Back goes back once, not on to the exit prompt on Home.
  await key('Enter');
  await page.waitForSelector('.detail-title', { timeout: 10000 });
  await holdKey('Escape');
  await check('a held Back goes back one screen', (await focusedClass()).includes('hero-details'), await focusedText());
  await check('a held Back does not go on to the exit prompt', (await page.locator('.modal-backdrop').count()) === 0);
  // The mouse's Back button goes back like the remote's, not through the page history.
  await key('Enter');
  await page.waitForSelector('.detail-title', { timeout: 10000 });
  const mouseUp = (button) => page.evaluate((b) => {
    const e = new MouseEvent('mouseup', { button: b, bubbles: true, cancelable: true });
    document.activeElement.dispatchEvent(e);
    return e.defaultPrevented;
  }, button);
  await check('other mouse buttons are left alone', !(await mouseUp(0)));
  await page.waitForTimeout(300);
  await check('other mouse buttons do not go back', (await page.locator('.detail-title').count()) > 0);
  await check('the mouse Back button is not left to the page history', await mouseUp(3));
  await page.waitForTimeout(300);
  await check('the mouse Back button goes back one screen', (await focusedClass()).includes('hero-details'), await focusedText());
  await key('ArrowDown');
  await check('Down from the hero returns to the card it shows', (await focusedText()).includes('Mock Movie 2'), await focusedText());
  await key('ArrowLeft');
  await page.waitForTimeout(400);

  // ---- Left from leftmost card reaches the nav rail, on the current screen ----
  await key('ArrowLeft');
  await check('sidebar reachable with Left', (await focusedClass()).includes('sidebar-item'), await focusedText());
  await check('the rail opens on the current screen (Home)', (await focusedText()) === 'Home', await focusedText());
  await key('ArrowLeft');
  await check('Left on the rail stays on the rail', (await focusedText()) === 'Home', await focusedText());
  await key('ArrowDown', 10, 60);
  await check('Down at the bottom of the rail stays on the rail', (await focusedClass()).includes('sidebar-item'), await focusedText());
  await page.evaluate(() => document.querySelector('[data-screen="home"]').focus());
  await shot('02-sidebar');

  // ---- Sidebar -> Discover ----
  await page.evaluate(() => document.querySelector('[data-screen="discover"]').focus());
  await key('Enter');
  await page.waitForSelector('.meta-grid .meta-card', { timeout: 10000 });
  await check('discover grid renders', await page.locator('.meta-grid .meta-card').count() >= 10);
  await shot('03-discover');

  // Discover: no trailer by itself, and nothing between a title and the
  // row below it; OK asks what to do with the title.
  await page.evaluate(() => document.querySelector('.meta-grid .meta-card').focus());
  await page.waitForTimeout(TRAILER_WAIT + 400);
  await check('Discover does not start trailers by itself', (await page.locator('.trailer-stage').count()) === 0);
  const discoverCard = await focusedText();
  await key('ArrowDown');
  await check('Down from a title goes to the title below',
    (await focusedClass()).includes('meta-card') && (await focusedText()) !== discoverCard, await focusedText());
  await key('ArrowUp');
  await check('Up returns to the title', (await focusedText()) === discoverCard, await focusedText());
  await key('Enter');
  await page.waitForSelector('.modal .list-item');
  const choices = await page.locator('.modal .list-item .li-title').allTextContents();
  await check('OK on a title offers Play, its trailer and Details',
    JSON.stringify(choices) === JSON.stringify(['Play', 'Play trailer', 'Details']), choices.join(' | '));
  await check('Play is the default choice', (await focusedText()).startsWith('Play') && !(await focusedText()).includes('trailer'), await focusedText());
  await shot('03a-discover-choice');
  await key('ArrowDown');
  await key('Enter');
  await page.waitForTimeout(800);
  await check('Play trailer plays it full screen', (await page.locator('.trailer-stage.on').count()) === 1);
  await check('the trailer is the chosen title\'s',
    discoverCard.includes(await page.locator('.trailer-stage .title-text').textContent().catch(() => '?')));
  await shot('03b-discover-trailer');
  await key('Escape');
  await page.waitForTimeout(700);
  await check('Back closes the trailer and returns to the title',
    (await page.locator('.trailer-stage').count()) === 0 && (await focusedText()) === discoverCard, await focusedText());
  await key('Enter');
  await page.waitForSelector('.modal .list-item');
  await key('Enter'); // Play
  await page.waitForSelector('.modal .list-item .li-sub', { timeout: 10000 });
  await page.waitForFunction(() => document.querySelector('.modal .modal-title')?.textContent.startsWith('Streams'));
  await check('Play goes straight to the streams', (await page.locator('.modal .modal-title').textContent()).includes(discoverCard.slice(0, 12)));
  await key('Escape');
  await page.waitForTimeout(300);

  // ---- Catalog picker modal ----
  await page.evaluate(() => document.querySelector('.selector-bar .btn').focus());
  await key('Enter');
  await page.waitForSelector('.modal');
  await check('catalog picker opens', await page.locator('.modal .list-item').count() >= 2);
  await key('ArrowDown');
  await key('Escape');
  await check('Back closes the modal', (await page.locator('.modal').count()) === 0);

  // ---- Open a movie detail ----
  await page.evaluate(() => document.querySelector('.meta-grid .meta-card').focus());
  await key('Enter');
  await page.waitForSelector('.modal .list-item');
  await key('ArrowDown', 2);
  await check('Details is the last choice', (await focusedText()).startsWith('Details'), await focusedText());
  await key('Enter');
  await page.waitForSelector('.detail-title', { timeout: 10000 });
  await check('detail screen shows title', (await page.locator('.detail-title').textContent()).includes('Mock Movie'));
  await check('play button focused', (await focusedText()).includes('Play'));
  await shot('04-detail');

  // ---- Streams picker ----
  await key('Enter');
  await page.waitForSelector('.modal .list-item', { timeout: 10000 });
  const streamCount = await page.locator('.modal .list-item').count();
  await check('stream picker lists mock streams', streamCount >= 2, `${streamCount} streams`);
  await check('torrent stream marked unplayable (no server set)',
    (await page.locator('.modal').textContent()).includes('streaming server'));
  await shot('05-streams');

  // ---- Play + player behaviour ----
  await key('Enter'); // first stream = playable webm
  await page.waitForSelector('#player-root:not(.hidden) video', { timeout: 10000 });
  await page.waitForFunction(() => {
    const v = document.querySelector('#player-root video');
    return v && v.currentTime > 0.5;
  }, { timeout: 15000 });
  await check('video is actually playing', true);
  await shot('06-player');

  // OK toggles pause
  await key('Enter');
  await check('OK pauses', await page.evaluate(() => document.querySelector('#player-root video').paused));
  await key('Enter');
  await check('OK resumes', !(await page.evaluate(() => document.querySelector('#player-root video').paused)));

  // Backgrounding the app pauses playback and stays paused on return
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(300);
  await check('hiding the app pauses playback', await page.evaluate(() => document.querySelector('#player-root video').paused));
  await check('paused overlay is shown', await page.evaluate(() => document.getElementById('player-root').classList.contains('show-controls')));
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(6000); // longer than the 5s auto-hide
  await check('stays paused after returning', await page.evaluate(() => document.querySelector('#player-root video').paused));
  await check('overlay stays visible while paused', await page.evaluate(() => document.getElementById('player-root').classList.contains('show-controls')));
  await key('Enter'); // focused Play button resumes
  await page.waitForTimeout(300);
  await check('OK resumes after background pause', !(await page.evaluate(() => document.querySelector('#player-root video').paused)));
  await key('Escape'); // hide controls, back to lean-back mode
  await page.waitForTimeout(300);

  // Right seeks forward (commit happens after ~650ms)
  const t0 = await page.evaluate(() => document.querySelector('#player-root video').currentTime);
  await key('ArrowRight', 2, 200);
  await page.waitForTimeout(1000);
  const t1 = await page.evaluate(() => document.querySelector('#player-root video').currentTime);
  await check('ArrowRight seeks forward ~20s', t1 > t0 + 15, `${t0.toFixed(1)} -> ${t1.toFixed(1)}`);
  const playerHas = (c) => page.evaluate((cls) => document.getElementById('player-root').classList.contains(cls), c);
  await key('ArrowLeft');
  await check('ArrowLeft scrubs in seek mode', await playerHas('show-seek'));
  await holdKey('Escape');
  await check('a held Back in seek mode ends the scrub', !(await playerHas('show-seek')));
  await check('a held Back in seek mode stays in the player', !(await playerHas('hidden')));

  // Down reveals controls; buttons navigable
  await key('ArrowDown');
  await check('controls overlay appears', await page.evaluate(() => document.getElementById('player-root').classList.contains('show-controls')));
  await check('a player button is focused', (await focusedClass()).includes('player-btn'), await focusedText());
  await key('ArrowRight');
  await check('arrow moves between player buttons', (await focusedText()).includes('Subtitles'), await focusedText());
  await shot('07-player-controls');

  // Subtitles menu lists the addon subtitle
  await key('Enter');
  await page.waitForSelector('.modal');
  const subText = await page.locator('.modal').textContent();
  await check('subtitle menu lists addon subtitle', subText.includes('ENG'), subText.slice(0, 80));
  await page.waitForTimeout(200);
  await key('ArrowDown');
  await key('Enter'); // pick ENG
  await page.waitForTimeout(800);
  await check('addon subtitle track active', await page.evaluate(() => {
    const v = document.querySelector('#player-root video');
    return [...v.textTracks].some((t) => t.mode === 'showing');
  }));

  // The mouse's Back button does what Back does: here, hide the controls
  await check('the mouse Back button in the player is not left to the page history', await mouseUp(3));
  await page.waitForTimeout(300);
  await check('the mouse Back button hides the player controls, as Back does',
    !(await playerHas('show-controls')) && !(await playerHas('hidden')));
  await key('ArrowDown');
  // Back hides controls, then exits the player; a held Back only hides them
  await holdKey('Escape');
  await check('Back hides controls', !(await page.evaluate(() => document.getElementById('player-root').classList.contains('show-controls'))));
  await check('a held Back stays in the player', !(await page.evaluate(() => document.getElementById('player-root').classList.contains('hidden'))));
  await key('Escape');
  await page.waitForTimeout(400);
  await check('Back exits player', await page.evaluate(() => document.getElementById('player-root').classList.contains('hidden')));
  await check('returns to detail screen', await page.locator('.detail-title').count() > 0);

  // ---- Continue watching got recorded ----
  const lib = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.library') || '{}'));
  await check('watch progress saved', Object.values(lib).some((e) => e.time > 5), JSON.stringify(Object.values(lib)[0] || {}).slice(0, 100));
  await check('resume button appears on detail', (await page.locator('.screen:not(.hidden)').textContent()).includes('Resume'));
  await shot('08-detail-resume');

  // ---- Resume replays the stream used last time; Other streams asks ----
  const saved = Object.values(lib)[0] || {};
  await check('the stream is saved with the progress', (saved.source?.url || '').endsWith('/sample.webm') && saved.source.title === 'Mock HD',
    JSON.stringify(saved.source || null));
  // the sample is 30 s long: put the saved position where a resume seeks to
  await page.evaluate(() => {
    const lib = JSON.parse(localStorage.getItem('stv.library'));
    for (const e of Object.values(lib)) e.time = 12;
    localStorage.setItem('stv.library', JSON.stringify(lib));
    return window.stremioTV.router.refresh();
  });
  await check('Resume is focused', (await focusedText()).startsWith('Resume'), await focusedText());
  await key('Enter');
  await page.waitForSelector('#player-root:not(.hidden) video', { timeout: 10000 });
  await check('Resume starts playing without asking for a stream', (await page.locator('.modal').count()) === 0);
  await page.waitForFunction(() => document.querySelector('#player-root video')?.currentTime > 12, { timeout: 15000 });
  await check('Resume continues from the saved position', true);
  await key('Escape');
  await page.waitForTimeout(300);
  if (!(await page.evaluate(() => document.getElementById('player-root').classList.contains('hidden')))) await key('Escape');
  await page.waitForTimeout(400);
  await key('ArrowRight');
  await check('Other streams sits next to Resume', (await focusedText()) === 'Other streams', await focusedText());
  await key('Enter');
  await page.waitForSelector('.modal .list-item', { timeout: 10000 });
  await check('Other streams opens the stream list', (await page.locator('.modal .list-item').count()) >= 2);
  await key('Escape');
  await page.waitForTimeout(300);
  // a saved link that has expired: the stream list comes up instead
  await page.evaluate((base) => {
    const lib = JSON.parse(localStorage.getItem('stv.library'));
    for (const e of Object.values(lib)) e.source.url = `${base}/expired.webm`;
    localStorage.setItem('stv.library', JSON.stringify(lib));
    return window.stremioTV.router.refresh();
  }, mockAddon.BASE);
  await check('Resume is focused again', (await focusedText()).startsWith('Resume'), await focusedText());
  await key('Enter');
  await page.waitForSelector('.modal .modal-hint', { timeout: 15000 });
  await check('an expired saved stream falls back to the stream list',
    (await page.locator('.modal .modal-hint').textContent()).includes('no longer available')
      && (await page.locator('.modal .list-item').count()) >= 2);
  await check('the player is closed behind it', await page.evaluate(() => document.getElementById('player-root').classList.contains('hidden')));
  await key('Escape');
  await page.waitForTimeout(300);

  // ---- Back to home; series flow ----
  await key('Escape');
  await page.waitForTimeout(300);
  await page.evaluate(() => document.querySelector('[data-screen="home"]').focus());
  await key('Enter');
  await page.waitForSelector('.meta-card');
  await check('continue watching row on home', (await page.locator('.screen:not(.hidden)').textContent()).includes('Continue Watching'));
  await check('continue watching uses wide cards with progress',
    await page.locator('.screen:not(.hidden) .meta-card.wide .progress-strip').count() > 0);
  await page.waitForTimeout(600);
  await shot('08b-home-continue');

  // Series detail: seasons + episodes
  await page.evaluate(() => {
    [...document.querySelectorAll('.screen:not(.hidden) .meta-card')].find((c) => c.textContent.includes('Mock Series'))?.focus();
  });
  await check('series card focused', (await focusedText()).includes('Mock Series'));
  await key('Enter');
  await page.waitForSelector('.episode-item', { timeout: 10000 });
  await check('episode list renders', await page.locator('.episode-item').count() === 3);
  const chipNames = await page.locator('.season-chip').allTextContents();
  await check('an announced season without air dates is not listed',
    JSON.stringify(chipNames) === JSON.stringify(['Season 1', 'Season 2']), chipNames.join(' | '));
  await page.waitForFunction(() => document.querySelector('.episode-thumb')?.style.backgroundImage.includes('backdrop.png'), undefined, { timeout: 5000 }).catch(() => {});
  await check('an episode whose still is missing shows the backdrop instead',
    await page.evaluate(() => document.querySelector('.episode-thumb').style.backgroundImage.includes('backdrop.png')),
    await page.evaluate(() => document.querySelector('.episode-thumb').style.backgroundImage));
  await check('episode stills have a size', await page.evaluate(() => document.querySelector('.episode-thumb').offsetHeight > 100));
  {
    const before = await page.evaluateHandle(() => document.activeElement);
    await page.evaluate(() => [...document.querySelectorAll('.season-chip')].pop().focus());
    await key('ArrowRight');
    await check('Right on the last season stays on it', (await focusedText()) === 'Season 2', await focusedText());
    await before.evaluate((node) => node.focus());
  }
  await check('detail shows when the next episode airs',
    ((await page.locator('.detail-body .next-episode').textContent().catch(() => '')) || '').includes('S2 E3'),
    await page.locator('.detail-body .next-episode').textContent().catch(() => 'missing'));
  await page.waitForTimeout(300);
  await check('series Play starts at the first episode', (await focusedText()).includes('Play S1 E1'), await focusedText());
  await key('ArrowDown');
  await check('Down reaches the season chips', (await focusedClass()).includes('season-chip'), await focusedText());
  await key('ArrowRight');
  await key('Enter');
  await check('a season chip switches the episodes', (await page.locator('.episode-item').first().textContent()).includes('Season 2'));
  await check('focus stays on the season chip', (await focusedText()) === 'Season 2', await focusedText());
  await key('ArrowDown');
  await check('Down reaches the episode cards', (await focusedClass()).includes('episode-item'), await focusedText());
  await page.waitForTimeout(300);
  await shot('09-series');

  // ---- Type-anywhere search: pressing a letter jumps into Search ----
  await page.keyboard.type('m');
  await page.waitForSelector('.osk-rows', { timeout: 5000 });
  await check('typing anywhere opens the search keyboard', true);
  await page.waitForTimeout(300);
  await page.keyboard.type('ock s', { delay: 80 });
  await check('typed characters captured', (await page.locator('.osk-display').textContent()).includes('mock s'));

  // Backspace edits the query instead of closing the keyboard
  await key('Backspace');
  await page.waitForTimeout(150);
  await check('keyboard stays open on Backspace', (await page.locator('.osk-rows').count()) === 1);
  const afterBs = await page.locator('.osk-display').textContent();
  await check('Backspace deleted one character', afterBs.includes('mock') && !afterBs.includes('mock s'), afterBs.trim());

  // Live results while typing (no Done needed)
  await page.keyboard.type('series', { delay: 80 }); // query: "mock series"
  await page.waitForTimeout(1400); // debounce + fetch
  await check('live results appear while typing', (await page.locator('.screen:not(.hidden)').textContent()).includes('Mock Series'));
  await check('top matches list the series while typing',
    (await page.locator('.search-match').allTextContents()).some((t) => t.includes('Mock Series')));
  await shot('10-osk');

  // Paste with Ctrl+V
  await page.evaluate(() => navigator.clipboard.writeText('PASTED'));
  await page.keyboard.press('Control+v');
  await page.waitForTimeout(400);
  await check('Ctrl+V pastes from clipboard', (await page.locator('.osk-display').textContent()).includes('mock seriesPASTED'));
  await check('a Paste key exists on the keyboard', await page.evaluate(() =>
    [...document.querySelectorAll('.osk-key')].some((k) => k.textContent === 'Paste')));
  await key('Backspace', 6, 60); // remove PASTED again

  // Done -> results kept, focus lands on a result
  await page.evaluate(() => {
    const keys = [...document.querySelectorAll('.osk-key')];
    keys.find((k) => k.textContent === 'Done').focus();
  });
  await key('Enter');
  await page.waitForTimeout(1200);
  const searchText = await page.locator('.screen:not(.hidden)').textContent();
  await check('search finds the series', searchText.includes('Mock Series'), searchText.slice(0, 120));
  await check('a top match is focused after Done', (await focusedClass()).includes('search-match'), await focusedText());
  await shot('11-search-results');

  // ---- Remote only: → from the keyboard reaches the matches, OK opens one ----
  await page.evaluate(() => [...document.querySelectorAll('.osk-key')].find((k) => k.textContent === '0').focus());
  await key('ArrowRight');
  await check('→ from the keyboard moves into the top matches', (await focusedClass()).includes('search-match'), await focusedText());
  await key('Enter');
  await page.waitForSelector('.detail-title', { timeout: 10000 });
  await check('OK on a top match opens its detail page', (await page.locator('.detail-title').textContent()).includes('Mock'));
  await check('the search was saved to history', await page.evaluate(() =>
    JSON.parse(localStorage.getItem('stv.searchHistory') || '[]')[0] === 'mock series'));
  await key('Escape');
  await page.waitForTimeout(300);
  await check('Back returns to the search with the query kept', (await page.locator('.osk-display').textContent()).includes('mock series'));

  // ---- Recent searches: an empty query lists them; OK reruns one ----
  await page.evaluate(() => document.querySelector('[data-screen="search"]').focus());
  await key('Enter');
  await page.waitForSelector('.search-recent', { timeout: 5000 });
  await check('recent searches are listed', (await page.locator('.search-recent').first().textContent()).includes('mock series'));
  await page.evaluate(() => document.querySelector('.search-recent').focus());
  await key('Enter');
  await page.waitForSelector('.search-match', { timeout: 8000 });
  await check('OK on a recent search runs it again', (await page.locator('.osk-display').textContent()).includes('mock series'));
  await check('focus lands on the first match', (await focusedClass()).includes('search-match'), await focusedText());
  await shot('12-search-history');

  // ---- Settings + addons reachable ----
  await page.evaluate(() => document.querySelector('[data-screen="settings"]').focus());
  await key('Enter');
  await page.waitForSelector('.list-item');
  await check('settings renders', (await page.locator('.screen:not(.hidden)').textContent()).includes('Streaming server'));
  await shot('12c-settings');
  await page.evaluate(() => document.querySelector('[data-screen="library"]').focus());
  await key('Enter');
  await page.waitForSelector('.meta-grid .meta-card', { timeout: 5000 });
  await check('library lists the watched title', (await page.locator('.meta-grid .meta-card').first().textContent()).includes('Mock Movie 1'));
  await check('library card is focused', (await focusedClass()).includes('meta-card'), await focusedText());
  await page.waitForTimeout(300);
  await shot('12d-library');
  await page.evaluate(() => document.querySelector('[data-screen="addons"]').focus());
  await key('Enter');
  await page.waitForTimeout(400);
  const addonsText = await page.locator('.screen:not(.hidden)').textContent();
  await check('addons screen lists mock addon', addonsText.includes('Mock Addon'));
  await check('addons screen has add-by-URL', addonsText.includes('Add addon by URL'));

  // ---- Stremio account: signed in for the import only ----
  await check('a session saved by an older version is logged out at start',
    stremioApi.some((c) => c.type === 'Logout' && c.authKey === 'legacyKey'), JSON.stringify(stremioApi));
  await check('…and removed from storage', await page.evaluate(() => localStorage.getItem('stv.auth') === null));
  stremioApi.length = 0;
  const imported = await page.evaluate(async () =>
    (await import('/ui/js/stremio-api.js')).importAccountAddons('me@example.com', 'secret').then((a) => a.length));
  await page.waitForTimeout(200);
  await check('importing returns the account\'s addons', imported === 1, String(imported));
  await check('the import session is logged out right after',
    JSON.stringify(stremioApi.map((c) => c.type)) === '["Login","AddonCollectionGet","Logout"]'
      && stremioApi[2].authKey === 'sessionKey', JSON.stringify(stremioApi));
  await check('nothing about the account is stored', await page.evaluate(() =>
    !Object.keys(localStorage).some((k) => /sessionKey|me@example\.com|secret/.test(localStorage.getItem(k)))));
  await shot('12-addons');

  // ---- Like / dislike on the title page ----
  const rating = (id) => page.evaluate((key) => JSON.parse(localStorage.getItem('stv.ratings') || '{}')[key]?.value || 0, `movie:${id}`);
  await page.evaluate(() => window.stremioTV.router.show('detail', { type: 'movie', id: 'mock:movie2' }));
  await page.waitForSelector('.screen:not(.hidden) .rate-btn');
  await page.evaluate(() => document.querySelector('.screen:not(.hidden) .rate-btn[data-rating="1"]').focus());
  await key('Enter');
  await check('Like is stored with the title\'s genres', (await rating('mock:movie2')) === 1
    && await page.evaluate(() => JSON.parse(localStorage.getItem('stv.ratings'))['movie:mock:movie2'].genres.includes('Drama')));
  await check('the Like button shows it', await page.evaluate(() => document.activeElement.classList.contains('on')));
  await key('ArrowRight');
  await key('Enter');
  await check('Dislike replaces the like', (await rating('mock:movie2')) === -1);
  await key('Enter');
  await check('pressing the rating again clears it', (await rating('mock:movie2')) === 0);
  await key('ArrowLeft');
  await key('Enter');
  await check('liked again', (await rating('mock:movie2')) === 1);
  await shot('12-detail-liked');

  // ---- For You: genre chips and ranked titles ----
  await page.evaluate(() => document.querySelector('[data-screen="foryou"]').focus());
  await key('Enter');
  await page.waitForSelector('.foryou-screen .meta-card', { timeout: 10000 });
  const fyChips = await page.locator('.foryou-chips .season-chip').allTextContents();
  // Liked: Drama (Mock Movie 2). Watched: Action (Mock Movie 1), which counts for less.
  await check('For You offers Top picks and the genres, the liked one first',
    JSON.stringify(fyChips) === JSON.stringify(['Top picks', 'Drama', 'Action']), fyChips.join(' | '));
  const fyTitles = (await page.locator('.foryou-screen .meta-card').allTextContents()).map((t) => t.trim());
  await check('Top picks leads with the liked genre, best rated first',
    fyTitles.slice(0, 6).join(',') === [10, 4, 14, 8, 12, 6].map((n) => `Mock Movie ${n}`).join(','), fyTitles.join(' | '));
  await check('titles already watched or rated are left out',
    !fyTitles.includes('Mock Movie 1') && !fyTitles.includes('Mock Movie 2'), fyTitles.join(' | '));
  await check('focus starts on the recommendations', (await focusedClass()).includes('meta-card'), await focusedText());
  await key('ArrowUp');
  await check('Up reaches the genre chips', (await focusedClass()).includes('season-chip'), await focusedText());
  await key('ArrowRight');
  await key('Enter');
  await page.waitForFunction(() => document.querySelector('.foryou-chips .season-chip.active')?.textContent === 'Drama');
  const dramaTitles = (await page.locator('.foryou-screen .meta-card').allTextContents()).map((t) => t.trim());
  await check('a genre chip shows that genre alone', dramaTitles.join(',') === [10, 4, 14, 8, 12, 6].map((n) => `Mock Movie ${n}`).join(',')
    && (await focusedText()) === 'Drama', dramaTitles.join(' | '));
  await shot('13-for-you');

  // ---- Profiles: add one, it starts empty ----
  const openProfiles = async () => {
    await page.evaluate(() => document.querySelector('[data-action="profiles"]').focus());
    await key('Enter');
    await page.waitForSelector('.profile-gate');
  };
  const pressPin = async (keys) => { for (const k of keys) await key(k, 1, 60); await page.waitForTimeout(350); };
  await check('the rail shows the profile', (await page.locator('#sidebar-profile').textContent()) === 'Main');
  await openProfiles();
  await check('Who\'s watching lists Main, Guest and Add profile',
    JSON.stringify(await page.locator('.profile-tile .profile-name').allTextContents()) === JSON.stringify(['Main', 'Guest', 'Add profile']));
  await check('the current profile is focused', (await focusedText()).endsWith('Main'), await focusedText());
  await shot('14-profiles');
  await key('Escape');
  await check('Back leaves it when a profile is already in use', (await page.locator('.profile-gate').count()) === 0);
  await openProfiles();
  await page.evaluate(() => document.querySelector('[data-profile="add"]').focus());
  await key('Enter');
  await page.waitForSelector('.osk-rows');
  await page.keyboard.type('Kid', { delay: 60 });
  await page.evaluate(() => [...document.querySelectorAll('.osk-key')].find((k) => k.textContent.trim() === 'Done').click());
  await page.waitForFunction(() => document.querySelectorAll('.profile-tile').length === 4);
  await check('the new profile is added and focused', (await focusedText()).endsWith('Kid'), await focusedText());
  await key('Enter');
  await page.waitForSelector('.home-screen');
  await page.waitForTimeout(500);
  await check('entering it shows its name on the rail', (await page.locator('#sidebar-profile').textContent()) === 'Kid');
  await check('a new profile has no Continue Watching', !(await page.locator('.screen:not(.hidden)').textContent()).includes('Continue Watching'));
  await check('nor ratings', await page.evaluate(() => Object.keys(window.stremioTV.Storage.getRatings()).length === 0));
  await check('Main\'s progress is untouched', await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('stv.library') || '{}')).length > 0));
  await page.evaluate(() => window.stremioTV.router.show('foryou'));
  await page.waitForSelector('.foryou-screen .empty-note');
  await check('For You has nothing for it yet', (await page.locator('.foryou-screen').textContent()).includes('Watch something'));

  // ---- PIN: four arrows; locks Main ----
  await openProfiles();
  await page.evaluate(() => [...document.querySelectorAll('.profile-gate .btn')].find((b) => b.textContent.includes('Manage')).focus());
  await key('Enter');
  await page.waitForSelector('.modal .list-item');
  await check('Manage asks which profile', (await page.locator('.modal .list-item .li-title').allTextContents()).join('|') === 'Main|Kid');
  await key('Enter'); // Main
  await page.waitForFunction(() => document.querySelector('.modal .modal-title')?.textContent === 'Main');
  await key('ArrowDown');
  await check('a profile can be locked with a PIN', (await focusedText()).startsWith('Lock with a PIN'), await focusedText());
  await key('Enter');
  await page.waitForSelector('.pin-modal');
  await pressPin(['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowLeft']);
  await page.waitForFunction(() => document.querySelector('.pin-modal .modal-title')?.textContent === 'Enter it again');
  await pressPin(['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowLeft']);
  await page.waitForFunction(() => !document.querySelector('.pin-modal'));
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.profiles')).find((p) => p.id === 'main').pin);
  await check('the PIN is stored hashed', /^[0-9a-f]{64}$/.test(stored || '') , String(stored).slice(0, 20));
  await check('Main shows a lock', (await page.locator('[data-profile="main"] .profile-lock').count()) === 1);
  await page.evaluate(() => document.querySelector('[data-profile="main"]').focus());
  await key('Enter');
  await page.waitForSelector('.pin-modal');
  await pressPin(['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight']);
  await page.waitForFunction(() => !document.querySelector('.pin-modal'));
  await check('a wrong PIN does not let you in', (await page.locator('.profile-gate').count()) === 1
    && (await page.locator('#sidebar-profile').textContent()) === 'Kid');
  await key('Enter');
  await page.waitForSelector('.pin-modal');
  await key('Escape');
  await check('Back cancels the PIN prompt only', (await page.locator('.pin-modal').count()) === 0 && (await page.locator('.profile-gate').count()) === 1);

  // ---- Guest: nothing remembered, no For You ----
  await page.evaluate(() => document.querySelector('[data-profile="guest"]').focus());
  await key('Enter');
  await page.waitForSelector('.home-screen');
  await page.waitForTimeout(400);
  await check('Guest is on the rail', (await page.locator('#sidebar-profile').textContent()) === 'Guest');
  await check('Guest has no For You tab', !(await page.locator('[data-screen="foryou"]').isVisible()));
  await page.evaluate(() => {
    window.stremioTV.Storage.saveProgress({ type: 'movie', id: 'mock:movie9', name: 'Mock Movie 9', time: 20, duration: 30 });
    window.stremioTV.Storage.addSearchHistory('guest query');
  });
  await check('Guest saves no watch progress or searches', await page.evaluate(() =>
    Object.keys(window.stremioTV.Storage.getLibrary()).length === 0 && window.stremioTV.Storage.getSearchHistory().length === 0
      && !Object.keys(localStorage).some((k) => (localStorage.getItem(k) || '').includes('mock:movie9') || (localStorage.getItem(k) || '').includes('guest query'))));
  await page.evaluate(() => window.stremioTV.router.show('detail', { type: 'movie', id: 'mock:movie3' }));
  await page.waitForSelector('.screen:not(.hidden) .detail-title');
  await check('Guest gets no Like / Dislike', (await page.locator('.screen:not(.hidden) .rate-btn').count()) === 0);

  // ---- With a locked profile, the app starts at Who's watching ----
  await saveJsCoverage();
  await page.reload();
  await page.waitForSelector('.profile-gate');
  await check('start-up asks who is watching', (await page.locator('#screens .screen').count()) === 0);
  await key('Escape');
  await page.waitForTimeout(300);
  await check('Back does not get past it', (await page.locator('.profile-gate').count()) === 1 && (await page.locator('#screens .screen').count()) === 0);
  await page.keyboard.type('x');
  await page.waitForTimeout(300);
  await check('nor does typing (type-to-search)', (await page.locator('#screens .screen').count()) === 0);
  await page.evaluate(() => document.querySelector('[data-profile="main"]').focus());
  await key('Enter');
  await page.waitForSelector('.pin-modal');
  await pressPin(['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowLeft']);
  await page.waitForSelector('.home-screen');
  await page.waitForTimeout(500);
  await check('the right PIN opens Main, with its Continue Watching', (await page.locator('#sidebar-profile').textContent()) === 'Main'
    && (await page.locator('.screen:not(.hidden)').textContent()).includes('Continue Watching'));

  // ---- Deleting a profile removes its data ----
  await page.evaluate(() => {
    const kid = window.stremioTV.Profiles.list().find((p) => p.name === 'Kid');
    localStorage.setItem(`stv.p.${kid.id}.library`, JSON.stringify({ 'movie:x': { type: 'movie', id: 'x', time: 20, duration: 30 } }));
  });
  await openProfiles();
  await page.evaluate(() => [...document.querySelectorAll('.profile-gate .btn')].find((b) => b.textContent.includes('Manage')).focus());
  await key('Enter');
  await page.waitForSelector('.modal .list-item');
  await key('ArrowDown');
  await key('Enter'); // Kid
  await page.waitForFunction(() => document.querySelector('.modal .modal-title')?.textContent === 'Kid');
  await page.evaluate(() => [...document.querySelectorAll('.modal .list-item')].find((b) => b.textContent.includes('Delete')).focus());
  await key('Enter');
  await page.waitForFunction(() => document.querySelector('.modal .modal-title')?.textContent.startsWith('Delete Kid'));
  await key('ArrowDown');
  await key('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.profile-tile').length === 3);
  await check('a deleted profile and its data are gone', await page.evaluate(() =>
    window.stremioTV.Profiles.list().length === 1 && !Object.keys(localStorage).some((k) => k.startsWith('stv.p.'))));
  await check('Main cannot be deleted', await page.evaluate(() => window.stremioTV.Profiles.remove('main') === false));
  await key('Escape');
  await page.waitForTimeout(300);

  // ---- Exit confirm on Home ----
  await page.evaluate(() => document.querySelector('[data-screen="home"]').focus());
  await key('Enter');
  await page.waitForTimeout(300);
  await key('Escape');
  await page.waitForTimeout(300);
  await check('Back on home asks to exit', (await page.locator('.modal').textContent().catch(() => '')).includes('Exit'));
  await key('Escape');

  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));
  await saveJsCoverage();
});
