// The page's own controls over a Dolby Vision film: the real binary, whose view moves off-screen
// while the fake external player (native/tests/fake-display.cpp) has the display, and a stand-in for
// ui/js/picture.js that speaks docs/dv-player-ui-interface.md through window.shell.picture. What the
// player would show is compared as a picture. Qt Quick draws on one thread here, which the move needs
// (native/README.md); native.test.js runs the same films without that, and there nothing changes.
//
//   NATIVE_BIN=native/build/stremio-tv-native node test/run-level.js integration

const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { PNG } = require('playwright-core/lib/utilsBundle');
const { CdpPage } = require('../lib/cdp-page.js');
const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { saveCoverage } = require('../lib/browser-coverage.js');

const BIN = process.env.NATIVE_BIN || path.join(__dirname, '..', '..', 'native', 'build', 'stremio-tv-native');
const CDP_PORT = Number(process.env.CDP_PORT || 9333) + 2;

async function waitFor(fn, { timeout = 15000, interval = 100 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, interval));
  }
}

// Runs in the page: one layer, a box at the bottom, and the number of its report beside it.
function standIn() {
  const picture = window.shell.picture;
  const root = document.createElement('div');
  root.style.cssText = 'position:fixed;inset:0;z-index:99999;background:transparent;display:none';
  root.innerHTML = '<canvas width="1" height="16" style="position:absolute;left:0;top:0;image-rendering:pixelated"></canvas>'
    + '<div style="position:absolute;background:#f00"></div>';
  document.body.append(root);
  const [canvas, bar] = root.children;
  const me = { keys: [], taken: 0, mark: 0, resyncs: 0, frozen: false };
  const BOX = [300, 1500, 1200, 300];
  const CELL = 8;
  me.report = () => {
    const { on, width, height, scale } = picture.state();
    if (!on) return;
    const wide = Math.abs(innerWidth * scale - width) <= 2 * scale && Math.abs(innerHeight * scale - height) <= 2 * scale;
    me.ready = wide && Math.abs(devicePixelRatio - scale) < 0.001;
    if (!me.ready) return;
    me.mark += 1;
    const g = canvas.getContext('2d');
    for (let i = 0; i < 16; i += 1) { g.fillStyle = (me.mark >> (15 - i)) & 1 ? '#fff' : '#000'; g.fillRect(0, i, 1, 1); }
    canvas.style.width = `${CELL / scale}px`;
    canvas.style.height = `${16 * CELL / scale}px`;
    ['left', 'top', 'width', 'height'].forEach((side, i) => { bar.style[side] = `${BOX[i] / scale}px`; });
    picture.report({ mark: me.mark, markAt: { x: 0, y: 0, cell: CELL },
      layers: [{ id: 'bottom', kind: 'bottom', z: -890, rect: BOX, opacity: 1, fade: 0, dirty: [BOX], check: [], live: [] }] });
  };
  const onState = (state) => {
    root.style.display = state.on ? '' : 'none';
    me.ready = false;
    me.report();
  };
  picture.onState(onState);
  picture.onTaken((mark) => { me.taken = mark; });
  picture.onResync(() => { me.resyncs += 1; me.report(); });
  picture.onPing((n) => {
    if (me.frozen) return;
    if (!me.ready) me.report();
    me.hasFocus = document.hasFocus();
    picture.pong(n, { ready: !!me.ready, focused: document.hasFocus(), visible: document.visibilityState === 'visible', scale: devicePixelRatio, mark: me.mark });
  });
  me.paint = (colour) => { bar.style.background = colour; me.report(); };
  for (const type of ['keydown', 'keyup']) {
    window.addEventListener(type, (e) => {
      if (!picture.state().on) return;
      me.keys.push(`${type === 'keydown' ? (e.repeat ? '*' : '+') : '-'}${e.key}${e.isTrusted ? '' : '?'}`);
      e.stopImmediatePropagation();
      e.preventDefault();
    }, true);
  }
  window.__picture = me;
  onState(picture.state());
}

flow('the player page over a Dolby Vision film', async ({ check, cleanup }) => {
  const addon = mockAddon.createServer().listen(mockAddon.PORT);
  cleanup(() => new Promise((resolve) => { addon.closeAllConnections?.(); addon.close(() => resolve()); }));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'player-ui-'));
  cleanup(() => fs.rmSync(temp, { recursive: true, force: true }));

  const fake = spawn(path.join(path.dirname(BIN), 'tests', 'fake-display'), [], { stdio: ['pipe', 'pipe', 'inherit'] });
  cleanup(() => fake.kill());
  const heard = [];
  let rest = '';
  fake.stdout.on('data', (d) => {
    const lines = (rest + d).split('\n');
    rest = lines.pop();
    heard.push(...lines.map((l) => JSON.parse(l)));
  });
  const tell = (line) => fake.stdin.write(`${line}\n`);
  const loads = () => heard.filter((h) => h.request?.cmd === 'load');
  await check('the display service is there', !!await waitFor(() => heard.some((h) => h.ready)));
  // What the television would show.
  let looks = 0;
  const look = async () => {
    const file = path.join(temp, `${looks += 1}.png`);
    const before = heard.filter((h) => h.look).length;
    tell(`look ${file}`);
    await waitFor(() => heard.filter((h) => h.look).length > before);
    const image = PNG.sync.read(fs.readFileSync(file));
    const at = (x, y) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)].join();
    return { ...heard.filter((h) => h.look).at(-1).look, at };
  };
  const shows = (colour) => waitFor(async () => {
    const seen = await look();
    return seen.forward && seen.at(900, 1650) === colour && seen.at(299, 1650) === '0,0,0' && seen.at(300, 1500) === colour && seen;
  }, { timeout: 20000, interval: 300 });

  const app = spawn(BIN, [], {
    env: {
      ...process.env,
      STREMIO_TV_TEST: '1',
      STREMIO_TV_RENDER_LOOP: 'basic',
      XDG_DATA_HOME: path.join(temp, 'data'),
      XDG_CONFIG_HOME: path.join(temp, 'config'),
      XDG_CACHE_HOME: path.join(temp, 'cache'),
      QTWEBENGINE_REMOTE_DEBUGGING: `127.0.0.1:${CDP_PORT}`,
      QTWEBENGINE_CHROMIUM_FLAGS: `${process.env.QTWEBENGINE_CHROMIUM_FLAGS || ''} --disable-dev-shm-usage`.trim(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  const onOutput = (d) => log.push(...String(d).split('\n').filter((l) => l.trim()));
  app.stdout.on('data', onOutput);
  app.stderr.on('data', onOutput);
  let exit = null;
  let page = null;
  let stopping = false;
  app.on('exit', (code, signal) => {
    exit = code ?? signal;
    if (stopping) return;
    console.log('--- last app log lines ---\n' + log.slice(-40).join('\n'));
    page?.close(new Error(`the app exited during the test (${exit})`));
  });
  cleanup(() => { stopping = true; if (exit === null) app.kill('SIGKILL'); });

  page = await waitFor(() => CdpPage.connect(CDP_PORT, 'index.html'), { timeout: 30000, interval: 500 });
  if (!page) throw new Error(`could not attach to the native app over CDP\n${log.slice(-30).join('\n')}`);
  cleanup(() => page.close());
  if (process.env.NODE_V8_COVERAGE) await page.startCoverage();
  await waitFor(() => page.evaluate(() => !!window.shell?.picture && window.shell.dolbyVisionOffered()));
  await page.evaluate(standIn);

  const me = (name) => page.evaluate((n) => window.__picture[n], name);
  const mpvGet = (name) => page.evaluate((n) => window.shell.mpv.get(n), name);
  const on = () => page.evaluate(() => window.shell.picture.state().on);
  const open = (episode) => page.evaluate(async (url) => {
    (await import('./js/player.js')).openPlayer({ url, meta: { type: 'movie', id: 'mock:dv', name: 'Dolby title' }, streamTitle: 'Dolby Vision sample', resumeTime: 6 });
  }, `${mockAddon.BASE}/sample-dv5-long.mkv?episode=${episode}`);
  const home = () => waitFor(async () => !(await mpvGet('exclusive-display')) && !(await on()), { timeout: 10000 });
  const why = async () => JSON.stringify({ heard: heard.slice(-6), me: await page.evaluate(() => ({ ...window.__picture, dpr: devicePixelRatio, size: [innerWidth, innerHeight], state: window.shell.picture.state() })), log: log.slice(-8) });

  await check('nothing is drawn off-screen without a film', !(await on()));
  const size = await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]);
  await page.evaluate(() => { window.__same = 'this page'; });

  await open(1);
  await check('the page is over the film, and only what it reported', !!await shows('255,0,0'), await why());
  const state = await page.evaluate(() => window.shell.picture.state());
  await check('it knows the picture', state.width === 3840 && state.height === 2160 && Math.abs(await page.evaluate(() => devicePixelRatio) - state.scale) < 0.001, JSON.stringify(state));
  await check('it is the same page, laid out as before', (await page.evaluate(() => window.__same)) === 'this page'
    && (await page.evaluate(() => innerWidth)) === size[0], await why());
  await check('it has the focus', !!await waitFor(() => me('hasFocus')));
  await page.evaluate(() => window.__picture.paint('#00f'));
  await check('a change is over the film too', !!await shows('0,0,255'), await why());

  // The remote, by the names a keyboard's keys have here: the page takes this Back like `GoBack`.
  await page.evaluate(() => { window.__picture.keys = []; });
  const KEYS = { KEY_OK: 'Enter', KEY_BACK: 'BrowserBack', KEY_UP: 'ArrowUp', KEY_LEFT: 'ArrowLeft', KEY_INFO: 'Info', KEY_PLAYPAUSE: 'MediaPlayPause',
    KEY_FASTFORWARD: 'MediaFastForward', KEY_REWIND: 'MediaRewind' };
  for (const key of Object.keys(KEYS)) { tell(`key ${key} down`); tell(`key ${key} up`); }
  const wanted = Object.values(KEYS).flatMap((name) => [`+${name}`, `-${name}`]);
  await waitFor(async () => (await me('keys')).length >= wanted.length, { timeout: 5000 });
  await check('the keys come as the keyboard would send them', JSON.stringify(await me('keys')) === JSON.stringify(wanted), JSON.stringify(await me('keys')));
  await page.evaluate(() => { window.__picture.keys = []; });
  tell('key KEY_RIGHT down');
  await page.waitForTimeout(1200);
  tell('key KEY_RIGHT up');
  await waitFor(async () => (await me('keys')).at(-1) === '-ArrowRight', { timeout: 3000 });
  const held = await me('keys');
  await check('a held arrow repeats', held[0] === '+ArrowRight' && held.length > 5 && held.slice(1, -1).every((k) => k === '*ArrowRight'), JSON.stringify(held));

  // Its event loop stands still for a while.
  await page.evaluate(() => { window.__picture.frozen = true; });
  await check('a page that does not answer loses the keys', !!await waitFor(async () => { const seen = await look(); return !seen.forward && seen.overlays.length === 0; }, { timeout: 8000, interval: 300 }));
  await check('and the film goes on', await mpvGet('exclusive-display'));
  await page.evaluate(() => { window.__picture.frozen = false; });
  await check('once it is well it is back', !!await shows('0,0,255'), await why());

  // The display comes back: the page goes on in the window.
  tell('home');
  await check('the page is in the window again', !!await home(), await why());
  await check('and is the same one', (await page.evaluate(() => window.__same)) === 'this page'
    && !!await waitFor(() => page.evaluate((was) => innerWidth === was[0] && innerHeight === was[1] && devicePixelRatio === was[2], size)), await why());
  await check('and draws there', !!await waitFor(() => page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
    setTimeout(() => resolve(false), 2000);
  }))));
  await page.evaluate(() => window.shell.mpv.set('pause', false));
  await check('the film is taken up with its controls', !!await shows('0,0,255') && loads().length === 2, await why());

  // The player is gone without a word.
  tell('crash');
  await check('a player that crashed gives the page back', !!await home(), await why());
  await page.evaluate(() => window.shell.mpv.set('pause', false));
  await check('and can be used again', !!await shows('0,0,255'), await why());

  // Somebody held Back.
  tell('keys back');
  await check('the player can take the keys for the rest of the film', !!await waitFor(async () => !(await on())));
  await page.waitForTimeout(2500);
  await check('and keeps them', !(await on()) && !(await look()).forward && await mpvGet('exclusive-display'));
  tell('home');
  await home();
  await page.evaluate(() => window.shell.mpv.set('pause', false));
  await check('until the next one', !!await shows('0,0,255'), await why());

  if (process.env.NODE_V8_COVERAGE) saveCoverage(await page.takeCoverage());
  stopping = true;
  page.evaluate(() => window.shell.quit()).catch(() => {});
  await check('the app ends in the middle of a film without a crash', !!await waitFor(() => exit !== null, { timeout: 10000 }) && exit === 0,
    `${exit}\n${log.slice(-10).join('\n')}`);
});
