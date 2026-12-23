// The Skip button: chapters from the player, timestamps from the online
// source, and the button's behaviour with the remote, in headless Chromium
// through the simulated native shell.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');
const installFakeNativeShell = require('../lib/fake-native-shell.js');

const UI_PORT = 8103;
const STREAM = `${mockAddon.BASE}/sample.webm`;

async function start(cleanup, settings = {}) {
  const session = await openUi({ uiPort: UI_PORT, cleanup });
  const { page } = session;
  await page.addInitScript(installFakeNativeShell);
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base, extra]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off', castEnabled: false, ...extra }));
  }, [manifest, mockAddon.BASE, settings]);
  await page.goto(session.url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  return session;
}

flow('the file\'s chapters reach the player', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage } = await start(cleanup);
  const chapters = [{ title: 'Intro', time: 5 }, { title: 'Part 1', time: 60 }];
  const result = await page.evaluate(async ([url, list]) => {
    const { MpvVideo } = await import('/ui/js/mpv-video.js');
    const video = new MpvVideo();
    const seen = [];
    video.addEventListener('chapterschange', () => seen.push(video.chapters.length));
    const loaded = () => new Promise((resolve) => video.addEventListener('loadedmetadata', resolve, { once: true }));
    const before = video.chapters;
    window.__fakeMpv.chapters = list;
    video.src = url;
    await loaded();
    const first = video.chapters;
    window.__fakeMpv.chapters = [];
    video.src = url + '?again';
    const reset = video.chapters;
    await loaded();
    const second = video.chapters;
    window.__fakeMpv.emit('chapter-list', 'nonsense');
    const junk = video.chapters;
    video.destroy();
    return { before, first, reset, second, junk, seen };
  }, [STREAM, chapters]);
  await check('a new player has no chapters', Array.isArray(result.before) && result.before.length === 0);
  await check('the chapters mpv reports are the video\'s chapters', JSON.stringify(result.first) === JSON.stringify(chapters), JSON.stringify(result.first));
  await check('chapters are announced', result.seen[0] === 2, JSON.stringify(result.seen));
  await check('another file starts without the last one\'s chapters', result.reset?.length === 0 && result.second?.length === 0);
  await check('a chapter list that is not a list counts as none', Array.isArray(result.junk) && result.junk.length === 0);
  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

// ---- the button ----

const SHOW = { type: 'series', id: 'tt0944947', name: 'A Show' };
const INTRO = { start_ms: 6000, end_ms: 105000 };
// What the fake IntroDB knows, by episode number (the fake file is 1800 s long).
const KNOWN = {
  2: { intro: INTRO, recap: null, outro: { start_ms: 1700000, end_ms: 1790000 } },
  5: { intro: null, recap: { start_ms: 10000, end_ms: 70000 }, outro: { start_ms: 1500000, end_ms: 1600000 } },
  6: { intro: INTRO, recap: null, outro: null },
};

// Routes api.introdb.app to a fake. service.mode: ok | error | html | slow.
async function fakeIntroDb(page) {
  const service = { mode: 'ok', urls: [] };
  await page.route('https://api.introdb.app/**', async (route) => {
    const url = new URL(route.request().url());
    service.urls.push(url.href);
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (service.mode === 'error') return route.fulfill({ status: 500, headers, body: 'down' });
    if (service.mode === 'html') return route.fulfill({ status: 200, headers, contentType: 'text/html', body: '<html>gateway</html>' });
    if (service.mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 4000));
    const body = KNOWN[url.searchParams.get('episode')] || { intro: null, recap: null, outro: null };
    return route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
  });
  return service;
}

function skipHelpers(page) {
  const press = async (k, wait = 200) => { await page.keyboard.press(k); await page.waitForTimeout(wait); };
  const visible = (selector) => page.evaluate((sel) => {
    const b = document.querySelector(sel);
    if (!b || b.classList.contains('hidden') || getComputedStyle(b).display === 'none') return null;
    return { text: b.textContent.trim(), holds: b.classList.contains('holds-ok') };
  }, selector);
  const h = {
    press,
    button: () => visible('#player-root .skip-button'),
    rowButton: () => visible('#player-root .player-btn[data-skip]'),
    time: () => page.evaluate(() => window.__fakeMpv.state.time),
    paused: () => page.evaluate(() => window.__fakeMpv.state.pause),
    playerOpen: () => page.evaluate(() => !document.getElementById('player-root').classList.contains('hidden')),
    toasts: () => page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent)),
    seek: async (t) => { await page.evaluate((s) => window.shell.mpv.command('seek', s, 'absolute'), t); await page.waitForTimeout(350); },
    open: async (episode, extra = {}) => {
      await page.evaluate(async (c) => {
        window.__next = null;
        const player = await import('/ui/js/player.js');
        player.openPlayer({ ...c, onNext: c.nextVideo ? (v) => { window.__next = v; } : undefined });
      }, { url: STREAM, meta: SHOW, videoId: `tt0944947:1:${episode}`, videoLabel: `S01E0${episode}`, ...extra });
      await page.waitForFunction(() => window.__fakeMpv.state.duration > 0 && window.__fakeMpv.state.time > 0, null, { timeout: 5000 });
      await page.waitForTimeout(350); // the lookup answers in the background
    },
    close: () => page.evaluate(async () => (await import('/ui/js/player.js')).closePlayer()),
  };
  return h;
}

flow('the Skip button with the remote', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage } = await start(cleanup);
  const service = await fakeIntroDb(page);
  const h = skipHelpers(page);
  const near = (a, b) => Math.abs(a - b) < 4;

  // ---- appears inside a segment, OK skips ----
  await h.open(2);
  await check('no button before the intro', (await h.button()) === null);
  await check('the service was asked for the episode, and nothing else',
    service.urls.length === 1 && service.urls[0] === 'https://api.introdb.app/segments?imdb_id=tt0944947&season=1&episode=2', service.urls.join());
  await h.seek(7);
  let b = await h.button();
  await check('inside the intro the button shows and holds OK', b?.text === 'Skip intro' && b.holds === true, JSON.stringify(b));
  await h.press('Enter', 400);
  await check('OK skips to the end of the intro and playback carries on',
    near(await h.time(), 105) && (await h.paused()) === false && (await h.button()) === null, String(await h.time()));

  // ---- after 8 s OK is play/pause again ----
  await h.seek(20);
  await check('scrubbing back into the intro shows the button again', (await h.button())?.holds === true);
  await page.waitForTimeout(8300);
  b = await h.button();
  await check('after 8 s the button stays but no longer holds OK', b?.text === 'Skip intro' && b.holds === false, JSON.stringify(b));
  await h.press('Enter', 300);
  await check('then OK pauses', (await h.paused()) === true && (await h.time()) < 100);
  await h.press('Enter', 300);

  // ---- Back hides it for this segment; the next Back leaves ----
  await h.seek(200);
  await check('the button goes when the position leaves the intro', (await h.button()) === null);
  await h.seek(20);
  await check('and returns holding OK on the way back in', (await h.button())?.holds === true);
  await h.press('Escape', 300);
  await check('Back hides the button and stays in the player', (await h.button()) === null && (await h.playerOpen()));
  await h.seek(30);
  await check('it stays hidden for the rest of that intro', (await h.button()) === null);
  await check('but can still be reached in the control row', (await h.rowButton())?.text === 'Skip intro');
  await h.press('Escape', 400);
  await check('a second Back leaves the player', !(await h.playerOpen()));

  // ---- the control row ----
  await h.open(2);
  await h.seek(20);
  await h.press('ArrowUp', 300);
  await check('with the controls open the floating button gives way to the one in the row',
    (await h.button()) === null && (await h.rowButton())?.text === 'Skip intro');
  await page.locator('#player-root .player-btn[data-skip]').dispatchEvent('click');
  await page.waitForTimeout(400);
  await check('the row button skips too, and goes', near(await h.time(), 105) && (await h.rowButton()) === null, String(await h.time()));
  await check('focus is not left on the hidden button',
    await page.evaluate(() => !!document.activeElement && !document.activeElement.classList.contains('hidden') && document.activeElement !== document.body));
  await h.press('Escape', 300);

  // ---- credits ----
  await h.seek(1710);
  b = await h.button();
  await check('without a next episode the credits button skips them', b?.text === 'Skip credits', JSON.stringify(b));
  await h.press('Enter', 400);
  await check('to the end of the credits', near(await h.time(), 1790), String(await h.time()));
  await h.close();

  await h.open(2, { nextVideo: { id: 'tt0944947:1:3' } });
  await h.seek(1710);
  await check('with a next episode it offers that instead', (await h.button())?.text === 'Next episode');
  await h.press('Enter', 400);
  await check('and OK hands the next episode on', (await page.evaluate(() => window.__next?.id)) === 'tt0944947:1:3' && !(await h.playerOpen()));

  // ---- reaching the credits counts as watched ----
  await h.open(5);
  await h.seek(30);
  await check('a recap has its own label', (await h.button())?.text === 'Skip recap');
  await h.seek(1510); // 84 % of the file, inside the credits
  await h.close();
  const done = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.watched') || '{}')['series:tt0944947']?.['tt0944947:1:5']?.done);
  await check('an episode left during its credits is recorded as watched', done === true, String(done));

  // ---- chapters in the file come first ----
  await page.evaluate(() => { window.__fakeMpv.chapters = [{ title: 'Intro', time: 30 }, { title: 'Part 1', time: 90 }]; });
  await h.open(2);
  await h.seek(10);
  await check('the file\'s intro chapter wins over the service\'s', (await h.button()) === null);
  await h.seek(40);
  await check('the button follows the chapter', (await h.button())?.text === 'Skip intro');
  await h.press('Enter', 400);
  await check('and skips to the next chapter', near(await h.time(), 90), String(await h.time()));
  await h.seek(1710);
  await check('kinds the file lacks still come from the service', (await h.button())?.text === 'Skip credits');
  await h.close();
  await page.evaluate(() => { window.__fakeMpv.chapters = []; });

  // ---- resuming inside a segment ----
  await h.open(6, { resumeTime: 50 });
  await page.waitForTimeout(300);
  await check('resuming inside the intro shows the button', near(await h.time(), 50) && (await h.button())?.text === 'Skip intro', String(await h.time()));
  await h.close();

  // ---- a segment that would end past the video stops short of the end ----
  await page.evaluate(() => { window.__fakeMpv.chapters = [{ title: 'Part 1', time: 0 }, { title: 'Credits', time: 1750 }]; });
  await h.open(7);
  await h.seek(1760);
  await h.press('Enter', 400);
  await check('skipping credits that run to the end lands just before it', near(await h.time(), 1799) && (await h.time()) < 1800, String(await h.time()));
  await h.close();
  await page.evaluate(() => { window.__fakeMpv.chapters = []; });

  // ---- a scrub that was still pending does not undo the skip ----
  await h.open(2);
  await h.seek(20);
  await h.press('ArrowRight', 100); // scrubbing: 30 s is pending for a moment
  await h.press('Enter', 200);
  await page.waitForTimeout(1200);  // past the moment the scrub would have been applied
  await check('OK during a scrub skips, and the scrub is dropped',
    near(await h.time(), 105) && !(await page.evaluate(() => document.getElementById('player-root').classList.contains('show-seek'))), String(await h.time()));

  // ---- a video whose length is not known has no button; segments follow the length once it is ----
  await h.seek(20);
  await page.evaluate(() => window.__fakeMpv.emit('duration', null));
  await h.seek(21);
  await check('no button while the length of the video is unknown', (await h.button()) === null && (await h.rowButton()) === null);
  await page.evaluate(() => window.__fakeMpv.emit('duration', 0));
  await h.seek(22);
  await check('nor when it is reported as zero', (await h.button()) === null);
  await page.evaluate(() => window.__fakeMpv.emit('duration', 100)); // shorter than the service's intro (6-105 s)
  await h.seek(23);
  await check('the button returns once the length is known', (await h.button())?.text === 'Skip intro');
  await h.press('Enter', 400);
  await check('and a segment is held inside the length known now', near(await h.time(), 99) && (await h.time()) < 100, String(await h.time()));
  await h.close();

  // ---- the service fails, answers nonsense, or is slow ----
  for (const [mode, episode] of [['error', 8], ['html', 9], ['slow', 10]]) {
    service.mode = mode;
    const before = Date.now();
    await h.open(episode);
    const took = Date.now() - before;
    await h.seek(20);
    await check(`service ${mode}: playback starts as usual, with no button and no message`,
      took < 3000 && (await h.button()) === null && (await h.rowButton()) === null && (await h.toasts()).length === 0 && (await h.playerOpen()),
      `${took} ms, ${(await h.toasts()).join()}`);
    await h.close();
  }
  service.mode = 'ok';

  // ---- ids the service cannot be asked about ----
  const asked = service.urls.length;
  await h.open(2, { meta: { type: 'series', id: 'mock:series1', name: 'Mock Series' }, videoId: 'mock:series1:1:2' });
  await h.seek(20);
  await check('an episode without an IMDb id is not looked up', service.urls.length === asked && (await h.button()) === null);
  await h.close();
  await h.open(2, { meta: { type: 'movie', id: 'tt0944947', name: 'A Film' }, videoId: undefined });
  await check('nor is a movie', service.urls.length === asked);
  await h.close();

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

flow('the Skip button: off, chapters only, and through the shell', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage } = await start(cleanup, { skipEnabled: false });
  const service = await fakeIntroDb(page);
  const h = skipHelpers(page);
  const setSettings = (patch) => page.evaluate((p) => window.stremioTV.Storage.setSettings(p), patch);

  await page.evaluate(() => { window.__fakeMpv.chapters = [{ title: 'Intro', time: 5 }, { title: 'Part 1', time: 90 }]; });
  await h.open(2);
  await h.seek(20);
  await check('off: nothing is asked and there is no button, in the picture or the row',
    service.urls.length === 0 && (await page.locator('#player-root .skip-button').count()) === 0 && (await h.rowButton()) === null, service.urls.join());
  await h.press('Enter', 300);
  await check('off: OK is play/pause', (await h.paused()) === true);
  await h.close();

  await setSettings({ skipEnabled: true, skipSource: 'chapters' });
  await h.open(2);
  await h.seek(20);
  await check('chapters only: the file\'s chapters give a button without any request',
    service.urls.length === 0 && (await h.button())?.text === 'Skip intro', service.urls.join());
  await h.seek(1710);
  await check('chapters only: nothing for what the file does not mark', (await h.button()) === null);
  await h.close();
  await page.evaluate(() => { window.__fakeMpv.chapters = []; });

  // The native shell fetches for the page (IntroDB does not answer other origins).
  await setSettings({ skipSource: 'introdb' });
  await page.evaluate((known) => {
    window.__proxied = [];
    window.shell.proxyFetch = async (url) => {
      window.__proxied.push(url);
      const episode = new URL(url).searchParams.get('episode');
      return episode === '3' ? { ok: false, status: 503, body: '' } : { ok: true, status: 200, body: JSON.stringify(known) };
    };
  }, KNOWN[2]);
  await h.open(2);
  await h.seek(20);
  await check('with a shell the lookup goes through its fetch', service.urls.length === 0 && (await h.button())?.text === 'Skip intro'
    && (await page.evaluate(() => window.__proxied.join())) === 'https://api.introdb.app/segments?imdb_id=tt0944947&season=1&episode=2');
  await h.close();
  await h.open(3);
  await h.seek(20);
  await check('a refusal through the shell is as quiet as any other', (await h.button()) === null && (await h.toasts()).length === 0);
  await h.close();

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

// The browser stand-in (<video>): no chapters, the same button. sample.webm lasts 30 s.
flow('the Skip button over the HTML5 player', async ({ check, cleanup }) => {
  const session = await openUi({ uiPort: UI_PORT, cleanup });
  const { page, pageErrors, saveJsCoverage } = session;
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off', castEnabled: false }));
  }, [manifest, mockAddon.BASE]);
  await page.route('https://api.introdb.app/**', (route) => route.fulfill({
    status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json',
    body: JSON.stringify({ intro: { start_ms: 2000, end_ms: 14000 }, recap: null, outro: { start_ms: 20000, end_ms: 40000 } }),
  }));
  await page.goto(session.url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  await page.evaluate(async (c) => (await import('/ui/js/player.js')).openPlayer(c),
    { url: STREAM, meta: SHOW, videoId: 'tt0944947:1:2', videoLabel: 'S01E02' });
  const time = () => page.evaluate(() => document.querySelector('#player-root video').currentTime);
  const shown = await page.waitForFunction(() => {
    const b = document.querySelector('#player-root .skip-button');
    return b && !b.classList.contains('hidden') && b.textContent.trim() === 'Skip intro';
  }, null, { timeout: 10000 }).then(() => true).catch(() => false);
  await check('the button shows over the browser player', shown);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  await check('OK skips there too', (await time()) >= 14 && (await time()) < 20, String(await time()));
  await page.evaluate(() => { document.querySelector('#player-root video').currentTime = 22; });
  const credits = await page.waitForFunction(() => {
    const b = document.querySelector('#player-root .skip-button');
    return b && !b.classList.contains('hidden') && b.textContent.trim() === 'Skip credits';
  }, null, { timeout: 5000 }).then(() => true).catch(() => false);
  await check('credits that the service puts past the end are held inside the video', credits);
  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
