// The page's own controls over a Dolby Vision film: the real binary and its real page, with the fake
// external player (native/tests/fake-display.cpp) in the place of the television. What the player would
// show is taken from it as a picture. Qt Quick draws on one thread here, which this needs
// (native/README.md); native.test.js runs the same films without that, and there nothing changes.
//
//   NATIVE_BIN=native/build/stremio-tv-native node test/run-level.js integration
//   (SHOTS=1 keeps both sides of each comparison in test/shots)

const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { PNG } = require('playwright-core/lib/utilsBundle');
const { CdpPage } = require('../lib/cdp-page.js');
const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { FakePlayer } = require('../lib/fake-picture.js');
const { holdWaits, holdAnimations } = require('../lib/hold-still.js');
const { saveCoverage } = require('../lib/browser-coverage.js');

const BIN = process.env.NATIVE_BIN || path.join(__dirname, '..', '..', 'native', 'build', 'stremio-tv-native');
const CDP_PORT = Number(process.env.CDP_PORT || 9333) + 2;
const SHOT_DIR = process.env.SHOT_DIR || path.join(__dirname, '..', 'shots');
const INTRO = { file: 'sample-dv5-intro.mkv', meta: { type: 'movie', id: 'mock:dv', name: 'Dolby title' } };
const CAST = { file: 'sample-dv5-long.mkv', meta: { type: 'movie', id: 'mock:cast-full', name: 'The Glass Cartographer' } };

async function waitFor(fn, { timeout = 15000, interval = 100 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, interval));
  }
}

// The application, the display service and the external player, until end().
async function launch(cleanup, env) {
  const ends = [];
  const end = async () => { while (ends.length) await ends.pop()(); };
  cleanup(end);
  const addon = mockAddon.createServer().listen(mockAddon.PORT);
  ends.push(() => new Promise((resolve) => { addon.closeAllConnections?.(); addon.close(() => resolve()); }));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'player-ui-'));
  ends.push(() => fs.rmSync(temp, { recursive: true, force: true }));

  const fake = spawn(path.join(path.dirname(BIN), 'tests', 'fake-display'), [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const fakeGone = new Promise((resolve) => { fake.once('exit', resolve); });
  ends.push(() => { fake.kill(); return fakeGone; });
  const heard = [];
  let rest = '';
  fake.stdout.on('data', (d) => {
    const lines = (rest + d).split('\n');
    rest = lines.pop();
    heard.push(...lines.map((l) => JSON.parse(l)));
  });
  const tell = (line) => fake.stdin.write(`${line}\n`);
  if (!await waitFor(() => heard.some((h) => h.ready))) throw new Error('no display service');
  // What the television shows. With a file it is also kept as a picture.
  const seen = async (file) => {
    const answers = () => heard.filter((h) => h.look);
    const before = answers().length;
    tell(file ? `look ${file}` : 'look');
    await waitFor(() => answers().length > before, { interval: 20 });
    const said = answers().at(-1).look;
    return { ...said, kinds: said.showing.map((name) => name.split(':')[0]).join() };
  };

  const app = spawn(BIN, [], {
    env: {
      ...process.env,
      STREMIO_TV_TEST: '1',
      XDG_DATA_HOME: path.join(temp, 'data'),
      XDG_CONFIG_HOME: path.join(temp, 'config'),
      XDG_CACHE_HOME: path.join(temp, 'cache'),
      QTWEBENGINE_REMOTE_DEBUGGING: `127.0.0.1:${CDP_PORT}`,
      QTWEBENGINE_CHROMIUM_FLAGS: `${process.env.QTWEBENGINE_CHROMIUM_FLAGS || ''} --disable-dev-shm-usage`.trim(),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ui = { log: [], exit: null, stopping: false, temp, heard, tell, seen, end };
  const onOutput = (d) => ui.log.push(...String(d).split('\n').filter((l) => l.trim()));
  app.stdout.on('data', onOutput);
  app.stderr.on('data', onOutput);
  let page = null;
  const appGone = new Promise((resolve) => { app.once('exit', (code, signal) => {
    ui.exit = code ?? signal;
    resolve();
    if (ui.stopping) return;
    console.log('--- last app log lines ---\n' + ui.log.slice(-40).join('\n'));
    page?.close(new Error(`the app exited during the test (${ui.exit})`));
  }); });
  ends.push(() => { ui.stopping = true; if (ui.exit === null) app.kill('SIGKILL'); return appGone; });

  page = ui.page = await waitFor(() => CdpPage.connect(CDP_PORT, 'index.html'), { timeout: 30000, interval: 500 });
  if (!page) throw new Error(`could not attach to the native app over CDP\n${ui.log.slice(-30).join('\n')}`);
  ends.push(() => page.close());
  ui.errors = [];
  page.onPageError((message) => { console.log('PAGE ERROR:', message); ui.errors.push(message); });
  // An installation that has been used before.
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.waitForFunction(() => !!window.stremioTV);
  await page.evaluate(([m, base]) => {
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: `${base}/manifest.json`, manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off', castAuto: 'manual' }));
  }, [manifest, mockAddon.BASE]);
  await page.reload();
  await page.waitForSelector('.meta-card');
  await page.waitForFunction(() => window.shell.dolbyVisionOffered());
  const measured = !!process.env.NODE_V8_COVERAGE;
  if (measured) await page.startCoverage();

  return Object.assign(ui, {
    saveCoverage: async () => { if (measured) saveCoverage(await page.takeCoverage()); },
    key: (name, action = 'down') => tell(`key ${name} ${action}`),
    press: async (name, wait = 100) => { tell(`key ${name} down`); tell(`key ${name} up`); await page.waitForTimeout(wait); },
    get: (name) => page.evaluate((n) => window.shell.mpv.get(n), name),
    requests: (command) => heard.filter((h) => h.request?.cmd === command).map((h) => h.request),
    calls: () => heard.filter((h) => h.call).map((h) => h.call),
    on: () => page.evaluate(() => window.shell.picture.state().on === true),
    open: ({ file, meta }, resumeTime = 6) => page.evaluate(async ([url, m, from]) => {
      (await import('./js/player.js')).openPlayer({ url, meta: m, streamTitle: 'Dolby Vision sample', resumeTime: from });
    }, [`${mockAddon.BASE}/${file}`, meta, resumeTime]),
    close: () => page.evaluate(async () => (await import('./js/player.js')).closePlayer()),
    focus: (label) => page.evaluate((l) => [...document.querySelectorAll('.player-btn:not(.hidden)')].find((b) => b.textContent.includes(l)).focus(), label),
    focused: () => page.evaluate(() => (document.activeElement.matches('.player-btn:focus') ? document.activeElement.textContent : '')),
    playing: () => waitFor(() => page.evaluate(async () => (await window.shell.mpv.get('exclusive-display')) && !document.getElementById('player-root').classList.contains('loading')), { timeout: 25000 }),
  });
}

// ---- the look --------------------------------------------------------------------

// The television's layout, 1707 x 960 CSS pixels at a ratio that is no whole number, in the 1920 x 1080
// of the test's compositor.
const RATIO = 1.125, WIDTH = 1920, HEIGHT = 1080;

// The same film and the same keys twice; shoot(name, kinds) is called wherever there is something to see.
async function scenes(ui, shoot) {
  const { page, press, tell } = ui;
  const menu = async (name, moves) => {
    await ui.focus(name);
    await press('KEY_OK', 400);
    await shoot(`${name.toLowerCase()}-menu`, 'top,bottom,scrim,menu');
    if (moves) {
      await press('KEY_DOWN');
      await shoot(`${name.toLowerCase()}-menu-moved`, 'top,bottom,scrim,menu');
    }
    await press('KEY_BACK', 300);
  };
  await ui.open(INTRO);
  await ui.playing();
  tell('pause');
  await waitFor(() => ui.get('pause'));
  await page.evaluate(() => window.shell.mpv.command('seek', 20, 'absolute'));
  await waitFor(async () => (await ui.get('time-pos')) === 20);
  await shoot('skip', 'skip');
  await press('KEY_RIGHT');
  await press('KEY_RIGHT');
  await shoot('scrub', 'bottom,skip');
  await press('KEY_BACK');
  await press('KEY_UP');
  await shoot('controls', 'top,bottom');
  await press('KEY_RIGHT', 400);
  await shoot('controls-moved', 'top,bottom');
  await menu('Audio', true);
  await menu('Subtitles');
  await page.evaluate(async () => { const { toast } = await import('./js/ui.js'); toast('The TV screen is in use. The film stays paused.', 'info', 1e6); toast('This stream could not be played', 'error', 1e6); });
  await page.waitForTimeout(400);
  await shoot('notices', 'top,bottom,toast');
  await page.evaluate(() => document.getElementById('toast-root').replaceChildren());
  tell('stall');
  await page.waitForSelector('#player-root.loading');
  await shoot('buffering', 'top,bottom,centre');
  tell('pause');
  await page.waitForSelector('#player-root:not(.loading)');
  await ui.close();

  await ui.open(CAST);
  await ui.playing();
  tell('pause');
  await waitFor(() => ui.get('pause'));
  await page.evaluate(() => window.shell.mpv.command('seek', 20, 'absolute'));
  await page.waitForFunction(() => document.querySelectorAll('.cast-person').length > 1);
  await press('KEY_UP');
  const preview = (shown) => page.evaluate((on) => {
    document.querySelector('.cast-preview').classList.toggle('on', on);
    document.getElementById('player-root').classList.toggle('show-cast-preview', on);
  }, shown);
  await preview(true);
  await page.waitForTimeout(600);
  await shoot('cast-preview', 'preview,top,bottom');
  await preview(false);
  await page.waitForTimeout(600);
  await ui.focus('Cast & more');
  await press('KEY_OK', 600);
  await shoot('cast-panel', 'panel');
  await ui.close();
}

flow('over a Dolby Vision film the player looks as it does in the window', async ({ check, cleanup }) => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const pixels = new FakePlayer(null, WIDTH, HEIGHT);
  cleanup(() => pixels.close());
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'player-look-'));
  cleanup(() => fs.rmSync(temp, { recursive: true, force: true }));
  const fileOf = (name, side) => path.join(process.env.SHOTS ? SHOT_DIR : temp, `joint-${name}-${side}.png`);
  const env = { QT_SCALE_FACTOR: String(RATIO) };

  // In the window, without having asked for anything else.
  let ui = await launch(cleanup, env);
  const inWindow = ui.page;
  ui.tell(`screen ${WIDTH} ${HEIGHT}`);
  // No window has the keyboard in a compositor without one.
  await inWindow.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await holdWaits(inWindow);
  await inWindow.evaluate(() => { window.__states = []; window.shell.picture.onState(() => window.__states.push(window.shell.picture.state())); });
  // A still of a film below the page: nothing uniform, so that a hole or a second blending shows.
  const still = await inWindow.evaluate(([w, h]) => {
    const canvas = document.createElement('canvas');
    Object.assign(canvas, { width: w, height: h });
    canvas.style.cssText = `position:fixed;left:0;top:0;width:${w / devicePixelRatio}px;height:${h / devicePixelRatio}px;z-index:-1;image-rendering:pixelated`;
    const g = canvas.getContext('2d'), image = g.createImageData(w, h);
    for (let y = 0, at = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1, at += 4) {
        image.data.set([90 + 80 * Math.sin(x / 45), 110 + 90 * Math.sin(y / 35), 130 + 60 * Math.sin((x + y) / 55), 255], at);
      }
    }
    g.putImageData(image, 0, 0);
    document.body.append(canvas);
    return canvas.toDataURL('image/png');
  }, [WIDTH, HEIGHT]);
  const film = path.join(temp, 'film.png');
  fs.writeFileSync(film, Buffer.from(still.split(',')[1], 'base64'));
  const shots = new Set();
  const size = await inWindow.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]);
  await check('the window has the television\'s layout', Math.abs(size[0] - 1707) <= 1 && size[1] === 960 && size[2] === RATIO, size.join());
  await scenes(ui, async (name) => {
    await ui.page.waitForTimeout(300);
    await holdAnimations(ui.page);
    await ui.page.waitForTimeout(300);
    if (await ui.page.evaluate((file) => window.shell.saveScreenshot(file), fileOf(name, 'window'))) shots.add(name);
  });
  await check('the window was seen in every state', shots.size === 11, [...shots].join());
  const off = await ui.seen();
  await check('not asked for, nothing goes to the player and the page stays in its window', !(await ui.on()) && off.batches === 0 && off.alives === 0 && !off.forward
    && !ui.requests('set').some((r) => 'keys' in r) && (await ui.page.evaluate(() => window.__states.every((s) => !s.on) && !document.getElementById('picture-mark'))), JSON.stringify(off));
  await check('no uncaught page errors', ui.errors.length === 0, ui.errors.join('; '));
  await ui.saveCoverage();
  await ui.end();

  // And over the film.
  ui = await launch(cleanup, { ...env, STREMIO_TV_RENDER_LOOP: 'basic' });
  ui.tell(`screen ${WIDTH} ${HEIGHT}`);
  ui.tell(`film ${film}`);
  await holdWaits(ui.page);
  await scenes(ui, async (name, kinds) => {
    const shown = await waitFor(async () => { const now = await ui.seen(); return now.forward && now.kinds === kinds && now; }, { timeout: 10000 });
    await check(`${name}: the layers are ${kinds}`, !!shown, JSON.stringify([await ui.seen(), ui.log.slice(-5)]));
    await holdAnimations(ui.page);
    await ui.page.waitForTimeout(600);
    // Until it is the same twice.
    const file = fileOf(name, 'film');
    let last = null;
    await waitFor(async () => {
      await ui.seen(file);
      const now = fs.readFileSync(file);
      const same = !!last && now.equals(last);
      last = now;
      return same;
    }, { interval: 400 });
    const d = await pixels.ask('files', file, fileOf(name, 'window'));
    console.log(`  ${name}: ${d.over} of ${WIDTH * HEIGHT} pixels differ by more than 3 of 255`);
    // The edges of the selected button, which is scaled, and of the turning ring are drawn anew each time, and
    // here a square is twice as large on the button as on a television.
    await check(`${name}: it is the window's picture`, d.over < WIDTH * HEIGHT / 5000 && d.blocks.length <= (kinds.includes('centre') ? 4 : 2),
      JSON.stringify({ ...d, blocks: [d.blocks.length, d.blocks.slice(0, 20)] }));
  });
  await check('no uncaught page errors over the film', ui.errors.length === 0, ui.errors.join('; '));
  await check('the page said nothing the shell could not use', !ui.log.some((l) => l.includes('make no sense') || l.includes('pictures refused')), ui.log.slice(-10).join('\n'));
  await ui.saveCoverage();
});

// ---- what it does ----------------------------------------------------------------

flow('the player page over a Dolby Vision film', async ({ check, cleanup }) => {
  const ui = await launch(cleanup, { STREMIO_TV_RENDER_LOOP: 'basic', STREMIO_TV_PAUSED_MS: '9000' });
  const { page, press, tell, get, seen, on } = ui;
  const shows = (kinds, options) => waitFor(async () => { const now = await seen(); return now.forward && now.kinds === kinds && now; }, options);
  const inWindow = () => waitFor(async () => !(await get('exclusive-display')) && !(await on()), { timeout: 20000 });
  const why = async () => JSON.stringify({ seen: await seen(), heard: ui.heard.filter((h) => !h.look).slice(-6), log: ui.log.slice(-8),
    page: await page.evaluate(() => ({ dpr: devicePixelRatio, size: [innerWidth, innerHeight], focus: document.hasFocus(), state: window.shell.picture.state(),
      player: document.getElementById('player-root').className })) });
  const picture = async () => {
    const file = path.join(ui.temp, 'look.png');
    await seen(file);
    return PNG.sync.read(fs.readFileSync(file));
  };
  const size = await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]);
  const sameSize = () => waitFor(() => page.evaluate((was) => innerWidth === was[0] && innerHeight === was[1] && devicePixelRatio === was[2], size));
  await page.evaluate(() => { window.__same = 'this page'; });
  const samePage = async () => (await page.evaluate(() => window.__same)) === 'this page';
  // Somebody in front of the television presses Play in the window.
  const playInWindow = async () => {
    await page.evaluate(() => document.querySelector('.player-btn[data-nav-default]').focus());
    await page.press('Enter');
  };

  await check('nothing is drawn off-screen without a film', !(await on()));
  await ui.open(INTRO);
  await check('the Skip button is over the film, and nothing else', !!await shows('skip', { timeout: 30000 }), await why());
  const state = await page.evaluate(() => ({ ...window.shell.picture.state(), dpr: devicePixelRatio, wide: innerWidth }));
  await check('the page is as large as the film, laid out as before', state.width === 3840 && state.height === 2160 && Math.abs(state.dpr - state.scale) < 0.001
    && state.wide === size[0] && await samePage(), JSON.stringify(state));
  await check('it has the focus', !!await waitFor(() => page.evaluate(() => document.hasFocus())), await why());
  await press('KEY_OK');
  await check('OK skips the intro', !!await waitFor(() => ui.requests('seek').some((r) => r.to === 60)) && !!await shows(''), await why());

  // The bars, and a button that gets the focus.
  await press('KEY_UP');
  await check('Up shows the controls', !!await shows('top,bottom'), await why());
  await check('with Pause selected', (await ui.focused()) === 'Pause', await ui.focused());
  await page.waitForTimeout(600);
  const box = (label) => page.evaluate((l) => {
    const r = [...document.querySelectorAll('.player-btn:not(.hidden)')].find((b) => b.textContent.includes(l)).getBoundingClientRect();
    return [r.left, r.top, r.width, r.height].map((n) => Math.round(n * devicePixelRatio));
  }, label);
  const differ = (a, b, [x, y, w, h]) => {
    let n = 0;
    for (let row = y; row < y + h; row += 2) for (let col = x; col < x + w; col += 2) if (Math.abs(a.data[(row * a.width + col) * 4] - b.data[(row * a.width + col) * 4]) > 20) n += 1;
    return n / (w * h / 4);
  };
  const before = await picture();
  await press('KEY_RIGHT', 1000);
  await check('Right selects the next button', (await ui.focused()) === 'Subtitles', await ui.focused());
  const after = await picture();
  const changed = [differ(before, after, await box('Pause')), differ(before, after, await box('Subtitles')), differ(before, after, await box('Audio'))];
  await check('and the television shows which one it is', changed[0] > 0.1 && changed[1] > 0.1 && changed[2] === 0, changed.join());

  // A menu.
  await press('KEY_RIGHT');
  await press('KEY_OK');
  await check('OK opens the sound menu over its dimming', !!await shows('top,bottom,scrim,menu'), await why());
  await press('KEY_DOWN');
  await press('KEY_OK');
  await check('a track is chosen in it', !!await waitFor(() => ui.requests('set').some((r) => r.audio_track === 2)) && !!await shows('top,bottom'), await why());
  await press('KEY_OK');
  await check('once more', !!await shows('top,bottom,scrim,menu'), await why());
  await press('KEY_BACK');
  await check('Back closes the menu', !!await shows('top,bottom'), await why());

  // A notice.
  await press('KEY_RIGHT');
  await press('KEY_OK');
  await check('Speed answers with a notice', !!await shows('top,bottom,toast') && (await page.text('.toast')) === 'Playback speed cannot be changed in Dolby Vision.', await why());
  await press('KEY_BACK');
  await check('Back hides the controls', !!await shows('toast', { timeout: 3000 }) || !!await shows(''), await why());
  await check('and the notice goes by itself', !!await shows(''), await why());
  await check('the film was not touched by any of this', await get('exclusive-display') && ui.requests('pause').length === 0);

  // A held arrow seeks in growing steps.
  const from = await get('time-pos');
  const seeks = ui.requests('seek').length;
  ui.key('KEY_RIGHT');
  await page.waitForTimeout(1500);
  ui.key('KEY_RIGHT', 'up');
  await check('a held arrow shows the seek bar', !!await shows('bottom'), await why());
  await check('and seeks once, further than single presses', !!await waitFor(() => ui.requests('seek').length === seeks + 1)
    && ui.requests('seek').at(-1).to > from + 80, `${from} ${JSON.stringify(ui.requests('seek').slice(seeks))}`);
  await check('the bar goes again', !!await shows(''), await why());

  // Play and pause.
  await press('KEY_PLAYPAUSE');
  await check('Pause reaches the player', !!await waitFor(() => ui.requests('pause').length === 1) && !!await waitFor(() => get('pause')));
  await press('KEY_PLAYPAUSE');
  await check('and Play', !!await waitFor(() => ui.requests('play').length === 1) && !!await waitFor(async () => !(await get('pause'))));
  await check('nothing stays over the film', !!await shows(''), await why());

  // Its event loop stands still for a while.
  await press('KEY_UP');
  await shows('top,bottom');
  await page.evaluate(() => { setTimeout(() => { const end = performance.now() + 7000; while (performance.now() < end); }, 0); });
  const lost = await waitFor(async () => { const now = await seen(); return !now.forward && !now.overlays.length && now; }, { timeout: 6000 });
  await check('a page that does not answer loses the keys and its pictures', !!lost);
  await check('and the film goes on', lost?.held && lost.state === 'playing', JSON.stringify(lost));
  await check('once it is well it has them again', !!await waitFor(async () => (await seen()).forward, { timeout: 20000 }), await why());
  await press('KEY_UP');
  await check('and shows its controls', !!await shows('top,bottom') && !!await ui.focused(), await why());

  // The display comes back: the page goes on in the window.
  tell('home');
  await check('after Home the page is in the window', !!await inWindow(), await why());
  await check('the same one, as large as before', await samePage() && !!await sameSize(), await why());
  await check('it draws there', !!await waitFor(() => page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
    setTimeout(() => resolve(false), 2000);
  }))));
  await check('with its controls, and nothing left of the film\'s', await page.evaluate(() => document.getElementById('player-root').classList.contains('show-controls')
    && !document.documentElement.classList.contains('picture') && !document.getElementById('picture-mark')));
  await playInWindow();
  await check('Play takes the film up, with the controls over it', !!await waitFor(() => ui.requests('load').length === 2) && !!await shows('top,bottom', { timeout: 20000 }), await why());

  // The player is gone without a word.
  tell('crash');
  await check('a player that crashed gives the page back', !!await inWindow() && !!await sameSize(), await why());
  await playInWindow();
  await check('and can be used again', !!await shows('top,bottom', { timeout: 20000 }), await why());

  // Somebody held Back.
  tell('keys back');
  await check('the player can take the keys for the rest of the film', !!await waitFor(async () => !(await on())));
  await page.waitForTimeout(2500);
  await check('and keeps them', !(await on()) && !(await seen()).forward && await get('exclusive-display'), await why());
  await ui.close();
  await check('until the film is over', !!await inWindow() && !!await sameSize(), await why());

  // One episode after the other: the display stays, and the page where it is.
  await page.evaluate(async () => {
    window.__states = [];
    window.__nextAnswers = [];
    window.shell.mpv.onProperty((name, value) => { if (name === 'external-next') window.__nextAnswers.push(value); });
    const videos = [1, 2, 3].map((e) => ({ id: `mock:dvseries:1:${e}`, season: 1, episode: e, title: `Episode ${e}`, released: '2020-01-01T00:00:00.000Z' }));
    await (await import('./js/streams.js')).playFlow({ type: 'series', id: 'mock:dvseries', name: 'Dolby Series', videos }, videos[0], { preferBinge: 'mock-dv' });
  });
  await check('an episode has the page over it', !!await waitFor(async () => (await seen()).forward && (await get('duration')) === 5400, { timeout: 25000 }), await why());
  await page.evaluate(() => { window.shell.picture.onState(() => window.__states.push(window.shell.picture.state().on)); window.shell.mpv.command('seek', 5350, 'absolute'); });
  await check('the next one is looked into', !!await waitFor(() => page.evaluate(() => window.__nextAnswers.at(-1)?.dolbyVision === true), { timeout: 25000 }));
  const loads = ui.requests('load').length, handOvers = ui.calls().length;
  tell('eof');
  await check('it follows', !!await waitFor(() => ui.requests('load').length === loads + 1, { timeout: 20000 }) && ui.requests('load').at(-1).url.endsWith('episode=2'), await why());
  await check('with the page over it', !!await waitFor(async () => (await seen()).forward && (await get('time-pos')) < 100 && !(await get('seeking')), { timeout: 20000 }), await why());
  await press('KEY_UP');
  await check('and its own title', !!await shows('top,bottom') && (await page.text('.pl-sub')).startsWith('S01E02'), await why());
  await check('the display was never given back', ui.calls().length === handOvers && await on(), ui.calls().slice(handOvers).join());

  // Paused, it does not keep the display for ever.
  await press('KEY_PLAYPAUSE');
  await check('a paused film has its controls', !!await waitFor(() => get('pause')) && !!await shows('top,bottom'), await why());
  await check('after a while the display goes back', !!await waitFor(() => ui.calls().slice(handOvers).includes('Release'), { timeout: 20000 }) && !!await inWindow(), await why());
  await check('to the page with its controls, still paused', await get('pause') && !!await sameSize()
    && await page.evaluate(() => document.getElementById('player-root').classList.contains('show-controls')), await why());
  await playInWindow();
  await check('and Play goes on over the film', !!await shows('top,bottom', { timeout: 20000 }) && ui.requests('load').length === loads + 2, await why());

  await check('no uncaught page errors', ui.errors.length === 0, ui.errors.join('; '));
  await check('the page said nothing the shell could not use', !ui.log.some((l) => l.includes('make no sense') || l.includes('pictures refused')), ui.log.filter((l) => /sense|refused/.test(l)).join('\n'));
  await ui.saveCoverage();
  ui.stopping = true;
  page.evaluate(() => window.shell.quit()).catch(() => {});
  await check('the app ends in the middle of a film without a crash', !!await waitFor(() => ui.exit !== null, { timeout: 10000 }) && ui.exit === 0,
    `${ui.exit}\n${ui.log.slice(-10).join('\n')}`);
});
