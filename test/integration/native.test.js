// End-to-end test of the native Qt shell: launches the real binary (Qt Quick
// + WebEngine + libmpv), attaches over Chromium's remote debugging protocol,
// and drives it with remote keys against the local mock addon. Playback is
// verified through mpv's own properties, and SHOTS=1 saves composited window
// grabs (video included) to test/shots/native-*.png.
//
//   NATIVE_BIN=native/build/stremio-tv-native node test/run-level.js integration
//
// Needs a display (Wayland or X11). In Docker: native/dev/run-tests.sh.
// With mosquitto installed (the dev container), also tests the Home Assistant
// MQTT link against a real broker.

const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const { randomUUID } = require('crypto');
const { CdpPage } = require('../lib/cdp-page.js');
const { PNG } = require('playwright-core/lib/utilsBundle');
const mockAddon = require('../lib/mock-addon.js');
const ha = require('../lib/ha-helpers.js');
const { flow } = require('../lib/flow.js');
const { readMark } = require('../lib/fake-picture.js');
const { saveCoverage } = require('../lib/browser-coverage.js');

const BIN = process.env.NATIVE_BIN || path.join(__dirname, '..', '..', 'native', 'build', 'stremio-tv-native');
const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const SHOT_DIR = process.env.SHOT_DIR || path.join(__dirname, '..', 'shots');
// The host ui/js/trailer.js embeds trailers from.
const EMBED_HOST = 'www.youtube-nocookie.com';

// Shared memory in use (Chromium and PulseAudio keep buffers there; a container has 64 MB).
function shmUsage() {
  try {
    const st = fs.statfsSync('/dev/shm');
    const mb = (blocks) => Math.round(blocks * st.bsize / 1048576);
    const files = fs.readdirSync('/dev/shm').length;
    return `/dev/shm: ${mb(st.blocks - st.bfree)} of ${mb(st.blocks)} MB used, ${files} files`;
  } catch (e) { return `/dev/shm: ${e.message}`; }
}

async function waitFor(fn, { timeout = 15000, interval = 200 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, interval));
  }
}

// Records a PulseAudio source for `ms` and returns the loudest 16-bit sample.
function recordPeak(source, ms) {
  return new Promise((resolve) => {
    const rec = spawn('parec', ['-d', source, '--format=s16le', '--rate=48000', '--channels=2', '--raw'],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    let peak = 0;
    let rest = Buffer.alloc(0); // a sample split across chunks
    rec.stdout.on('data', (chunk) => {
      const buf = Buffer.concat([rest, chunk]);
      const end = buf.length & ~1;
      for (let i = 0; i < end; i += 2) peak = Math.max(peak, Math.abs(buf.readInt16LE(i)));
      rest = buf.subarray(end);
    });
    rec.on('error', () => resolve(0));
    setTimeout(() => { rec.kill(); resolve(peak); }, ms);
  });
}

flow('native shell end to end', async ({ check, cleanup }) => {
  const addon = mockAddon.createServer().listen(mockAddon.PORT);
  cleanup(() => new Promise((resolve) => { addon.closeAllConnections?.(); addon.close(() => resolve()); }));
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  const app = spawn(BIN, [], {
    env: {
      ...process.env,
      STREMIO_TV_TEST: '1',
      // No updater runs here: give up on an unanswered update request quickly.
      STREMIO_TV_UPDATE_ACK_MS: '1500',
      // The compositor here has no colour management: do everything else an HDR title needs.
      STREMIO_TV_HDR_UNTAGGED: '1',
      QTWEBENGINE_REMOTE_DEBUGGING: `127.0.0.1:${CDP_PORT}`,
      // A container's /dev/shm is 64 MB. Chromium keeps its shared memory there (compositor
      // frames, and a 2 MB pipe per file:// load), and a page reload ran it out: module loads
      // then failed with net::ERR_FAILED, or the web process was killed. The flag moves that
      // memory to /tmp; outside a container it changes nothing that matters.
      QTWEBENGINE_CHROMIUM_FLAGS: `${process.env.QTWEBENGINE_CHROMIUM_FLAGS || ''} --disable-dev-shm-usage`.trim(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const appLog = [];
  const onOutput = (d) => {
    for (const line of String(d).split('\n')) {
      if (!line.trim()) continue;
      appLog.push(line);
      if (process.env.VERBOSE || /\[mpv\]|GL:|error|Error|ERROR|FATAL|FAIL|terminated/.test(line)) console.log('  app:', line);
    }
  };
  app.stdout.on('data', onOutput);
  app.stderr.on('data', onOutput);
  let appExited = false;
  let stopping = false;
  let page = null;
  app.on('exit', (code, signal) => {
    appExited = true;
    console.log(`  app exited (${code ?? signal})`);
    // Exiting on its own would leave the test waiting on a dead DevTools
    // socket: closing it fails whatever the test is waiting for.
    if (!stopping) {
      console.log('\n--- last app log lines ---\n' + appLog.slice(-40).join('\n'));
      page?.close(new Error(`the app exited during the test (${code ?? signal})`));
    }
  });
  cleanup(() => { if (!appExited) app.kill('SIGKILL'); });

  let lastConnectError = null;
  page = await waitFor(() => CdpPage.connect(CDP_PORT, 'index.html')
    .catch((e) => { lastConnectError = e; return null; }), { timeout: 30000, interval: 500 });
  if (!page) {
    console.log(appLog.slice(-30).join('\n'));
    throw new Error(`could not attach to the native app over CDP: ${lastConnectError?.message}`);
  }
  cleanup(() => page.close());
  const pageErrors = [];
  page.onPageError((msg) => { console.log('PAGE ERROR:', msg); pageErrors.push(msg); });
  // The UI's JavaScript coverage, as Chromium measures it; kept whenever the
  // page is about to be replaced and at the end.
  const measured = !!process.env.NODE_V8_COVERAGE;
  if (measured) await page.startCoverage();
  const keepCoverage = async () => { if (measured) saveCoverage(await page.takeCoverage()); };

  const key = async (k, times = 1, delay = 150) => {
    for (let i = 0; i < times; i++) { await page.keyboard.press(k); await page.waitForTimeout(delay); }
  };
  const focusedText = () => page.evaluate(() => document.activeElement?.textContent?.trim().slice(0, 60) || '');
  const mpvGet = (name) => page.evaluate((n) => window.shell.mpv.get(n), name);
  const playerClass = (c) => page.evaluate((cls) => document.getElementById('player-root').classList.contains(cls), c);
  const shot = async (name) => {
    const file = path.join(SHOT_DIR, `native-${name}.png`);
    const ok = await page.evaluate((p) => window.shell.saveScreenshot(p), file);
    if (!ok) console.log(`  (screenshot ${name} failed)`);
    return ok ? file : null;
  };
  // The sample is SMPTE-style colour bars: in a correct frame the red and the
  // blue bar each cover about a sixth of the window. A stale UI frame over the
  // video, a black frame or a green (chroma-less) frame all score ~0.
  const barShares = (file) => {
    const png = PNG.sync.read(fs.readFileSync(file));
    let red = 0, blue = 0, total = 0;
    for (let y = 0; y < png.height; y += 4) {
      for (let x = 0; x < png.width; x += 4) {
        const i = (y * png.width + x) * 4;
        const [r, g, b] = [png.data[i], png.data[i + 1], png.data[i + 2]];
        if (r > 180 && g < 90 && b < 90) red++;
        if (b > 180 && r < 90 && g < 90) blue++;
        total++;
      }
    }
    return { red: red / total, blue: blue / total };
  };

  // ---- Bridge ----
  await page.waitForFunction(() => window.shell && window.shell.isNative, undefined, { timeout: 15000 });
  await check('native bridge exposes window.shell', true);
  await check('embedded mpv is available', await page.evaluate(() => !!window.shell.mpv));

  // Let the first start finish before reloading: it installs the default addons over the
  // network (up to 15 s each) and then renders Home. Reloading in the middle aborts that, and
  // the old page could still write its addons over the ones seeded below.
  await check('first start finishes', !!await waitFor(() => page.evaluate(() => localStorage.getItem('stv.firstRunDone') === '1'
    && !!window.stremioTV?.router && !!document.querySelector('#screens .screen')), { timeout: 45000, interval: 250 }));

  // Seed the mock addon + skip first run, then reload into it.
  console.log('  ' + shmUsage());
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.evaluate(([m, base]) => {
    localStorage.clear();
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    window.__beforeMockReload = true;
  }, [manifest, mockAddon.BASE]);
  await keepCoverage();
  await page.reload();
  await page.waitForFunction(() => !window.__beforeMockReload && !!window.shell?.bridge && !!window.stremioTV?.router)
    .catch(async (e) => {
      // Say what the reloaded page is missing before giving up.
      const state = await page.evaluate(() => ({
        beforeReload: !!window.__beforeMockReload, readyState: document.readyState, url: location.href,
        qt: typeof qt, transport: typeof qt !== 'undefined' && !!window.qt.webChannelTransport,
        shellReady: !!window.shellReady, shell: !!window.shell, bridge: !!window.shell?.bridge,
        stremioTV: !!window.stremioTV, screens: document.querySelectorAll('.screen').length,
        navigation: performance.getEntriesByType('navigation').map((n) => `${n.type} ${Math.round(n.duration)}ms`),
        resources: performance.getEntriesByType('resource').filter((r) => r.name.startsWith('file:'))
          .map((r) => `${r.name.split('/').pop()} ${Math.round(r.duration)}ms`).join(' '),
      })).catch((err) => `evaluate failed: ${err.message}`);
      console.log('  ' + shmUsage());
      console.log('browser log:\n  ' + page.log.join('\n  '));
      console.log('after reload:', JSON.stringify(state));
      console.log('--- last app log lines ---\n' + appLog.slice(-60).join('\n'));
      throw e;
    });
  await page.waitForSelector('.meta-card', { timeout: 15000 });
  await page.waitForTimeout(500);
  await check('home renders the mock catalog', await page.count('h2.row-title') >= 2);
  await shot('01-home');

  // ---- Remote navigation still works in WebEngine ----
  const before = await focusedText();
  await key('ArrowRight');
  await check('ArrowRight moves focus', before !== (await focusedText()));
  await key('ArrowLeft');

  // ---- Back acts once per press; the mouse's Back button is Back ----
  const onHome = () => page.evaluate(() => window.stremioTV.router.current() === 'home');
  await page.evaluate(() => {
    window.__mouseUps = [];
    window.addEventListener('mouseup', (e) => window.__mouseUps.push({ button: e.button, prevented: e.defaultPrevented }));
    window.__repeats = [];
    window.addEventListener('keydown', (e) => { if (e.repeat) window.__repeats.push(e.key); }, true);
  });
  await page.evaluate(() => document.querySelector('.meta-card').focus());
  await key('Enter');
  await page.waitForSelector('.detail-title', { timeout: 10000 });
  await page.keyboard.hold('Escape');
  await page.waitForTimeout(500);
  await check('the page sees the held key repeat', (await page.evaluate(() => window.__repeats)).includes('Escape'));
  await check('a held Back leaves one screen', (await onHome()) && (await page.count('.detail-title')) === 0);
  await check('a held Back does not go on to the exit prompt', (await page.count('.modal-backdrop')) === 0);
  await key('Enter');
  await page.waitForSelector('.detail-title', { timeout: 10000 });
  const uiPage = await page.evaluate(() => location.href);
  await page.mouseBack();
  await page.waitForTimeout(500);
  const mouseUp = await page.evaluate(() => window.__mouseUps.pop());
  await check('the page gets the mouse Back button as button 3 and prevents its default',
    mouseUp?.button === 3 && mouseUp.prevented, JSON.stringify(mouseUp));
  await check('the mouse Back button leaves one screen', (await onHome()) && (await page.count('.detail-title')) === 0);
  await check('the mouse Back button stays on the UI page', (await page.evaluate(() => location.href)) === uiPage);

  // ---- Detail -> streams -> play via mpv ----
  await page.evaluate(() => document.querySelector('.meta-card').focus());
  await key('Enter');
  await page.waitForSelector('.detail-title', { timeout: 10000 });
  await check('detail screen opens', (await page.text('.detail-title')).includes('Mock'));
  await key('Enter');
  await page.waitForSelector('.modal .list-item', { timeout: 10000 });
  await key('Enter'); // first stream: the playable sample
  const playing = await waitFor(async () => (await mpvGet('time-pos')) > 0.5, { timeout: 20000 });
  await check('mpv is playing the stream', !!playing, `time-pos=${await mpvGet('time-pos')}`);
  await check('page is transparent over the video',
    await page.evaluate(() => document.documentElement.classList.contains('native-video-playing')));
  await check('mpv picked a video output', !!(await mpvGet('video-params')), JSON.stringify(await mpvGet('video-params') || {}).slice(0, 90));
  await check('no HTML <video> element is used', await page.count('#player-root video') === 0);
  await page.waitForTimeout(1500);
  const playingShot = await shot('02-playing');
  // Overlay is hidden in lean-back mode: the centre must be mpv's video.
  const bars = playingShot ? barShares(playingShot) : { red: 0, blue: 0 };
  await check('video is visible through the transparent UI', bars.red > 0.1 && bars.blue > 0.1,
    `red bar ${Math.round(bars.red * 100)}%, blue bar ${Math.round(bars.blue * 100)}%`);

  // ---- Audio reaches the sound server (dev container: PulseAudio null sink) ----
  const sink = process.env.STREMIO_TV_AUDIO_SINK;
  if (sink) {
    await check('mpv outputs to PulseAudio', (await mpvGet('current-ao')) === 'pulse', String(await mpvGet('current-ao')));
    const peak = await recordPeak(`${sink}.monitor`, 1500);
    await check('playback is audible on the sink', peak > 500, `peak ${peak}/32767`);
  } else {
    console.log('SKIP  audio checks (no STREMIO_TV_AUDIO_SINK)');
  }

  // ---- OK pauses / resumes ----
  await key('Enter');
  await check('OK pauses mpv', await waitFor(() => mpvGet('pause'), { timeout: 3000 }));
  await key('Enter');
  await check('OK resumes mpv', await waitFor(async () => (await mpvGet('pause')) === false, { timeout: 3000 }));

  // ---- Window blur pauses (focus-loss behaviour) ----
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await check('losing focus pauses mpv', await waitFor(() => mpvGet('pause'), { timeout: 3000 }));
  await check('paused overlay shows', await playerClass('show-controls'));
  // The app now in front needs the speakers: mpv must let go of the device.
  await check('losing focus closes the audio output', await waitFor(async () => !(await mpvGet('current-ao')), { timeout: 3000 }),
    `current-ao=${await mpvGet('current-ao')}`);
  await shot('03-paused-overlay');
  await key('Enter'); // focused Play button
  await check('OK on Play resumes', await waitFor(async () => (await mpvGet('pause')) === false, { timeout: 3000 }));
  await check('resuming reopens the audio output', await waitFor(async () => (await mpvGet('current-ao')) === 'pulse', { timeout: 5000 }),
    `current-ao=${await mpvGet('current-ao')}`);
  await page.keyboard.hold('Escape');
  await page.waitForTimeout(300);
  await check('a held Back hides the controls', !(await playerClass('show-controls')));
  await check('a held Back stays in the player', !(await playerClass('hidden')));

  // ---- Seek ----
  const t0 = await mpvGet('time-pos');
  await key('ArrowRight', 2, 200);
  const sought = await waitFor(async () => (await mpvGet('time-pos')) > t0 + 12, { timeout: 5000 });
  await check('ArrowRight seeks mpv forward', !!sought, `${t0?.toFixed(1)} -> ${(await mpvGet('time-pos'))?.toFixed(1)}`);
  await key('ArrowLeft');
  await check('ArrowLeft scrubs in seek mode', await playerClass('show-seek'));
  await page.keyboard.hold('Escape');
  await page.waitForTimeout(300);
  await check('a held Back in seek mode ends the scrub', !(await playerClass('show-seek')));
  await check('a held Back in seek mode stays in the player', !(await playerClass('hidden')));

  // ---- Subtitles: addon subtitle loaded by mpv ----
  await key('ArrowDown');
  await check('controls overlay appears', await playerClass('show-controls'));
  await key('ArrowRight');
  await check('focus on Subtitles button', (await focusedText()).includes('Subtitles'), await focusedText());
  await key('Enter');
  await page.waitForSelector('.modal');
  const subText = await page.text('.modal');
  await check('subtitle menu lists the addon subtitle', subText.includes('ENG'), subText.slice(0, 80));
  await key('ArrowDown');
  await key('Enter');
  const subLoaded = await waitFor(async () => {
    const tracks = (await mpvGet('track-list')) || [];
    return tracks.find((t) => t.type === 'sub' && t.external && t.selected);
  }, { timeout: 8000 });
  await check('mpv loaded + selected the addon subtitle', !!subLoaded, subLoaded ? subLoaded['external-filename'] : '');
  await page.waitForTimeout(500);
  await shot('04-subtitles');

  // ---- Audio menu shows the real output path ----
  await key('ArrowRight');
  await check('focus on Audio button', (await focusedText()).includes('Audio'), await focusedText());
  await key('Enter');
  await page.waitForSelector('.modal');
  const audioText = await page.text('.modal');
  await check('audio menu lists the track and output path', /Output:/.test(audioText) || /No audio/.test(audioText), audioText.slice(0, 120));
  await shot('05-audio-menu');
  await key('Escape');
  await page.mouseBack();
  await page.waitForTimeout(300);
  await check('the mouse Back button hides the player controls, as Back does',
    !(await playerClass('show-controls')) && !(await playerClass('hidden')));
  await key('ArrowDown');

  // ---- Back exits; mpv stops; progress saved ----
  await key('Escape');
  await key('Escape');
  await page.waitForTimeout(500);
  await check('Back exits the player', await playerClass('hidden'));
  await check('mpv stopped (idle)', await waitFor(() => mpvGet('idle-active'), { timeout: 3000 }));
  await check('page opaque again', !(await page.evaluate(() => document.documentElement.classList.contains('native-video-playing'))));
  const lib = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.library') || '{}'));
  await check('watch progress saved', Object.values(lib).some((e) => e.time > 5));
  await check('Resume offered on detail', (await page.text('.screen:not(.hidden)')).includes('Resume'));

  // ---- Resume starts where we left off ----
  // The 30 s sample was left near its end, where a resume starts over and
  // the check would wait for it to play back to 10 s in real time. Save a
  // position that is actually sought to.
  await page.evaluate(() => {
    const lib = JSON.parse(localStorage.getItem('stv.library'));
    for (const entry of Object.values(lib)) entry.time = 12;
    localStorage.setItem('stv.library', JSON.stringify(lib));
    return window.stremioTV.router.refresh();
  });
  await page.waitForFunction(() => [...document.querySelectorAll('.screen:not(.hidden) .focusable')]
    .some((b) => b.textContent.includes('Resume')));
  await page.evaluate(() => [...document.querySelectorAll('.screen:not(.hidden) .focusable')]
    .find((b) => b.textContent.includes('Resume'))?.focus());
  await key('Enter');
  await page.waitForTimeout(500);
  if (await page.count('.modal .list-item')) await key('Enter'); // stream picker if shown
  const resumed = await waitFor(async () => (await mpvGet('time-pos')) > 10, { timeout: 15000 });
  await check('Resume seeks to saved position', !!resumed, `time-pos=${(await mpvGet('time-pos'))?.toFixed(1)}`);
  await key('Escape');
  await page.waitForTimeout(500);

  // ---- Cast & more on real libmpv: the preview at the start, the panel over playing video,
  // and the captions moved out of the way through mpv's own subtitle properties ----
  const subHome = { y: await mpvGet('sub-margin-y'), x: await mpvGet('sub-margin-x') };
  await page.evaluate(async ([meta, url]) => {
    (await import('./js/player.js')).openPlayer({ url, meta, streamTitle: 'Sample stream' });
  }, [mockAddon.CAST.metas.movie, `${mockAddon.BASE}/sample.webm`]);
  await check('cast: mpv plays the title', !!await waitFor(async () => (await mpvGet('time-pos')) > 0.2, { timeout: 20000 }));
  await check('cast: the preview shows by itself when the title starts',
    !!await waitFor(() => page.evaluate(() => !!document.querySelector('#player-root .cast-preview.on')), { timeout: 4000 }));
  await check('cast: it lists the billed actors without the controls',
    (await page.count('#player-root .cast-preview .cast-person')) === 4 && !(await playerClass('show-controls')));
  await check('cast: captions sit where mpv puts them while nothing is drawn below', (await mpvGet('sub-margin-y')) === subHome.y, String(await mpvGet('sub-margin-y')));
  await shot('07-cast-preview');
  await key('ArrowDown');
  await check('cast: the controls hide the preview', (await playerClass('show-controls')) && !(await playerClass('show-cast-preview')));
  await check('cast: captions are raised above the control bar',
    !!await waitFor(async () => (await mpvGet('sub-margin-y')) === 200, { timeout: 3000 }), String(await mpvGet('sub-margin-y')));
  await key('ArrowRight', 4);
  await check('cast: Right four times reaches Cast & more', (await focusedText()).includes('Cast & more'), await focusedText());
  await key('Enter');
  await check('cast: OK opens the panel on the first actor', (await playerClass('show-cast-panel'))
    && await page.evaluate(() => document.activeElement.classList.contains('cast-row')), await focusedText());
  await check('cast: captions move beside the panel', !!await waitFor(async () => (await mpvGet('sub-align-x')) === 'right'
    && (await mpvGet('sub-margin-x')) === 64 && (await mpvGet('sub-margin-y')) === subHome.y, { timeout: 3000 }),
    `${await mpvGet('sub-align-x')} ${await mpvGet('sub-margin-x')} ${await mpvGet('sub-margin-y')}`);
  const castT0 = await mpvGet('time-pos');
  await check('cast: playback carries on behind the panel', (await mpvGet('pause')) === false
    && !!await waitFor(async () => (await mpvGet('time-pos')) > castT0 + 0.5, { timeout: 4000 }));
  await page.waitForTimeout(600);
  await shot('08-cast-panel');
  await key('ArrowDown');
  await key('Enter');
  await check('cast: OK on an actor opens the profile in place',
    !!await waitFor(() => page.evaluate(() => !!document.querySelector('#player-root .cast-profile .credit-card')), { timeout: 4000 }));
  await page.keyboard.hold('Escape');
  await page.waitForTimeout(300);
  await check('cast: a held Back leaves only the profile', (await playerClass('show-cast-panel'))
    && (await page.count('#player-root .cast-profile')) === 0);
  await key('Escape');
  await check('cast: Back returns to the controls on Cast & more', !(await playerClass('show-cast-panel'))
    && (await focusedText()).includes('Cast & more'), await focusedText());
  await check('cast: captions go back to the centre', !!await waitFor(async () => (await mpvGet('sub-align-x')) === 'center', { timeout: 3000 }),
    String(await mpvGet('sub-align-x')));
  await key('Escape');
  await key('Escape');
  await page.waitForTimeout(500);
  await check('cast: Back twice leaves the player', await playerClass('hidden'));
  await check('cast: subtitles are back in their own place for the next title',
    !!await waitFor(async () => (await mpvGet('sub-margin-y')) === subHome.y && (await mpvGet('sub-margin-x')) === subHome.x
      && (await mpvGet('sub-align-x')) === 'center', { timeout: 3000 }), `${await mpvGet('sub-margin-y')} ${await mpvGet('sub-margin-x')}`);
  // Not a title of the catalog: its watch progress would add a row to Home.
  await page.evaluate((id) => {
    const lib = JSON.parse(localStorage.getItem('stv.library') || '{}');
    delete lib[`movie:${id}`];
    localStorage.setItem('stv.library', JSON.stringify(lib));
  }, mockAddon.CAST.metas.movie.id);

  // ---- Cast & more through a proxy: the real web engine asks the stand-in proxy for the
  // TMDB lookups and the photos, and draws a photo that came through it ----
  await fetch(`${mockAddon.BASE}/__requests/reset`);
  await page.evaluate(([base, password]) => window.stremioTV.Storage.setSettings({
    castTmdbKey: '0123456789abcdef0123456789abcdef', castProxy: 'mediaflow', castProxyUrl: base, castProxyPassword: password,
  }), [mockAddon.BASE, mockAddon.PROXY_PASSWORD]);
  await page.evaluate(async ([meta, url]) => {
    (await import('./js/player.js')).openPlayer({ url, meta, streamTitle: 'Sample stream' });
  }, [mockAddon.PROXY_FILM, `${mockAddon.BASE}/sample.webm`]);
  await check('proxy: mpv plays the title', !!await waitFor(async () => (await mpvGet('time-pos')) > 0.2, { timeout: 20000 }));
  const proxiedPhoto = await waitFor(() => page.evaluate((base) => {
    const imgs = [...document.querySelectorAll('#player-root .cast-preview .cp-photo img')];
    return imgs.length === 2 && imgs.every((i) => i.src.startsWith(`${base}/proxy/stream?`)) && imgs.some((i) => i.naturalWidth > 0);
  }, mockAddon.BASE), { timeout: 10000 });
  await check('proxy: the cast photos come through the proxy and are drawn', !!proxiedPhoto,
    await page.evaluate(() => [...document.querySelectorAll('#player-root .cast-preview .cp-photo img')].map((i) => i.src.slice(0, 60)).join(' | ')));
  const proxied = (await (await fetch(`${mockAddon.BASE}/__requests`)).json()).proxied;
  await check('proxy: the proxy was asked for the TMDB lookups and a photo',
    proxied.some((u) => u.startsWith('https://api.themoviedb.org/3/find/tt0000603?'))
    && proxied.includes('https://api.themoviedb.org/3/movie/603/credits?api_key=0123456789abcdef0123456789abcdef')
    && proxied.includes('https://image.tmdb.org/t/p/w185/ada.jpg'), proxied.join(' | '));
  await shot('13-cast-through-proxy');
  await key('Escape');
  await page.waitForTimeout(500);
  if (!(await playerClass('hidden'))) { await key('Escape'); await page.waitForTimeout(500); }
  await check('proxy: Back leaves the player', await playerClass('hidden'));
  await page.evaluate((id) => {
    window.stremioTV.Storage.setSettings({ castTmdbKey: '', castProxy: 'off', castProxyUrl: '', castProxyPassword: '' });
    const lib = JSON.parse(localStorage.getItem('stv.library') || '{}');
    delete lib[`movie:${id}`];
    localStorage.setItem('stv.library', JSON.stringify(lib));
  }, mockAddon.PROXY_FILM.id);

  // ---- Get from AIOStreams: the shell carries the sign-in header to an account API that
  // answers no cross-origin request (the stand-in sends no CORS headers, like the real one) ----
  const imported = await page.evaluate(async ([base, account]) => {
    const { importCastSettings } = await import('./js/aioimport.js');
    const out = {};
    try { out.wrong = (await importCastSettings({ base, uuid: account.uuid, password: 'not-the-password' })) && 'accepted'; } catch (e) { out.wrong = e.code; }
    try { out.got = await importCastSettings({ base, uuid: account.uuid, password: account.password }); } catch (e) { out.failed = e.code; }
    return out;
  }, [mockAddon.BASE, mockAddon.AIO_ACCOUNT]);
  await check('aiostreams: a wrong account password is refused', imported.wrong === 'password', String(imported.wrong));
  await check('aiostreams: the account settings arrive through the shell',
    imported.got?.patch.castTmdbKey === mockAddon.AIO_SETTINGS.tmdbApiKey && imported.got.proxy === 'aiostreams'
    && imported.got.patch.castProxyUrl === mockAddon.BASE && imported.got.patch.castProxyUser === 'mock-admin',
    imported.failed || JSON.stringify(imported.got?.proxy));

  // DevTools answers the trailer host with a stand-in for YouTube's player that reports
  // "playing"; previews stay off meanwhile so only the Trailer button plays.
  const previews = await page.evaluate(() => window.stremioTV.Storage.getSettings().trailerPreviews);
  await page.evaluate(() => window.stremioTV.Storage.setSettings({ trailerPreviews: 'off' }));
  const fakePlayer = `<body style="background:#246"><script>
    addEventListener('message', (e) => {
      if (JSON.parse(e.data).event !== 'listening') return;
      parent.postMessage(JSON.stringify(location.pathname.includes('/mockBroken')
        ? { event: 'onError', info: 150 } : { event: 'infoDelivery', info: { playerState: 1, currentTime: 0 } }), '*');
    });
  </script></body>`;
  const answerTrailer = (e) => page.send('Fetch.fulfillRequest', { requestId: e.requestId, responseCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
    body: Buffer.from(fakePlayer).toString('base64') }).catch(() => {});
  page.on('Fetch.requestPaused', answerTrailer);
  await page.send('Fetch.enable', { patterns: [{ urlPattern: `https://${EMBED_HOST}/embed/*`, requestStage: 'Request' }] });
  await page.evaluate(() => window.stremioTV.router.show('home'));
  await page.waitForSelector('.hero-trailer-btn:not([hidden])', { timeout: 10000 });
  await page.waitForTimeout(500);
  await page.evaluate(() => document.querySelector('.hero-trailer-btn').focus());
  await key('Enter');
  await check('the hero Trailer button plays the trailer full screen',
    !!(await waitFor(() => page.count('.trailer-stage.on'), { timeout: 10000 })));
  await page.keyboard.hold('Escape');
  await page.waitForTimeout(800);
  await check('a held Back closes the full-screen trailer', (await page.count('.trailer-stage')) === 0);
  await check('a held Back on the trailer stays on Home, with no exit prompt',
    (await onHome()) && (await page.count('.modal-backdrop')) === 0);
  await page.send('Fetch.disable');
  page.off('Fetch.requestPaused', answerTrailer);
  await page.evaluate((v) => window.stremioTV.Storage.setSettings({ trailerPreviews: v }), previews);

  // ---- HDR titles leave the window for a surface beneath it; the page stays on top ----
  await hdrChecks();
  await dolbyVisionChecks();

  // ---- Settings: native audio options ----
  await page.evaluate(() => document.querySelector('[data-screen="settings"]').focus());
  await key('Enter');
  await page.waitForSelector('.list-item');
  const settingsText = await page.text('.screen:not(.hidden)');
  await check('settings has audio output device', settingsText.includes('Audio output device'));
  await check('settings has surround passthrough', settingsText.includes('Surround passthrough'));
  await check('settings has HDR video, automatic', /HDR video\s*Automatic\./.test(settingsText));
  await shot('06-settings');

  // ---- Clipboard bridge ----
  await check('readClipboard works over the bridge', typeof (await page.evaluate(() => window.shell.readClipboard())) === 'string');

  // ---- Settings → Update Stremio TV: the request file the box's updater watches ----
  {
    const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
    const request = path.join(cache, 'stremio-tv-update.request');
    const status = path.join(cache, 'stremio-tv-update.status');
    await check('the shell reports its version', /^\d+\.\d+/.test(await page.evaluate(() => window.shell.version)));
    const unanswered = await page.evaluate(() => window.shell.update(false));
    await check('with no updater on the box an update request is withdrawn',
      unanswered.state === 'unavailable' && !fs.existsSync(request), JSON.stringify(unanswered));

    // The updater, played here: take the request, answer with a new version.
    await page.evaluate(() => {
      document.getElementById('toast-root').innerHTML = '';
      window.__focusBeforeUpdate = document.activeElement;
      document.querySelector('.screen:not(.hidden) [data-setting="update"]').focus();
    });
    await key('Enter');
    let asked = '';
    for (let i = 0; i < 50 && !asked; i++) {
      await page.waitForTimeout(100);
      if (fs.existsSync(request)) asked = fs.readFileSync(request, 'utf8');
    }
    await check('OK on Update Stremio TV leaves a request for the updater', asked === 'check\n', JSON.stringify(asked));
    fs.rmSync(request, { force: true });
    fs.writeFileSync(status, 'installed 99.0.0\n');
    await page.waitForFunction(() => !!document.querySelector('#toast-root .toast'), undefined, { timeout: 5000 }).catch(() => {});
    const said = await page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent).join(' | '));
    await check('the updater\'s answer reaches the screen', said.startsWith('Stremio TV 99.0.0 is installed.'), said);
    fs.rmSync(status, { force: true });
    // Back to where the remote was, for the checks that walk down from there.
    await page.evaluate(() => { window.__focusBeforeUpdate.focus(); delete window.__focusBeforeUpdate; });
  }

  // ---- Subtitle proxy fetch ----
  const fetched = await page.evaluate((u) => window.shell.proxyFetch(u), `${mockAddon.BASE}/sample.srt`);
  await check('proxyFetch returns subtitle text', fetched.ok && fetched.body.includes('-->'), `status ${fetched.status}`);

  // ---- Trailer embeds: YouTube plays them only when a referrer names the app ----
  // DevTools holds every request to the trailer host after the app's interceptor ran and
  // answers it itself, so nothing goes out to the network.
  const embedRequests = [];
  page.on('Fetch.requestPaused', (e) => {
    const headers = Object.fromEntries(Object.entries(e.request.headers).map(([k, v]) => [k.toLowerCase(), v]));
    embedRequests.push({ path: new URL(e.request.url).pathname, referer: headers.referer || null });
    page.send('Fetch.fulfillRequest', { requestId: e.requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
      body: Buffer.from('<!doctype html><title>probe</title>').toString('base64') }).catch(() => {});
  });
  await page.send('Fetch.enable', { patterns: [{ urlPattern: `https://${EMBED_HOST}/*`, requestStage: 'Request' }] });
  const frame = (p) => page.evaluate((src) => new Promise((resolve) => {
    const f = document.createElement('iframe');
    f.style.display = 'none';
    const done = (ok) => { f.remove(); resolve(ok); };
    f.onload = () => done(true);
    setTimeout(() => done(false), 8000);
    f.src = src;
    document.body.appendChild(f);
  }), `https://${EMBED_HOST}${p}`);
  await frame('/embed/probe');
  await frame('/watch/probe');
  await page.send('Fetch.disable');
  const seen = (p) => embedRequests.find((r) => r.path === p);
  await check('trailer embed requests name the app as referrer',
    seen('/embed/probe')?.referer === 'https://io.github.shreyasajj.stremiotv/', JSON.stringify(embedRequests));
  await check('other pages of the trailer host get no referrer', !!seen('/watch/probe') && !seen('/watch/probe').referer,
    JSON.stringify(embedRequests));

  // ---- Home Assistant over MQTT, against a real Mosquitto ----
  let broker = null;
  let mdns = null;
  if (ha.haveMosquitto()) {
    broker = await ha.startBroker();
    cleanup(() => broker.proc.kill());
    mdns = await ha.mdnsResponder('10.1.2.3');
    cleanup(() => mdns.close());
    await homeAssistantChecks();
  } else {
    console.log('SKIP  Home Assistant checks (no mosquitto)');
  }

  await nativeBridgeChecks();
  await require('../lib/mpris-checks.js').mprisChecks({ page, key, mpvGet, check, waitFor, appExited: () => appExited });

  // ---- Skip button and watched bars on real libmpv: a file with named chapters
  // (Intro 0-10 s, Part 1, Credits 22-30 s). The episode has no IMDb id, so nothing is
  // looked up online: the chapters are all the button has. ----
  await page.evaluate(() => localStorage.removeItem('stv.watched'));
  await page.evaluate(async (url) => {
    (await import('./js/player.js')).openPlayer({
      url, meta: { type: 'series', id: 'mock:series1', name: 'Mock Series' }, videoId: 'mock:series1:1:1', videoLabel: 'S01E01',
    });
  }, `${mockAddon.BASE}/sample-chapters.webm`);
  await check('skip: mpv plays the file with chapters', !!await waitFor(async () => (await mpvGet('time-pos')) > 0.2, { timeout: 20000 }));
  const chapterTitles = ((await mpvGet('chapter-list')) || []).map((c) => c.title);
  await check('skip: mpv reports the file\'s chapters', chapterTitles.join() === 'Intro,Part 1,Credits', chapterTitles.join());
  const skipButton = () => page.evaluate(() => {
    const b = document.querySelector('#player-root .skip-button');
    return b && !b.classList.contains('hidden') ? { text: b.textContent.trim(), holds: b.classList.contains('holds-ok') } : null;
  });
  const introButton = await waitFor(async () => { const b = await skipButton(); return b?.text === 'Skip intro' ? b : null; }, { timeout: 5000 });
  await check('skip: the intro chapter brings up the Skip button, holding OK', introButton?.holds === true, JSON.stringify(introButton));
  await shot('11-skip-intro');
  await key('Enter');
  const skipped = await waitFor(async () => (await mpvGet('time-pos')) >= 10, { timeout: 5000 });
  await check('skip: OK jumps past the intro and playback carries on',
    !!skipped && (await mpvGet('time-pos')) < 20 && (await mpvGet('pause')) === false, `time-pos=${await mpvGet('time-pos')}`);
  await check('skip: the button goes once the intro is behind', !!await waitFor(async () => (await skipButton()) === null, { timeout: 3000 }));
  await page.evaluate(() => window.shell.mpv.command('seek', 23, 'absolute'));
  const creditsButton = await waitFor(async () => { const b = await skipButton(); return b?.text === 'Skip credits' ? b : null; }, { timeout: 5000 });
  await check('skip: the credits chapter offers to skip them', !!creditsButton, JSON.stringify(await skipButton()));
  await page.evaluate(async () => (await import('./js/player.js')).closePlayer());
  await page.waitForTimeout(500);
  const watchedEpisode = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.watched') || '{}')['series:mock:series1']?.['mock:series1:1:1']);
  await check('watched: an episode left during its credits is recorded as watched',
    watchedEpisode?.done === true && watchedEpisode.time >= 22, JSON.stringify(watchedEpisode));
  await page.evaluate(() => window.stremioTV.router.show('detail', { type: 'series', id: 'mock:series1' }));
  await page.waitForSelector('.screen:not(.hidden) .episode-item');
  const episodeBars = await page.evaluate(() => [...document.querySelectorAll('.screen:not(.hidden) .episode-item')].slice(0, 2)
    .map((item) => item.querySelector('.progress-strip > div')?.style.width || null));
  await check('watched: the season list shows a full bar on it and none on the next', episodeBars[0] === '100%' && episodeBars[1] === null, JSON.stringify(episodeBars));
  await shot('12-watched-bars');

  console.log('  ' + shmUsage());
  await check('app still running', !appExited);
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));

  // ---- The page never leaves the UI: whatever it shows gets the web channel (mpv, the
  // bridge, Home Assistant) ----
  const uiUrl = await page.evaluate(() => location.href);
  await page.evaluate((u) => { location.href = u; }, `${mockAddon.BASE}/manifest.json`);
  await page.waitForTimeout(1500);
  const after = await page.evaluate(() => ({ url: location.href, router: !!window.stremioTV?.router }))
    .catch((e) => ({ url: `evaluate failed: ${e.message}`, router: false }));
  await check('a main-frame navigation away from the UI is refused', after.url === uiUrl && after.router,
    `${after.url} (UI: ${uiUrl})`);

  // ---- The user's way out: Back on Home, then Exit ----
  // A clean exit runs every destructor (the video renderer's included) and tells Home
  // Assistant the app went offline before the connection closes.
  await page.evaluate(() => window.stremioTV.router.show('home'));
  await page.waitForTimeout(500);
  await key('Escape');
  await page.waitForSelector('.modal .list-item');
  await check('Back on Home asks before exiting', (await page.text('.modal')).includes('Exit Stremio TV?'));
  await keepCoverage();
  stopping = true;
  const exitCode = new Promise((resolve) => app.on('exit', (code, signal) => resolve(code ?? signal)));
  await page.evaluate(() => [...document.querySelectorAll('.modal .list-item')].find((e) => /Exit/.test(e.textContent)).click())
    .catch(() => {});
  page.close();
  const code = await Promise.race([exitCode, new Promise((resolve) => setTimeout(() => resolve('still running'), 15000))]);
  await check('Exit quits the app with status 0', code === 0, String(code));
  if (broker) {
    await check('HA: a clean exit marks the app offline',
      (await ha.retained('stremio_tv/living_room/availability')) === 'offline',
      String(await ha.retained('stremio_tv/living_room/availability')));
    await killedLaunchChecks();
  }
  return;

  async function hdrChecks() {
    const open = (file) => page.evaluate(async (url) => {
      (await import('./js/player.js')).openPlayer({ url, meta: { type: 'movie', id: 'mock:hdr', name: 'HDR title' }, streamTitle: 'HDR sample' });
    }, `${mockAddon.BASE}/${file}`);
    const video = () => page.evaluate(() => window.shell.videoDiagnostics());
    const describe = async () => JSON.stringify(await video());
    const onPath = (path) => waitFor(async () => (await video()).path === path, { timeout: 25000 });
    // The window alone, without what lies beneath it: how much of it lets the video through.
    const seeThrough = (file) => {
      const png = PNG.sync.read(fs.readFileSync(file));
      let clear = 0;
      for (let i = 3; i < png.data.length; i += 4) if (png.data[i] < 8) clear++;
      return clear / (png.data.length / 4);
    };
    const advances = async (label) => {
      const t = await mpvGet('time-pos');
      await check(label, !!await waitFor(async () => (await mpvGet('time-pos')) > t + 0.5 && !(await mpvGet('pause')), { timeout: 8000 }),
        `${t} -> ${await mpvGet('time-pos')}`);
    };
    await open('sample-hdr10.mkv');
    await check('HDR: the title gets its surface', !!await onPath('hdr-surface'), await describe());
    const state = await video();
    await check('HDR: recognised as HDR10, nothing to report', state.range === 'HDR10' && state.fallback === '', JSON.stringify(state));
    await check('HDR: mpv writes BT.2020 PQ', (await mpvGet('target-trc')) === 'pq' && (await mpvGet('target-prim')) === 'bt.2020');
    await check('HDR: it starts at the beginning', (await mpvGet('time-pos')) < 6, String(await mpvGet('time-pos')));
    await advances('HDR: playback runs on the surface');
    await page.waitForTimeout(500);
    const clearShot = await shot('13-hdr-window');
    await check('HDR: the window lets the video through', !!clearShot && seeThrough(clearShot) > 0.95, clearShot && String(seeThrough(clearShot)));
    await key('Enter');
    await check('HDR: OK pauses', !!await waitFor(() => mpvGet('pause'), { timeout: 3000 }));
    await key('ArrowDown');
    await page.waitForTimeout(600);
    const overlayShot = await shot('14-hdr-overlay');
    await check('HDR: the controls are drawn over it', !!overlayShot && (await playerClass('show-controls'))
      && seeThrough(overlayShot) < seeThrough(clearShot) - 0.05, overlayShot && String(seeThrough(overlayShot)));
    await key('Escape');
    await key('Enter');
    await check('HDR: OK resumes', !!await waitFor(async () => (await mpvGet('pause')) === false, { timeout: 3000 }));
    await key('i');
    await check('HDR: stats name the output', !!await waitFor(async () => /HDR10 as HDR \(\d+-bit PQ bt\.2020/.test(await page.text('.stats-panel')), { timeout: 4000 }));
    await key('i');

    // Dolby Vision profile 5: on the surface where libmpv applies its metadata (client API 2.7,
    // the Flatpak's), in the window with an older one (the dev container's).
    await open('sample-dv5.mkv');
    await check('HDR: Dolby Vision profile 5 is recognised', !!await waitFor(async () => (await video()).range === 'DV P5'
      && ((await video()).path === 'hdr-surface' || (await video()).fallback), { timeout: 25000 }), await describe());
    const dolby = await video();
    await check('HDR: and shown where its colours can be right', dolby.path === 'hdr-surface'
      ? dolby.surface.renderer === 'gpu-next' && dolby.fallback === ''
      : dolby.fallback === 'Dolby Vision profile 5 is not supported in HDR', JSON.stringify(dolby));
    await advances('HDR: where it plays too');

    // The next title is SDR: back in the window, as ever.
    await open('sample.webm');
    await check('HDR: an SDR title is drawn in the window again', !!await waitFor(async () => (await video()).range === 'SDR'
      && (await video()).path === 'embedded' && (await mpvGet('time-pos')) > 1, { timeout: 25000 }), await describe());
    await page.waitForTimeout(500);
    const sdrShot = await shot('15-sdr-after-hdr');
    const sdrBars = sdrShot ? barShares(sdrShot) : { red: 0, blue: 0 };
    await check('HDR: with its picture', sdrBars.red > 0.1 && sdrBars.blue > 0.1, JSON.stringify(sdrBars));
    await check('HDR: and mpv writes SDR again', (await mpvGet('target-trc')) === 'auto', String(await mpvGet('target-trc')));

    // Turned off in Settings: HDR titles stay in the window too.
    await page.evaluate(() => window.stremioTV.Storage.setSettings({ hdrMode: 'off' }));
    await open('sample-hdr10.mkv');
    await check('HDR: off keeps the title in the window', !!await waitFor(async () => (await video()).range === 'HDR10'
      && (await video()).fallback === 'HDR is off in Settings', { timeout: 25000 }), await describe());
    await advances('HDR: where it plays');
    await page.evaluate(() => window.stremioTV.Storage.setSettings({ hdrMode: 'auto' }));

    // Leaving the player from the surface.
    await open('sample-hdr10.mkv');
    await check('HDR: on again', !!await onPath('hdr-surface'), await describe());
    await key('Escape');
    // The first Back only hides the controls when they are still up.
    if (!await waitFor(() => playerClass('hidden'), { timeout: 1500 })) await key('Escape');
    await check('HDR: Back leaves the player and the surface', !!await waitFor(async () => (await playerClass('hidden'))
      && (await mpvGet('idle-active')) && (await video()).path === 'embedded', { timeout: 8000 }), await describe());
    await page.evaluate(() => {
      const lib = JSON.parse(localStorage.getItem('stv.library') || '{}');
      delete lib['movie:mock:hdr'];
      localStorage.setItem('stv.library', JSON.stringify(lib));
    });
  }

  // Dolby Vision through the external player: the real binary against a display service and a
  // player that speak the real protocols (native/tests/fakedisplay.h) in a process of their own.
  // No display changes hands here: the window stays in front, so its focus is taken by hand.
  async function dolbyVisionChecks() {
    const row = '.screen:not(.hidden) [data-setting="dolby-vision"]';
    const settings = async () => {
      await page.evaluate(() => window.stremioTV.router.show('settings'));
      await page.waitForSelector('.screen:not(.hidden) [data-setting="hdr"]');
      await page.waitForTimeout(300);
    };
    await settings();
    await check('Dolby Vision: no setting on a machine without the player', (await page.count(row)) === 0);
    await shot('16-settings-without-dolby-vision');

    const fake = spawn(path.join(path.dirname(BIN), 'tests', 'fake-display'), [], { stdio: ['pipe', 'pipe', 'inherit'] });
    cleanup(() => fake.kill());
    const heard = [];
    let rest = '';
    fake.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      heard.push(...lines.map((l) => JSON.parse(l)));
    });
    const tell = (line) => fake.stdin.write(line + '\n');
    const calls = () => heard.filter((h) => h.call).map((h) => h.call.split(' ')[0]);
    const requests = (cmd) => heard.filter((h) => h.request?.cmd === cmd).map((h) => h.request);
    await check('Dolby Vision: the display service is there', !!await waitFor(() => heard.some((h) => h.ready))
      && !!await waitFor(() => page.evaluate(() => window.shell.dolbyVisionOffered())));
    await settings();
    await check('Dolby Vision: and its setting', (await page.text(row)).startsWith('Dolby VisionAutomatic.'), await page.text(row));
    // The delay is set with the remote.
    const delayRow = '.screen:not(.hidden) [data-setting="dolby-vision-delay"]';
    await page.evaluate((q) => document.querySelector(q).focus(), delayRow);
    await key('ArrowRight', 3);
    await key('ArrowLeft');
    await check('Dolby Vision: and the sound delay, which Left and Right change', /^Dolby Vision sound delay20 ms\./.test(await page.text(delayRow)), await page.text(delayRow));
    await shot('17-settings-dolby-vision');

    const secret = 'token-s3cret';
    const open = () => page.evaluate(async (url) => {
      (await import('./js/player.js')).openPlayer({ url, meta: { type: 'movie', id: 'mock:dv', name: 'Dolby title' }, streamTitle: 'Dolby Vision sample', resumeTime: 6 });
    }, `${mockAddon.BASE}/sample-dv5-long.mkv?key=${secret}`);
    const taken = (n) => waitFor(async () => requests('load').length === n && (await mpvGet('exclusive-display')) && !(await mpvGet('seeking'))
      && (await mpvGet('time-pos')) > 6, { timeout: 25000 });
    const desktop = () => waitFor(async () => !(await mpvGet('exclusive-display')), { timeout: 8000 });
    const paused = (want) => waitFor(async () => (await mpvGet('pause')) === want, { timeout: 5000 });
    const toast = (text) => waitFor(async () => (await page.evaluate(() => document.getElementById('toast-root').textContent)).includes(text), { timeout: 8000 });
    const dbus = (dest, object, member, ...args) => new Promise((resolve) => {
      execFile('dbus-send', ['--session', '--print-reply', '--reply-timeout=25000', `--dest=${dest}`, object, member, ...args],
        (error, output) => resolve(String(output)));
    });
    const media = async () => {
      const out = await dbus('io.github.shreyasajj.StremioTV.Control', '/io/github/shreyasajj/StremioTV/Control',
        'io.github.shreyasajj.StremioTV.Control.Execute', 'string:' + JSON.stringify({ id: randomUUID(), command: 'get_state' }));
      return JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)).result.media;
    };
    const MPRIS = ['org.mpris.MediaPlayer2.io.github.shreyasajj.StremioTV', '/org/mpris/MediaPlayer2'];
    const mpris = (name) => dbus(...MPRIS, 'org.freedesktop.DBus.Properties.Get', 'string:org.mpris.MediaPlayer2.Player', `string:${name}`);

    // The hand-over.
    await open();
    await check('Dolby Vision: the external player gets the film', !!await taken(1), JSON.stringify(heard.slice(-5)));
    const film = requests('load')[0] || {};
    await check('Dolby Vision: with its address, its title and where it was left', film.url?.endsWith(secret) && film.title === 'Dolby title'
      && film.start === 6, JSON.stringify({ ...film, url: '' }));
    await check('Dolby Vision: and with the sound delay', film.audio_delay_ms === 20, String(film.audio_delay_ms));
    await page.evaluate(() => {
      window.stremioTV.Storage.setSettings({ dolbyVisionDelay: 120 });
      window.shell.setDolbyVisionDelay(120);
    });
    await check('Dolby Vision: a new sound delay counts during the film', !!await waitFor(() => requests('set').at(-1)?.audio_delay_ms === 120)
      && (await mpvGet('exclusive-display')) === true, JSON.stringify(requests('set')));
    await check('Dolby Vision: libmpv has let go of it', !!await waitFor(() => mpvGet('idle-active')));

    // Everybody else goes on seeing the one player.
    const state = await waitFor(async () => { const m = await media(); return m.exclusive_display && m.state === 'playing' && m.audio_open ? m : null; });
    await check('Dolby Vision: the control hook reports the film and the display', state?.title === 'Dolby title' && state.content_id === 'mock:dv',
      JSON.stringify(await media()));
    await check('Dolby Vision: MPRIS goes on', /"Playing"/.test(await mpris('PlaybackStatus')) && /"Dolby title"/.test(await mpris('Metadata'))
      && Number(/int64 (\d+)/.exec(await mpris('Position'))?.[1]) > 6e6, await mpris('Position'));
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(500);
    await check('Dolby Vision: losing the focus does not pause it', (await mpvGet('pause')) === false && requests('pause').length === 0);
    await dbus(...MPRIS, 'org.mpris.MediaPlayer2.Player.Pause');
    await check('Dolby Vision: MPRIS pauses it', !!await waitFor(() => requests('pause').length === 1) && !!await paused(true)
      && !!await waitFor(async () => /"Paused"/.test(await mpris('PlaybackStatus'))));
    await dbus(...MPRIS, 'org.mpris.MediaPlayer2.Player.Play');
    await check('Dolby Vision: and resumes it', !!await waitFor(() => requests('play').length === 1) && !!await paused(false));
    await dbus(...MPRIS, 'org.mpris.MediaPlayer2.Player.Seek', 'int64:120000000');
    await check('Dolby Vision: and seeks', !!await waitFor(() => requests('seek').some((r) => r.to > 125)) && !!await waitFor(async () => (await mpvGet('time-pos')) > 125));

    // The remote, which the external player reads.
    tell('pause');
    await check('Dolby Vision: a pause with the remote is seen', !!await waitFor(async () => (await media()).state === 'paused'));
    tell('play');
    await check('Dolby Vision: and a play', !!await waitFor(async () => (await media()).state === 'playing'));
    const seeks = requests('seek').length;
    tell('key KEY_FASTFORWARD');
    await check('Dolby Vision: a key it has no use for comes to the page', !!await waitFor(() => requests('seek').length === seeks + 1));

    // Another application needs the desktop for a while.
    const before = await mpvGet('time-pos');
    tell('yield');
    await check('Dolby Vision: the film waits while another application has the desktop', !!await desktop() && !!await paused(true)
      && (await playerClass('show-controls')) && (await media()).state === 'paused' && !('exclusive_display' in await media()));
    tell('endyield');
    await check('Dolby Vision: and goes on by itself afterwards', !!await taken(2) && !!await paused(false)
      && requests('load')[1].start >= before - 1, `${before} -> ${requests('load')[1]?.start}`);
    tell('home');
    await check('Dolby Vision: Home pauses it and shows Home', !!await desktop() && !!await waitFor(() => calls().includes('GoHome')) && !!await paused(true));
    await page.evaluate(() => { document.querySelector('.player-btn[data-nav-default]').focus(); });
    await key('Enter');
    await check('Dolby Vision: Play takes it up again', !!await taken(3));

    // It gives up: the application plays on from there.
    await page.evaluate(() => window.shell.mpv.command('seek', 6.5, 'absolute'));
    await waitFor(async () => (await mpvGet('time-pos')) < 9);
    tell('error display-lost');
    await check('Dolby Vision: when it fails the film goes on in the window', !!await desktop()
      && !!await waitFor(async () => (await mpvGet('idle-active')) === false && (await mpvGet('time-pos')) >= 6), String(await mpvGet('time-pos')));
    await check('Dolby Vision: and one line says so', !!await toast('Dolby Vision is not available right now. Playing without it.'));

    // Left with the remote.
    await open();
    await check('Dolby Vision: the next film is handed over again', !!await taken(4));
    tell('back');
    await check('Dolby Vision: Back in the film closes the player', !!await waitFor(() => playerClass('hidden')) && !!await desktop());
    await open();
    await check('Dolby Vision: once more', !!await taken(5));
    tell('key KEY_STOP');
    await check('Dolby Vision: so does Stop', !!await waitFor(() => playerClass('hidden')) && !!await desktop());

    // One episode after the other. The next one stays in the external player only when its own
    // stream is Dolby Vision.
    await page.evaluate(() => {
      window.__nextAnswers = [];
      window.shell.mpv.onProperty((name, value) => { if (name === 'external-next') window.__nextAnswers.push(value); });
    });
    const episode = (n) => page.evaluate(async (number) => {
      const videos = [1, 2, 3].map((e) => ({ id: `mock:dvseries:1:${e}`, season: 1, episode: e, title: `Episode ${e}`, released: '2020-01-01T00:00:00.000Z' }));
      const meta = { type: 'series', id: 'mock:dvseries', name: 'Dolby Series', videos };
      await (await import('./js/streams.js')).playFlow(meta, videos[number - 1], { preferBinge: 'mock-dv' });
    }, n);
    const outside = (n) => waitFor(async () => requests('load').length === n && (await mpvGet('exclusive-display')) && !(await mpvGet('seeking'))
      && (await mpvGet('time-pos')) > 0 && (await mpvGet('duration')) === 5400, { timeout: 25000 });
    // Near the end of an episode: whether number next was looked into, with that answer.
    const nearTheEnd = async (next, dolbyVision) => {
      await page.evaluate(() => window.shell.mpv.command('seek', 5350, 'absolute'));
      return !!await waitFor(() => page.evaluate(([n, want]) => window.__nextAnswers.at(-1)?.url.endsWith(`episode=${n}`)
        && window.__nextAnswers.at(-1).dolbyVision === want, [next, dolbyVision]), { timeout: 25000 });
    };
    const inTheWindow = () => waitFor(async () => !(await mpvGet('exclusive-display')) && (await mpvGet('idle-active')) === false
      && (await mpvGet('time-pos')) > 0, { timeout: 25000 });
    const label = () => page.evaluate(() => document.querySelector('#player-root .pl-sub')?.textContent || '');
    await episode(1);
    await check('Dolby Vision: an episode is handed over', !!await outside(6));
    await check('Dolby Vision: before its end the next one is looked into', await nearTheEnd(2, true));
    const handOvers = calls().length;
    tell('eof');
    await check('Dolby Vision: the next episode follows', !!await outside(7) && requests('load')[6].url.endsWith('episode=2')
      && requests('load')[6].title.includes('S01E02') && (await label()).startsWith('S01E02'), JSON.stringify(requests('load').at(-1)));
    await check('Dolby Vision: and the display stays', calls().length === handOvers, calls().slice(handOvers).join());
    const seenEpisode = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.watched') || '{}')['series:mock:dvseries']?.['mock:dvseries:1:1']);
    await check('Dolby Vision: the finished episode is saved as watched', seenEpisode?.done === true, JSON.stringify(seenEpisode));
    await check('Dolby Vision: MPRIS shows the new one', !!await waitFor(async () => /S01E02/.test(await mpris('Metadata')) && /"Playing"/.test(await mpris('PlaybackStatus'))));
    await check('Dolby Vision: an episode without it is recognised', await nearTheEnd(3, false));
    tell('eof');
    await check('Dolby Vision: it plays in the window instead', !!await inTheWindow() && requests('load').length === 7
      && calls().slice(handOvers).join() === 'Release' && (await label()).startsWith('S01E03'), calls().slice(handOvers).join());
    await episode(1);
    await check('Dolby Vision: an episode once more', !!await outside(8) && await nearTheEnd(2, true));
    tell('profile 0');
    await page.evaluate(() => { document.getElementById('toast-root').innerHTML = ''; });
    tell('eof');
    await check('Dolby Vision: not Dolby Vision after all, the episode starts in the window', !!await inTheWindow() && requests('load').length === 9
      && (await label()).startsWith('S01E02') && !!await toast('Dolby Vision is not available right now. Playing without it.'));
    await check('Dolby Vision: every film was loaded as one that has to be Dolby Vision', requests('load').every((r) => r.require_dolby_vision === true));
    await check('Dolby Vision: and each with the sound delay', requests('load').slice(1).every((r) => r.audio_delay_ms === 120),
      requests('load').map((r) => r.audio_delay_ms).join());
    tell('profile 5');
    await page.evaluate(async () => (await import('./js/player.js')).closePlayer());

    // The page's own controls as layers over such a film: what it reports in the real web view, with the
    // remote's keys coming from the external player. The shell's side of it is played by the test.
    await open();
    await check('Dolby Vision: a film for the page\'s own controls', !!await taken(10));
    await page.evaluate(async () => {
      const on = { state: new Set(), taken: new Set() };
      const shell = window.__picture = {
        reports: [], value: {},
        state: () => shell.value, onState: (cb) => on.state.add(cb), onTaken: (cb) => on.taken.add(cb), onResync: () => {}, onPing: () => {},
        report: (r) => { shell.reports.push(r); setTimeout(() => on.taken.forEach((cb) => cb(r.mark)), 50); },
        set: (value) => { shell.value = value; on.state.forEach((cb) => cb()); },
      };
      (await import('./js/picture.js')).initPicture(shell);
      shell.set({ on: true, scale: devicePixelRatio, width: Math.round(innerWidth * devicePixelRatio), height: Math.round(innerHeight * devicePixelRatio) });
    });
    const layersShown = () => page.evaluate(() => (window.__picture.reports.at(-1)?.layers || []).filter((l) => l.opacity > 0).map((l) => l.kind).join());
    const shows = (want) => waitFor(async () => (await layersShown()) === want, { timeout: 5000 });
    await check('Dolby Vision: the bars are layers, ready and hidden', !!await waitFor(() => page.evaluate(() => ['top', 'bottom'].every((kind) => window.__picture.reports.at(-1)?.layers
      .some((l) => l.kind === kind && l.opacity === 0)))), await layersShown());
    tell('key KEY_UP');
    await check('Dolby Vision: a key from the external player shows them', !!await shows('top,bottom'), await layersShown());
    await page.evaluate(() => [...document.querySelectorAll('.player-btn')].find((b) => b.textContent.includes('Audio')).focus());
    tell('key KEY_OK');
    await check('Dolby Vision: a menu is a layer over its dimming', !!await shows('top,bottom,scrim,menu'), await layersShown());
    await page.waitForTimeout(1000);
    const window_ = await shot('18-dolby-vision-layers');
    const png = window_ && PNG.sync.read(fs.readFileSync(window_));
    const said = await page.evaluate(() => window.__picture.reports.at(-1));
    await check('Dolby Vision: the picture carries the number of its report', png && readMark(png, said.markAt) === said.mark,
      `${png && readMark(png, said.markAt)} ${said.mark} at ${JSON.stringify(said.markAt)} of ${png?.width}x${png?.height}`);
    const [mx, my, mw, mh] = said.layers.find((l) => l.kind === 'menu').rect;
    const colour = (x, y) => png && [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3)];
    // The window is opaque: black where the page draws nothing, and 2,3,6 where the dimming would be.
    const inMenu = colour(mx + (mw >> 1), my + (mh >> 1)), beside = colour(20, png?.height >> 1);
    await check('Dolby Vision: the menu is in its box, and the dimming is not drawn', png && inMenu.some((c) => c > 15) && String(beside) === '0,0,0', `${inMenu} ${beside}`);
    tell('key KEY_BACK');
    await check('Dolby Vision: Back closes the menu', !!await shows('top,bottom'), await layersShown());
    tell('key KEY_BACK');
    await check('Dolby Vision: and then hides the bars', !!await shows(''), await layersShown());
    await page.evaluate(() => window.__picture.set({ on: false }));
    await check('Dolby Vision: without them the page is as before', await page.evaluate(() => !document.documentElement.classList.contains('picture') && !document.getElementById('picture-mark')));
    await page.evaluate(async () => (await import('./js/player.js')).closePlayer());

    // Off, and other titles: nobody is asked.
    const acquired = calls().filter((c) => c === 'Acquire').length;
    await page.evaluate(() => window.stremioTV.Storage.setSettings({ dolbyVision: 'off' }));
    await open();
    await check('Dolby Vision: off, it plays in the application', !!await waitFor(async () => (await mpvGet('idle-active')) === false
      && (await mpvGet('time-pos')) >= 6, { timeout: 25000 }) && calls().filter((c) => c === 'Acquire').length === acquired);
    await page.evaluate(async () => {
      (await import('./js/player.js')).closePlayer();
      window.stremioTV.Storage.setSettings({ dolbyVision: 'auto' });
    });
    await check('Dolby Vision: libmpv\'s sound is never delayed', (await mpvGet('audio-delay')) === 0, String(await mpvGet('audio-delay')));
    const updates = appLog.filter((l) => l.includes('Updates can only be scheduled'));
    await check('Dolby Vision: nothing is redrawn from another thread', updates.length === 0, updates[0]);
    await check('Dolby Vision: the address is in no log', !appLog.some((l) => l.includes(secret)), appLog.find((l) => l.includes(secret))?.replaceAll(secret, '***'));
    await page.evaluate(() => {
      const lib = JSON.parse(localStorage.getItem('stv.library') || '{}');
      delete lib['movie:mock:dv'];
      delete lib['series:mock:dvseries'];
      localStorage.setItem('stv.library', JSON.stringify(lib));
    });
    fake.stdin.end();
    await check('Dolby Vision: without the service the setting is gone too', !!await waitFor(() => page.evaluate(() => !window.shell.dolbyVisionOffered())));
  }

  // A second launch, on X11 this time, with the settings the first one stored: it plays
  // through libmpv, reconnects to Home Assistant, and is then killed. Without a clean
  // disconnect the broker publishes the app's last will.
  async function killedLaunchChecks() {
    const display = ':99';
    const xvfb = spawn('Xvfb', [display, '-screen', '0', '1280x720x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    cleanup(() => xvfb.kill());
    const xReady = await waitFor(() => fs.existsSync('/tmp/.X11-unix/X99'), { timeout: 10000 });
    await check('X11: Xvfb started', !!xReady);
    const env = { ...process.env, STREMIO_TV_TEST: '1', QT_QPA_PLATFORM: 'xcb', DISPLAY: display,
      QTWEBENGINE_REMOTE_DEBUGGING: `127.0.0.1:${CDP_PORT + 1}`,
      QTWEBENGINE_CHROMIUM_FLAGS: `${process.env.QTWEBENGINE_CHROMIUM_FLAGS || ''} --disable-dev-shm-usage`.trim() };
    delete env.WAYLAND_DISPLAY;
    const second = spawn(BIN, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const log = [];
    const onLine = (d) => { for (const line of String(d).split('\n')) if (line.trim()) log.push(line); };
    second.stdout.on('data', onLine);
    second.stderr.on('data', onLine);
    let ended = null;
    second.on('exit', (code, signal) => { ended = signal || code; });
    cleanup(() => { if (ended === null) second.kill('SIGKILL'); });
    const x11 = await waitFor(() => CdpPage.connect(CDP_PORT + 1, 'index.html').catch(() => null), { timeout: 30000, interval: 500 });
    await check('X11: the app starts', !!x11 && ended === null, log.slice(-20).join(' | '));
    if (!x11) return;
    cleanup(() => x11.close());
    await x11.waitForFunction(() => window.shell?.mpv && window.stremioTV?.router, undefined, { timeout: 15000 });
    await x11.evaluate((u) => window.shell.mpv.command('loadfile', u, 'replace'), `${mockAddon.BASE}/sample.webm`);
    const played = await waitFor(async () => (await x11.evaluate(() => window.shell.mpv.get('time-pos'))) > 1, { timeout: 20000 });
    await check('X11: plays through libmpv', !!played, log.filter((l) => /GL:|mpv/.test(l)).slice(-5).join(' | '));
    const online = await waitFor(async () => (await ha.retained('stremio_tv/living_room/availability')) === 'online',
      { timeout: 15000, interval: 300 });
    await check('HA: reconnects from the stored settings', !!online);
    await x11.evaluate(() => window.shell.mpv.command('stop'));
    x11.close();
    second.kill('SIGTERM');
    const died = await waitFor(() => ended !== null, { timeout: 8000 });
    await check('X11: the app dies of SIGTERM', !!died && ended === 'SIGTERM', String(ended));
    const offline = await waitFor(async () => (await ha.retained('stremio_tv/living_room/availability')) === 'offline',
      { timeout: 8000, interval: 300 });
    await check('HA: last will marks the app offline when killed', !!offline,
      String(await ha.retained('stremio_tv/living_room/availability')));
  }

  async function nativeBridgeChecks() {
    const execute = (req) => new Promise((resolve, reject) => {
      execFile('dbus-send', ['--session', '--print-reply', '--reply-timeout=25000',
        '--dest=io.github.shreyasajj.StremioTV.Control', '/io/github/shreyasajj/StremioTV/Control',
        'io.github.shreyasajj.StremioTV.Control.Execute', 'string:' + (typeof req === 'string' ? req : JSON.stringify(req))],
        (error, output) => {
          if (error) return reject(error);
          try { resolve(JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1))); }
          catch { reject(new Error('Invalid D-Bus response: ' + output)); }
        });
    });
    const call = (command, fields = {}) => execute({id: randomUUID(), command, ...fields});
    await check('bridge: renderer ready', (await call('get_state')).result?.ready === true);
    const unsafe = await call('open', {content_type:'movie', content_id:'https://example.org'});
    await check('bridge: arbitrary URLs rejected', !unsafe.ok && unsafe.error.code === 'invalid_request');
    const refusals = [
      [await execute('{"id": "x", "command": '), 'invalid_request'],
      [await call('reboot'), 'unsupported'],
      [await call('open', {content_type:'channel', content_id:'mock:movie1'}), 'unsupported'],
      [await call('seek', {position:-5}), 'invalid_request'],
    ];
    await check('bridge: malformed, unsupported and out-of-range requests refused',
      refusals.every(([r, code]) => r.ok === false && r.error?.code === code), JSON.stringify(refusals.map(([r]) => r.error?.code)));
    const movie = {id:randomUUID(), command:'open',content_type:'movie',content_id:'mock:movie2'};
    await check('bridge: movie navigation acknowledged', (await execute(movie)).result?.delivery === 'detail');
    const count = await page.count('.detail-screen');
    await check('bridge: duplicate request is idempotent', (await execute(movie)).ok && await page.count('.detail-screen') === count);
    await check('bridge: exact movie title', (await page.text('.detail-screen:not(.hidden)')).includes('Mock Movie 2') && await page.count('#screens .screen:not(.hidden)') === 1);
    const episode = await call('open', {content_type:'episode',content_id:{series_id:'mock:series1',video_id:'mock:series1:2:2'}});
    await check('bridge: series/episode selected', episode.ok && await page.evaluate(() => document.activeElement.dataset.videoId) === 'mock:series1:2:2');
    const missing = await call('open', {content_type:'episode',content_id:{series_id:'mock:series1',video_id:'mock:series1:9:9'}});
    await check('bridge: missing episode fails without navigation', !missing.ok && missing.error.code === 'content_not_found'
      && await page.evaluate(() => document.activeElement.dataset.videoId) === 'mock:series1:2:2');
    await page.evaluate(() => localStorage.removeItem('stv.library'));
    const noResume = await call('open', {content_type:'movie',content_id:'mock:movie1',resume:true});
    await check('bridge: missing stored resume is explicit', !noResume.ok && noResume.error.code === 'resume_unavailable');
    await page.evaluate(() => window.stremioTV.Storage.saveProgress({type:'movie',id:'mock:movie1',name:'Mock Movie 1',time:12,duration:30}));
    const resume = await call('open', {content_type:'movie',content_id:'mock:movie1',resume:true});
    await check('bridge: resume opens existing stream selection', resume.ok && resume.result.delivery === 'stream_selection');
    await key('Enter');
    await check('bridge: stored playback reaches libmpv', !!await waitFor(async () => (await mpvGet('time-pos')) > 10, {timeout:15000}));
    // The state is published on player events: wait for the one that
    // follows the resume seek, not the first "playing" (position 0).
    const media = await waitFor(async () => {
      const state = (await call('get_state')).result?.media;
      return state?.state === 'playing' && state?.duration > 0 && state.position >= 10 ? state : null;
    });
    await check('bridge: native title, duration, position and content ID', media?.title === 'Mock Movie 1' && media.content_id === 'mock:movie1'
      && media.position >= 10 && !!media.updated_at);
    await check('bridge: pause acknowledged', (await call('pause')).ok);
    await check('bridge: pause reaches libmpv', !!await waitFor(() => mpvGet('pause'), {timeout:4000}));
    await check('bridge: seek acknowledged', (await call('seek', {position:8})).ok);
    await check('bridge: absolute seek reaches libmpv', !!await waitFor(async () => Math.abs((await mpvGet('time-pos')) - 8) < 1, {timeout:4000}));
    await check('bridge: play acknowledged', (await call('play')).ok);
    await check('bridge: play reaches libmpv', !!await waitFor(async () => (await mpvGet('pause')) === false, {timeout:4000}));
    // A cast needs the sound output: release_audio closes it where a plain pause keeps it.
    const audioOpen = async () => (await call('get_state')).result?.media?.audio_open;
    await check('bridge: release_audio is advertised', (await call('get_state')).result?.capabilities?.includes('release_audio'));
    await check('bridge: playing holds the audio output', await waitFor(async () => (await audioOpen()) === true && !!(await mpvGet('current-ao')), {timeout:5000}));
    await call('pause');
    await page.waitForTimeout(500);
    await check('bridge: a plain pause keeps decoded audio open', (await audioOpen()) === true);
    const releasedAudio = await call('pause', {release_audio:true});
    await check('bridge: release_audio answers once the output is closed', releasedAudio.result?.audio_open === false
      && !(await mpvGet('current-ao')) && (await audioOpen()) === false, JSON.stringify(releasedAudio));
    await page.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); });
    await page.waitForTimeout(500);
    await check('bridge: it stays paused and closed when focus comes back', (await mpvGet('pause')) === true && (await audioOpen()) === false);
    await call('play');
    await check('bridge: play reopens the output', await waitFor(async () => (await mpvGet('pause')) === false && (await audioOpen()) === true, {timeout:5000}));
    const releasedPlaying = await call('pause', {release_audio:true});
    await check('bridge: release_audio while playing pauses and closes', releasedPlaying.result?.audio_open === false
      && (await mpvGet('pause')) === true && (await audioOpen()) === false, JSON.stringify(releasedPlaying));
    await call('play');
    await check('bridge: and play brings it back once more', await waitFor(async () => (await mpvGet('pause')) === false && (await audioOpen()) === true, {timeout:5000}));
    const secondaryEnv = {...process.env}; delete secondaryEnv.QTWEBENGINE_REMOTE_DEBUGGING;
    const secondary = spawn(BIN, [], {env:secondaryEnv, stdio:'ignore'});
    const exit = await new Promise(resolve => {
      const timer=setTimeout(()=>{secondary.kill();resolve(-1);},8000);
      secondary.on('exit', code=>{clearTimeout(timer);resolve(code);});
    });
    await check('bridge: second instance exits successfully', exit === 0);
    await check('bridge: second instance preserves player', await page.evaluate(() => !document.getElementById('player-root').classList.contains('hidden')));
    await check('bridge: stop acknowledged', (await call('stop')).ok);
    const shelf = await call('browse', {limit: 5});
    await check('bridge: browse lists the stored library', shelf.ok && shelf.result.items.some(i => i.id === 'mock:movie1' && i.content_type === 'movie'));
    await check('bridge: browse rejects bad page bounds', (await call('browse', {limit: 500})).error?.code === 'invalid_request');
    await check('bridge: stop closes player', !!await waitFor(() => page.evaluate(() => document.getElementById('player-root').classList.contains('hidden'))));
    const noPlayer = await call('pause');
    await check('bridge: with no player nothing holds the audio output', await waitFor(async () => (await audioOpen()) === false, {timeout:4000}));
    await check('bridge: no-player controls return an error', !noPlayer.ok && noPlayer.error.code === 'not_playing');
  }

  async function homeAssistantChecks() {
    const base = 'stremio_tv/living_room';
    const watcher = ha.watch(['stremio_tv/#', 'homeassistant/#']);
    cleanup(() => watcher.stop());
    const focusedAttr = (a) => page.evaluate((x) => document.activeElement?.getAttribute(x), a);
    const sub = (w) => page.evaluate((x) => document.querySelector(`[data-ha="${x}"] .li-sub`)?.textContent || '', w);
    const modalText = () => page.evaluate(() => document.getElementById('modal-root').textContent);
    const pressUntil = async (k, done, max = 15) => {
      for (let i = 0; i < max && !(await done()); i++) await key(k);
      return done();
    };
    const stateMsgs = () => watcher.messages.filter((m) => m.topic === `${base}/state` && m.payload)
      .map((m) => ({ ...m, json: JSON.parse(m.payload) }));
    const retainedState = async () => JSON.parse((await ha.retained(`${base}/state`)) || 'null');

    // Settings -> Home Assistant -> on -> Set up with phone, by remote.
    await pressUntil('ArrowDown', async () => (await focusedAttr('data-setting')) === 'home-assistant');
    await check('HA: Settings item reachable by arrow keys', (await focusedAttr('data-setting')) === 'home-assistant');
    await key('Enter');
    await page.waitForSelector('[data-ha="toggle"]');
    await page.waitForTimeout(300);
    await check('HA: screen opens on the on/off item', (await focusedAttr('data-ha')) === 'toggle');
    await key('Enter');
    await check('HA: turned on', (await page.text('.toggle-pill')) === 'On');
    await key('ArrowDown');
    await check('HA: next is Set up with phone', (await focusedAttr('data-ha')) === 'phone');
    await key('Enter');
    await page.waitForSelector('#modal-root img.ha-qr');
    const url = (await page.text('.ha-setup-url')).trim();
    await check('HA: TV shows the setup link', /^http:\/\/[\d.]+:\d+\/setup\?code=[A-Z2-9]{6}$/.test(url), url);
    await check('HA: TV shows a QR code', !!(await waitFor(() => page.evaluate(() => document.querySelector('.ha-qr').naturalWidth > 100), { timeout: 3000 })));
    await page.waitForTimeout(300); // let the dialog fade in
    await shot('07-ha-phone-setup');

    // The phone: the form, pre-filled with HA's address from mDNS.
    const form = await waitFor(async () => {
      const body = await (await fetch(url)).text();
      return body.includes('value="10.1.2.3"') ? body : null;
    }, { timeout: 6000, interval: 500 });
    await check('HA: phone page serves the form', !!form || (await (await fetch(url)).text()).includes('<form'));
    await check('HA: broker address pre-filled from mDNS', !!form, `${mdns.queries.length} mDNS queries`);
    const wrongCode = await fetch(url.replace(/code=\w+/, 'code=AAAAAA'));
    await check('HA: a wrong one-time code is refused', wrongCode.status === 403, String(wrongCode.status));
    const post = async (password) => (await fetch(url, {
      method: 'POST',
      body: new URLSearchParams({ host: ha.BROKER.host, port: String(ha.BROKER.port), username: ha.BROKER.username, password }),
    })).json();
    const bad = await post('wrong');
    await check('HA: phone sees the broker rejecting a bad password', !bad.ok && /username or password|authoris/i.test(bad.error), bad.error);
    await check('HA: TV shows the same error', /username or password|authoris/i.test(await modalText()), (await modalText()).slice(-120));
    const good = await post(ha.BROKER.password);
    await check('HA: phone sees Connected', good.ok === true, JSON.stringify(good));
    await check('HA: TV shows Connected', !!(await waitFor(async () => (await modalText()).includes('Connected'), { timeout: 3000 })));
    const after = await fetch(url).then(() => 'still up', () => 'closed');
    await check('HA: setup page stops after a success', after === 'closed', after);
    await key('Enter');
    await check('HA: Done closes the dialog', (await page.count('#modal-root .modal')) === 0);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings')));
    await check('HA: phone login stored', saved.haEnabled && saved.haHost === ha.BROKER.host && saved.haUsername === ha.BROKER.username);
    const connected = await waitFor(async () => (await sub('toggle')).includes('Connected'), { timeout: 8000 });
    await check('HA: status shows Connected', !!connected, await sub('toggle'));
    await shot('08-ha-connected');

    // Test connection: the shell connects once more with the stored login.
    await pressUntil('ArrowDown', async () => (await focusedAttr('data-ha')) === 'test', 20);
    await key('Enter');
    const tested = await waitFor(async () => (await sub('test')).startsWith('Connected'), { timeout: 15000 });
    await check('HA: Test connection reports the broker accepted the login', !!tested, await sub('test'));

    // Discovery, availability and the idle state, all retained.
    const discovery = JSON.parse((await ha.retained('homeassistant/device/stremio_tv_living_room/config')) || 'null');
    await check('HA: device discovery published', discovery?.dev?.name === 'Stremio TV' && discovery.dev.ids?.[0] === 'stremio_tv_living_room');
    const cmps = discovery?.cmps || {};
    const platforms = Object.fromEntries(Object.entries(cmps).map(([k, v]) => [k, v.p]).sort());
    await check('HA: discovery declares every entity', JSON.stringify(platforms) === JSON.stringify({
      duration: 'sensor', play_pause: 'button', position: 'sensor', poster: 'image', progress: 'sensor',
      skip_forward: 'button', state: 'sensor', stop: 'button', title: 'sensor',
    }), JSON.stringify(platforms));
    await check('HA: discovery topics', discovery?.state_topic === `${base}/state` && discovery?.availability_topic === `${base}/availability`
      && discovery?.command_topic === `${base}/command`);
    await check('HA: availability is online (retained)', (await ha.retained(`${base}/availability`)) === 'online');
    await check('HA: idle state retained', (await retainedState())?.state === 'idle');

    // Playing: the retained state follows the player. From the start, so
    // the 30 s sample outlasts the checks below.
    await page.evaluate(() => localStorage.removeItem('stv.library'));
    await page.evaluate(() => window.stremioTV.router.push('detail', { type: 'movie', id: 'mock:movie1' }));
    await page.waitForSelector('.detail-title', { timeout: 10000 });
    await page.waitForTimeout(500);
    await page.evaluate(() => [...document.querySelectorAll('.screen:not(.hidden) .btn')]
      .find((b) => /Play|Resume/.test(b.textContent))?.focus());
    await key('Enter');
    await page.waitForSelector('.modal .list-item', { timeout: 10000 });
    await key('Enter');
    await waitFor(async () => (await mpvGet('time-pos')) > 0.5, { timeout: 20000 });
    const playingState = await waitFor(async () => {
      const st = await retainedState();
      return st?.state === 'playing' && st.duration ? st : null;
    }, { timeout: 8000 });
    await check('HA: playing state retained', !!playingState, JSON.stringify(playingState));
    if (playingState) {
      await check('HA: state message has every field', JSON.stringify(Object.keys(playingState).sort()) === JSON.stringify(
        ['duration', 'episode', 'imdb_id', 'position', 'poster', 'progress', 'state', 'title', 'type', 'updated_at']));
      await check('HA: title and type', playingState.title === 'Mock Movie 1' && playingState.type === 'movie' && playingState.episode === null);
      await check('HA: duration in whole seconds', Number.isInteger(playingState.duration) && playingState.duration > 0, String(playingState.duration));
      await check('HA: updated_at is UTC ISO 8601', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(playingState.updated_at), playingState.updated_at);
    }

    // Position updates every 15 s while playing.
    const first = stateMsgs().filter((m) => m.json.state === 'playing').pop();
    const update = await waitFor(() => stateMsgs().find((m) => m.at > first.at + 10000 && m.json.state === 'playing'),
      { timeout: 20000, interval: 500 });
    await check('HA: position update while playing', !!update && update.json.position > first.json.position && update.retained === false,
      update ? `${first.json.position} s -> ${update.json.position} s after ${((update.at - first.at) / 1000).toFixed(1)} s` : 'none');
    await check('HA: progress follows position', !!update && update.json.progress > 0 && update.json.progress <= 100,
      update ? `${update.json.progress}%` : '');

    // A command from Home Assistant: pause, then play.
    await ha.publish(`${base}/command`, 'pause');
    await check('HA: "pause" from MQTT pauses mpv', !!(await waitFor(() => mpvGet('pause'), { timeout: 4000 })));
    const paused = await waitFor(async () => (await retainedState())?.state === 'paused', { timeout: 4000 });
    await check('HA: paused state retained', !!paused);
    await shot('09-ha-paused-by-mqtt');
    await ha.publish(`${base}/command`, 'play');
    await check('HA: "play" from MQTT resumes', !!(await waitFor(async () => (await mpvGet('pause')) === false, { timeout: 4000 })));
    await check('HA: playing again', !!(await waitFor(async () => (await retainedState())?.state === 'playing', { timeout: 4000 })));
    watcher.stop();
  }
});
