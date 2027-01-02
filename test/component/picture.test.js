// The player UI over a film another program shows (ui/js/picture.js), in headless Chromium at the
// television's size and ratio, against a shell and a player that do what docs/dv-player-ui-interface.md says.
//   npm run test:component     (SHOTS=1 also keeps both sides of each comparison)

const fs = require('fs');
const path = require('path');
const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');
const installFakeNativeShell = require('../lib/fake-native-shell.js');
const { FakePlayer } = require('../lib/fake-picture.js');

const UI_PORT = 8109;
const SHOT_DIR = process.env.SHOT_DIR || path.join(__dirname, '..', 'shots');
const WIDTH = 3840, HEIGHT = 2160, SCALE = 2.25;
const TV = { on: true, width: WIDTH, height: HEIGHT, scale: SCALE };
const MOVIE = { type: 'movie', id: 'mock:cast-full', name: 'The Glass Cartographer' };
const SHOW = { type: 'series', id: 'mock:series1', name: 'Mock Series' };
const TRACKS = [
  { id: 1, type: 'video', selected: true, codec: 'hevc' },
  { id: 1, type: 'audio', selected: true, codec: 'truehd', lang: 'eng', 'demux-channel-count': 8 },
  { id: 2, type: 'audio', codec: 'eac3', lang: 'ger', 'demux-channel-count': 6 },
  { id: 1, type: 'sub', lang: 'eng' }, { id: 2, type: 'sub', lang: 'spa' }, { id: 3, type: 'sub', lang: 'jpn' },
];

async function start(cleanup, { shell = { picture: true }, settings = {} } = {}) {
  const session = await openUi({ uiPort: UI_PORT, cleanup, pageOptions: { viewport: { width: 1707, height: 960 }, deviceScaleFactor: SCALE } });
  const { page } = session;
  await page.addInitScript(installFakeNativeShell, shell);
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base, extra]) => {
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off', castAuto: 'manual', ...extra }));
  }, [manifest, mockAddon.BASE, settings]);
  await page.goto(session.url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  const shell_ = (fn, ...args) => page.evaluate(([f, a]) => window.__fakePicture[f](...a), [fn, args]);
  const mpv = (fn, ...args) => page.evaluate(([f, a]) => window.__fakeMpv[f](...a), [fn, args]);
  return {
    ...session, mpv,
    shell: shell_,
    key: async (k, wait = 100, repeat = false) => { await mpv('key', k, repeat); await page.waitForTimeout(wait); },
    // A film with the display, standing still at ten minutes.
    play: async (meta = MOVIE, more = {}) => {
      await page.evaluate(async ([url, m, extra]) => {
        const player = await import('/ui/js/player.js');
        player.openPlayer({ url, meta: m, streamTitle: '2160p WEB-DL Dolby Vision', ...extra, onNext: () => {} });
      }, [`${mockAddon.BASE}/sample.webm`, meta, more]);
      await page.waitForFunction(() => window.__fakeMpv.state.duration > 0);
      await page.evaluate((tracks) => {
        clearInterval(window.__fakeMpv.state.timer);
        window.__fakeMpv.emit('track-list', tracks);
        window.__fakeMpv.emit('duration', 7200);
        window.__fakeMpv.emit('demuxer-cache-time', 700);
        window.__fakeMpv.emit('time-pos', 600);
        window.__fakeMpv.emit('exclusive-display', true);
      }, TRACKS);
      await shell_('set', TV);
      await page.waitForTimeout(200);
    },
    close: () => page.evaluate(async () => (await import('/ui/js/player.js')).closePlayer()),
    // The reports since the last call.
    reports: () => page.evaluate(() => window.__fakePicture.reports.splice(0)),
    button: (label) => page.evaluate((l) => [...document.querySelectorAll('.player-btn:not(.hidden)')].find((b) => b.textContent.includes(l)).focus(), label),
  };
}

const layer = (report, kind) => report?.layers.find((l) => l.kind === kind);
const area = (rects) => rects.reduce((sum, [, , w, h]) => sum + w * h, 0);

// ---- the look --------------------------------------------------------------------

flow('over the film the player looks as it does in the window', async ({ check, cleanup }) => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const ui = await start(cleanup);
  const { page } = ui;
  const screen = new FakePlayer(page, WIDTH, HEIGHT);
  cleanup(() => screen.close());
  // Animations stand still a third of the way in, on both sides.
  const still = () => page.evaluate(() => document.getAnimations().forEach((a) => {
    if (a.effect.getTiming().iterations === Infinity || a.animationName === 'flash') { a.pause(); a.currentTime = 250; } else a.finish();
  }));
  const looks = async (name, kinds) => {
    await still();
    const { kinds: shown, wrong } = await screen.settle();
    await ui.shell('set', { on: false });
    await page.waitForTimeout(150);
    await still();
    const d = await screen.against(process.env.SHOTS && ['film', 'window'].map((side) => path.join(SHOT_DIR, `picture-${name}-${side}.png`)));
    console.log(`  ${name}: ${d.over} of ${WIDTH * HEIGHT} pixels differ by more than 2 of 255`);
    await check(`${name}: the layers are ${kinds.join(', ')}`, shown.join() === kinds.join(), shown.join());
    // The turning ring has one edge that is drawn anew each time.
    await check(`${name}: it is the window's picture`, d.over < WIDTH * HEIGHT / 5000 && d.blocks.length <= (kinds.includes('centre') ? 4 : 0), JSON.stringify(d));
    await check(`${name}: what the page did not report has not changed`, wrong.length === 0, JSON.stringify(wrong));
    await screen.forget();
    await ui.shell('set', { on: true });
    await page.waitForTimeout(100);
  };
  await page.evaluate(() => { window.__fakePicture.auto = false; window.__fakeMpv.chapters = [{ title: 'Recap', time: 590 }, { title: 'Part 1', time: 680 }]; });
  // A comparison can take longer than the player waits before it hides the controls, seeks, or takes OK
  // and Back away from the skip button.
  const waits = [['player', 'AUTOHIDE_MS'], ['player', 'SEEK_COMMIT_MS'], ['skipbutton', 'HOLD_OK_MS']].map(([file, name]) =>
    Number(fs.readFileSync(path.join(__dirname, `../../ui/js/${file}.js`), 'utf8').match(new RegExp(`const ${name} = (\\d+);`))[1]));
  await page.evaluate((held) => {
    const real = window.setTimeout, now = Date.now();
    window.setTimeout = (fn, ms, ...more) => real(fn, held.includes(ms) ? 1e6 : ms, ...more);
    Date.now = () => now;
  }, waits);

  await ui.play(SHOW, { videoId: 'mock:series1:1:1', videoLabel: 'S01E01', nextVideo: { id: 'mock:series1:1:2' } });
  await looks('skip', ['skip']);
  await ui.key('ArrowRight');
  await ui.key('ArrowRight');
  await looks('scrub', ['bottom', 'skip']);
  await ui.key('GoBack');
  await ui.key('ArrowUp');
  await looks('controls', ['top', 'bottom']);
  await ui.button('Audio');
  await ui.key('Enter', 300);
  await looks('audio-menu', ['top', 'bottom', 'scrim', 'menu']);
  await ui.key('ArrowDown');
  await looks('audio-menu-moved', ['top', 'bottom', 'scrim', 'menu']);
  await ui.key('GoBack', 200);
  await ui.button('Subtitles');
  await ui.key('Enter', 300);
  await looks('subtitle-menu', ['top', 'bottom', 'scrim', 'menu']);
  await ui.key('GoBack', 200);
  await page.evaluate(async () => { const { toast } = await import('/ui/js/ui.js'); toast('The TV screen is in use. The film stays paused.', 'info', 1e6); toast('This stream could not be played', 'error', 1e6); });
  await page.waitForTimeout(300);
  await looks('notices', ['top', 'bottom', 'toast']);
  await page.evaluate(() => document.getElementById('toast-root').replaceChildren());
  await page.evaluate(() => window.__fakeMpv.emit('paused-for-cache', true));
  await looks('buffering', ['top', 'bottom', 'centre']);
  await page.evaluate(() => window.__fakeMpv.emit('paused-for-cache', false));
  await ui.key('GoBack', 200);
  await ui.key('MediaPlayPause', 50);
  await still();
  await looks('flash', ['centre']);
  await ui.close();

  await ui.play(MOVIE);
  await page.waitForFunction(() => document.querySelectorAll('.cast-person').length > 1);
  await ui.key('ArrowUp');
  await page.evaluate(() => { document.querySelector('.cast-preview').classList.add('on'); document.getElementById('player-root').classList.add('show-cast-preview'); });
  await page.waitForTimeout(500);
  await looks('cast-preview', ['preview', 'top', 'bottom']);
  await page.evaluate(() => { document.querySelector('.cast-preview').classList.remove('on'); document.getElementById('player-root').classList.remove('show-cast-preview'); });
  await page.waitForTimeout(500);
  await ui.button('Cast & more');
  await ui.key('Enter', 500);
  await looks('cast-panel', ['panel']);
  await ui.close();
  await ui.saveJsCoverage();
  await check('no uncaught page errors', ui.pageErrors.length === 0, ui.pageErrors.join('; '));
});

// ---- what is reported ----------------------------------------------------------------

flow('the page reports its layers and what changes in them', async ({ check, cleanup }) => {
  const ui = await start(cleanup);
  const { page } = ui;
  const html = () => page.evaluate(() => `${document.documentElement.className}|${!!document.getElementById('picture-mark')}|${document.documentElement.hasAttribute('data-calm')}`);
  const before = await html();

  // ---- off ----
  await check('off: the page is as it always was', !before.includes('picture') && before.includes('|false|false'), before);
  await ui.shell('ping', 1);
  await check('off: a ping is answered, as not ready', (await page.evaluate(() => window.__fakePicture.pongs.at(-1))).ready === false);
  await ui.shell('set', { ...TV, scale: 0 });
  await check('a state without a ratio counts as off', (await html()) === before && (await ui.reports()).length === 0);
  await ui.shell('set', { on: false });

  // ---- a film ----
  await ui.play(SHOW, { videoId: 'mock:series1:1:1', videoLabel: 'S01E01', nextVideo: { id: 'mock:series1:1:2' } });
  let got = await ui.reports();
  const first = got[0];
  await check('a film starts: both bars are made ready, hidden', ['top', 'bottom'].every((k) => layer(first, k)?.opacity === 0 && area(layer(first, k).dirty) === area([layer(first, k).rect])),
    JSON.stringify(first));
  await check('the bars have the sizes the page lays them out in', String(layer(first, 'top').rect) === '0,0,3840,579' && String(layer(first, 'bottom').rect) === '0,1302,3840,858',
    JSON.stringify(first.layers.map((l) => l.rect)));
  await check('layers come bottom to top, within the application\'s range', first.layers.every((l, i, all) => l.z >= -1000 && l.z <= -1 && (!i || l.z > all[i - 1].z)));
  await page.waitForTimeout(2500);
  await check('with everything hidden and the film standing still nothing is said', (await ui.reports()).length === 0);
  await check('the picture\'s number is outside of every layer', first.layers.every(({ rect: [x, y, w, h] }) =>
    first.markAt.x >= x + w || first.markAt.x + 8 <= x || first.markAt.y >= y + h || first.markAt.y + 128 <= y));

  // ---- the seek line ----
  await ui.mpv('emit', 'time-pos', 601);
  await page.waitForTimeout(100);
  got = await ui.reports();
  const line = layer(got[0], 'bottom')?.dirty || [];
  await check('a second later the seek line is reported, and only that', got.length === 1 && line.length === 1 && line[0][3] < 130 && area(line) < 400000, JSON.stringify(got));
  await ui.mpv('emit', 'time-pos', 601.2);
  await page.waitForTimeout(100);
  await check('less than that changes nothing in the picture', (await ui.reports()).length === 0);

  // ---- bars come and go ----
  await ui.key('ArrowUp');
  got = await ui.reports();
  await check('Up: the bars fade in', layer(got[0], 'top').opacity === 1 && layer(got[0], 'bottom').opacity === 1 && layer(got[0], 'bottom').fade === 200, JSON.stringify(got[0]));
  await page.waitForTimeout(700);
  await ui.reports();
  const markNow = () => page.evaluate(() => { window.__fakePicture.ping(2); return window.__fakePicture.pongs.at(-1).mark; });
  const number = await markNow();
  await ui.key('GoBack', 20);
  got = await ui.reports();
  await check('Back: they fade out without new pixels, under the same number', got.length === 1 && layer(got[0], 'bottom').opacity === 0 && got[0].mark === number
    && got[0].layers.every((l) => !l.dirty.length && !l.live.length), JSON.stringify(got));
  await ui.key('ArrowDown', 20);
  got = await ui.reports();
  await check('and in again the same way, with Play still focused', got.length === 1 && layer(got[0], 'top').opacity === 1 && got[0].mark === number, JSON.stringify(got));
  await page.waitForTimeout(4500);
  got = await ui.reports();
  await check('what shows is compared now and then, every 2 s at most', got.length >= 1 && got.length <= 3
    && got.every((r) => layer(r, 'bottom').check.length === 1 && !layer(r, 'bottom').dirty.length), JSON.stringify(got));

  // ---- keys that come as events of the view ----
  await page.keyboard.press('Escape');
  await page.waitForTimeout(50);
  got = await ui.reports();
  await check('a key event does the same as a forwarded key', layer(got[0], 'bottom')?.opacity === 0, JSON.stringify(got));
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(700);
  await ui.reports();

  // ---- the focus ----
  await ui.key('ArrowRight', 400);
  got = await ui.reports();
  const moved = got.flatMap((r) => layer(r, 'bottom').dirty);
  const lively = got.flatMap((r) => layer(r, 'bottom').live);
  await check('Right: two buttons change, and nothing around them', moved.length >= 2 && moved.every((r) => r[2] < 400 && r[3] < 330), JSON.stringify(moved));
  await check('their growing is announced as movement', lively.length >= 1 && lively.every((l) => l.hz === 0 && l.rect[2] < 700), JSON.stringify(lively));
  await check('and its end too', layer(got.at(-1), 'bottom').live.length === 0);

  // ---- a menu ----
  await ui.button('Audio');
  await page.waitForTimeout(400);
  await ui.reports();
  await ui.key('Enter', 400);
  got = await ui.reports();
  const menu = layer(got[0], 'menu');
  const scrim = layer(got[0], 'scrim');
  await check('a menu comes with its dimming', menu?.opacity === 1 && menu.fade === 180 && scrim?.color === '#030408' && scrim.opacity === 0.78 && scrim.fade === 150 && !('dirty' in scrim),
    JSON.stringify(got[0]));
  await check('it is cut tightly', area([menu.rect]) < WIDTH * HEIGHT / 2, String(menu.rect));
  await check('it grows into place', menu.live.length === 1);
  const cut = await page.evaluate(() => [getComputedStyle(document.querySelector('.player-bottom')).clipPath, getComputedStyle(document.querySelector('.modal')).clipPath]);
  await check('the bars are not drawn below it', cut[0].startsWith('path') && cut[1] === 'none', cut.join());
  const below = async () => (await ui.reports()).flatMap((r) => [...layer(r, 'bottom').dirty, ...layer(r, 'bottom').check]);
  await ui.mpv('emit', 'time-pos', 630);
  await page.waitForTimeout(100);
  const [mx, my, mw, mh] = menu.rect;
  const outside = ([x, y, w, h]) => x >= mx + mw || x + w <= mx || y >= my + mh || y + h <= my;
  const around = await below();
  await check('nothing is ever read from a bar below the menu', around.length > 0 && around.every(outside), JSON.stringify([menu.rect, around]));
  await ui.key('ArrowDown', 100);
  got = await ui.reports();
  await check('the next track: two rows change', layer(got[0], 'menu').dirty.length === 2 && area(layer(got[0], 'menu').dirty) < 800000, JSON.stringify(layer(got[0], 'menu')?.dirty));
  await ui.key('GoBack', 300);
  got = await ui.reports();
  await check('closed, both are gone at once', got.length > 0 && !layer(got[0], 'menu') && !layer(got[0], 'scrim'));
  await check('and what changed below is read now', !outside(layer(got[0], 'bottom').dirty.find((r) => !outside(r)) || [0, 0, 0, 0]), JSON.stringify(layer(got[0], 'bottom').dirty));
  await ui.key('Enter', 300);
  const again = layer((await ui.reports())[0], 'menu');
  await check('the next menu is another layer', again && again.id !== menu.id, `${menu.id} ${again?.id}`);
  await ui.key('GoBack', 300);

  // ---- speed ----
  await ui.button('Speed');
  await page.waitForTimeout(400);
  await ui.reports();
  const speeds = () => page.evaluate(() => window.__mpvLog.filter((l) => l[1] === 'speed').length);
  const asked = await speeds();
  await ui.key('Enter', 100);
  got = await ui.reports();
  await check('Speed answers with a notice and sets nothing', (await page.locator('#toast-root .toast').allTextContents()).join() === 'Playback speed cannot be changed in Dolby Vision.'
    && (await page.locator('.modal').count()) === 0 && (await speeds()) === asked);
  const notice = layer(got.at(-1), 'toast');
  await check('the notice is a layer that moves up', notice?.live.length === 1 && notice.opacity === 1, JSON.stringify(got.at(-1)));
  await page.evaluate(async () => (await import('/ui/js/ui.js')).toast('One more'));
  await page.waitForTimeout(400);
  const two = layer((await ui.reports()).at(-1), 'toast');
  await check('a second one makes it taller', two.rect[3] > notice.rect[3] && two.live.length === 0);

  // ---- the sound of the window, and the end ----
  await page.evaluate(() => { window.__fakeMpv.emit('exclusive-display', false); window.dispatchEvent(new Event('blur')); });
  await page.waitForTimeout(100);
  await check('moving in and out of the window does not pause the film', !(await page.evaluate(() => window.__fakeMpv.state.pause)));
  await ui.key('GoBack', 300);
  await ui.reports();
  await page.evaluate(() => { const bar = document.querySelector('.player-bottom'); window.__seen = []; const look = () => { window.__seen.push(Number(getComputedStyle(bar).opacity)); if (window.__seen.length < 12) requestAnimationFrame(look); }; window.__fakePicture.set({ on: false }); look(); });
  await page.waitForTimeout(400);
  const seen = await page.evaluate(() => window.__seen);
  await check('back in the window the hidden bars do not flash', seen.every((o) => o === 0), seen.join());
  const left = await page.evaluate(() => [document.querySelectorAll('[data-picture-out]').length, document.querySelector('.player-bottom').style.clipPath]);
  await check('and nothing of this is left in the page', (await html()).replace(' native-video-playing', '').replace('native-video-playing', '').trim() === before.trim() || (await html()).includes('|false|false'), await html());
  await check('no cut either', left[0] === 0 && left[1] === '', JSON.stringify(left));
  await page.waitForTimeout(2500);
  await check('and nothing more is said', (await ui.reports()).length === 0);
  await ui.shell('set', { on: true });
  await page.waitForTimeout(100);
  await ui.reports();
  await ui.close();
  await page.waitForTimeout(100);
  await check('between two films there is no layer but the notices', (await ui.reports()).at(-1).layers.every((l) => l.kind === 'toast'));
  await check('and Home behind it is not in the picture', await page.evaluate(() => getComputedStyle(document.getElementById('screens')).opacity === '0' && getComputedStyle(document.body).backgroundImage === 'none'));
  await ui.saveJsCoverage();
  await check('no uncaught page errors', ui.pageErrors.length === 0, ui.pageErrors.join('; '));
});

flow('pixels are asked for until they are taken, and layers wait for each other', async ({ check, cleanup }) => {
  const ui = await start(cleanup);
  const { page } = ui;
  const wait = (ms = 80) => page.waitForTimeout(ms);
  await page.evaluate(() => { window.__fakePicture.auto = false; });
  await ui.play(MOVIE);
  await page.waitForFunction(() => document.querySelectorAll('.cast-person').length > 1);
  await wait(300);
  const last = (await ui.reports()).at(-1);
  await ui.key('ArrowUp');
  let got = await ui.reports();
  await check('without an answer the bars are asked for again', area(layer(got.at(-1), 'top').dirty) === area([layer(last, 'top').rect]), JSON.stringify(got.at(-1)));
  await ui.shell('taken', got.at(-1).mark);
  await wait(500);
  for (const r of await ui.reports()) await ui.shell('taken', r.mark);
  await ui.key('GoBack');
  got = await ui.reports();
  await check('with one they are not', got.length && got.every((r) => !layer(r, 'top').dirty.length), JSON.stringify(got));
  await ui.shell('taken', 65000);
  await wait();
  await check('an answer to something else changes nothing', (await ui.reports()).length === 0);

  // The cast lies below both bars, which are see-through and always drawn.
  const preview = (on) => page.evaluate((v) => { document.querySelector('.cast-preview').classList.toggle('on', v); document.getElementById('player-root').classList.toggle('show-cast-preview', v); }, on);
  const drawn = () => page.evaluate(() => ['.cast-preview', '.player-top', '.player-bottom'].map((q) => getComputedStyle(document.querySelector(q)).opacity).join());
  await preview(true);
  await wait();
  got = await ui.reports();
  await check('a layer below another is drawn alone first', (await drawn()) === '1,0,0' && area(layer(got.at(-1), 'preview').dirty) === area([layer(got.at(-1), 'preview').rect]), `${await drawn()} ${JSON.stringify(got.at(-1))}`);
  await check('the upper ones stay on the television', layer(got.at(-1), 'top').opacity === 1 && !layer(got.at(-1), 'top').dirty.length);
  await check('hiding them in the picture does not take the focus', await page.evaluate(() => document.activeElement.classList.contains('player-btn')));
  await wait(400);
  for (const r of await ui.reports()) await ui.shell('taken', r.mark);
  await wait();
  await check('then they are back in the picture', (await drawn()) === '1,1,1', await drawn());
  await ui.reports();
  await page.evaluate(() => { document.querySelectorAll('.cast-person .cp-name')[3].textContent = 'Somebody Else'; });
  await wait();
  got = await ui.reports();
  await check('a change below them takes another turn, for that part only and only by what is in the way', (await drawn()) === '1,1,0' && area(layer(got.at(-1), 'preview').dirty) < 400000, JSON.stringify(layer(got.at(-1), 'preview').dirty));
  await ui.shell('taken', got.at(-1).mark);
  await wait();
  await ui.reports();
  await preview(false);
  await wait(50);
  got = await ui.reports();
  await check('leaving, it fades out and is not read', layer(got[0], 'preview').opacity === 0 && layer(got[0], 'preview').fade === 350 && !layer(got[0], 'preview').dirty.length, JSON.stringify(got));
  await preview(true);
  await wait(50);
  got = await ui.reports();
  await check('back before it is gone, it is the same layer, read anew', layer(got.at(-1), 'preview').id === 'preview' && layer(got.at(-1), 'preview').dirty.length > 0);
  for (const r of got) await ui.shell('taken', r.mark);
  await preview(false);
  await wait(500);
  await check('after its fade it is gone', !layer((await ui.reports()).at(-1), 'preview'));

  // ---- the player lost everything ----
  await ui.shell('resync');
  await wait();
  got = await ui.reports();
  await check('after a loss everything is sent again', got.length > 0 && ['top', 'bottom'].every((k) => area(layer(got[0], k).dirty) === area([layer(got[0], k).rect])));

  // ---- the ratio ----
  const cdp = await page.context().newCDPSession(page);
  const ratio = (deviceScaleFactor, width = 1707) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 960, deviceScaleFactor, mobile: false });
  const pong = () => page.evaluate(() => { window.__fakePicture.ping(7); return window.__fakePicture.pongs.at(-1); });
  await page.evaluate(() => { window.__fakePicture.auto = true; });
  await ratio(1);
  await wait(200);
  await ui.reports();
  await ui.mpv('emit', 'time-pos', 700);
  await ui.key('ArrowUp', 200);
  await check('at another ratio nothing is reported', (await ui.reports()).length === 0);
  const wrong = await pong();
  await check('and a ping says so', wrong.n === 7 && wrong.ready === false && wrong.scale === 1 && wrong.visible === true && typeof wrong.focused === 'boolean', JSON.stringify(wrong));
  await ratio(SCALE);
  await wait(300);
  got = await ui.reports();
  await check('once it is right again everything is', got.length > 0 && layer(got[0], 'bottom').opacity === 1 && area(layer(got[0], 'bottom').dirty) === area([layer(got[0], 'bottom').rect]), JSON.stringify(got[0]));
  await check('and the ping as well', (await pong()).ready === true);
  await ui.shell('set', { width: 1920, height: 1080 });
  await wait();
  await ui.reports();
  await check('a page of the wrong size is not ready', (await pong()).ready === false);
  await ui.shell('set', TV);
  await ui.close();
  await ui.saveJsCoverage();
  await check('no uncaught page errors', ui.pageErrors.length === 0, ui.pageErrors.join('; '));
});

// ---- the stylesheet and the table --------------------------------------------------------

flow('the page reports what the stylesheet shows, and the reduced forms', async ({ check, cleanup }) => {
  const ui = await start(cleanup);
  const { page } = ui;
  await ui.play(MOVIE);
  await ui.shell('set', { on: false });
  await page.waitForTimeout(100);
  const table = await page.evaluate(async () => {
    const { LAYERS } = await import('/ui/js/picture.js');
    const names = ['show-seek', 'show-controls', 'show-cast-preview', 'show-cast-panel'];
    const root = document.getElementById('player-root');
    const off = [];
    for (let n = 0; n < 16; n++) {
      names.forEach((name, i) => root.classList.toggle(name, !!(n >> i & 1)));
      document.getAnimations().filter((a) => a.transitionProperty).forEach((a) => a.finish());
      for (const kind of ['top', 'bottom']) {
        const spec = LAYERS.find((l) => l.kind === kind);
        if (Number(getComputedStyle(root.querySelector(`.player-${kind}`)).opacity) !== (spec.shown() ? 1 : 0)) off.push(`${kind}: ${root.className}`);
      }
    }
    names.forEach((name) => root.classList.remove(name));
    const ms = (el, what, i = 0) => parseFloat(getComputedStyle(el)[what].split(',')[i]) * 1000;
    const times = { top: ms(root.querySelector('.player-top'), 'transitionDuration'), bottom: ms(root.querySelector('.player-bottom'), 'transitionDuration'),
      preview: ms(root.querySelector('.cast-preview'), 'transitionDuration'), panel: ms(root.querySelector('.cast-panel'), 'transitionDuration') };
    const { openModal, el } = await import('/ui/js/ui.js');
    const modal = openModal(el('div', { class: 'modal' }, el('button', { class: 'focusable list-item', text: 'x' })));
    const backdrop = document.querySelector('.modal-backdrop');
    Object.assign(times, { scrim: ms(backdrop, 'animationDuration'), menu: ms(backdrop.firstElementChild, 'animationDuration') });
    const colour = getComputedStyle(backdrop).backgroundColor;
    modal.close();
    const scrim = LAYERS.find((l) => l.kind === 'scrim').solid;
    return { off, times, fades: Object.fromEntries(LAYERS.filter((l) => times[l.kind] !== undefined).map((l) => [l.kind, l.fade])), colour,
      scrim: `rgba(${[1, 3, 5].map((i) => parseInt(scrim.color.slice(i, i + 2), 16)).join(', ')}, ${scrim.opacity})` };
  });
  await check('for every combination of classes the bars are reported as the stylesheet shows them', table.off.length === 0, table.off.join(' | '));
  await check('the fades take as long as the stylesheet\'s', Object.entries(table.times).every(([k, ms]) => Math.round(ms) === table.fades[k]), JSON.stringify(table));
  await check('the dimming is the stylesheet\'s', table.colour === table.scrim, `${table.colour} ${table.scrim}`);

  // ---- calm ----
  const calm = (list) => ui.shell('set', { on: true, calm: list });
  const moves = async (act, kind) => { await ui.reports(); await act(); await page.waitForTimeout(600); return (await ui.reports()).flatMap((r) => layer(r, kind)?.live || []); };
  const picker = (rows) => page.evaluate(async (n) => { const { pickerModal } = await import('/ui/js/ui.js'); pickerModal('Long', Array.from({ length: n }, (_, i) => ({ label: `Row ${i}`, value: i }))); }, rows);
  await ui.key('ArrowUp', 400);
  await calm(['menu']);
  await page.waitForTimeout(300);
  await check('reduced: a menu does not grow', (await moves(() => picker(30), 'menu')).length === 0);
  const scrolls = async () => { await ui.reports(); await ui.key('ArrowDown', 700); return (await ui.reports()).filter((r) => layer(r, 'menu').dirty.length).length; };
  for (let i = 0; i < 9; i++) await ui.key('ArrowDown', 30);
  await page.waitForTimeout(600);
  const jumped = await scrolls();
  await calm([]);
  const glided = await scrolls();
  await check('reduced: and its list jumps', jumped > 0 && jumped <= 2 && glided > jumped + 3, `${jumped} ${glided}`);
  await ui.key('GoBack', 300);
  await check('in full the buttons grow', (await moves(() => ui.key('ArrowRight'), 'bottom')).length > 0);
  await calm(['all']);
  await page.waitForTimeout(300);
  await check('reduced: they change in one step', (await moves(() => ui.key('ArrowRight'), 'bottom')).length === 0);
  await check('reduced: a notice appears in place', (await moves(() => page.evaluate(async () => (await import('/ui/js/ui.js')).toast('Hello')), 'toast')).length === 0);
  const ring = async () => { await ui.reports(); await ui.mpv('emit', 'paused-for-cache', true); await page.waitForTimeout(150); const r = layer((await ui.reports()).at(-1), 'centre'); await ui.mpv('emit', 'paused-for-cache', false); return r.live; };
  await check('reduced: the ring turns at 15 pictures a second', (await ring()).every((l) => l.hz === 15));
  await calm(['bottom']);
  await check('in full at the film\'s rate', (await ring()).every((l) => l.hz === 0));

  // ---- Stats, and a page that starts during a film ----
  await ui.key('Info', 1300);
  const stats = (await ui.reports()).filter((r) => layer(r, 'stats')?.dirty.length);
  await check('Stats is a layer, read anew every second', stats.length >= 2, String(stats.length));
  await ui.key('Info', 200);
  await check('and gone when it is turned off', !layer((await ui.reports()).at(-1), 'stats'));
  await ui.close();
  await ui.saveJsCoverage();
  await page.addInitScript((tv) => { window.__fakePicture.state = tv; }, TV);
  await page.reload();
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  await check('a page that starts during a film is in this mode at once', await page.evaluate(() => document.documentElement.classList.contains('picture')));
  await ui.saveJsCoverage();
  await check('no uncaught page errors', ui.pageErrors.length === 0, ui.pageErrors.join('; '));
});
