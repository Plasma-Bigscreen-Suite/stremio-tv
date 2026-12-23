// The player's menus, the end of a file and the browser fallback, in headless Chromium.
// First through the simulated native shell (libmpv path), then with the HTML5 <video>
// that stands in when the shell has no player.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');
const installFakeNativeShell = require('../lib/fake-native-shell.js');

const UI_PORT = 8097;
const MOVIE = { type: 'movie', id: 'mock:movie3', name: 'Mock Movie 3', genres: ['Test'] };

async function seed(page, settings = {}) {
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base, extra]) => {
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off', ...extra }));
  }, [manifest, mockAddon.BASE, settings]);
}

function helpers(page) {
  const press = async (k, wait = 150) => { await page.keyboard.press(k); await page.waitForTimeout(wait); };
  return {
    press,
    playerOpen: () => page.evaluate(() => !document.getElementById('player-root').classList.contains('hidden')),
    playerClass: (c) => page.evaluate((cls) => document.getElementById('player-root').classList.contains(cls), c),
    toasts: () => page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent)),
    clearToasts: () => page.evaluate(() => { document.getElementById('toast-root').innerHTML = ''; }),
    modalTitle: () => page.evaluate(() => [...document.querySelectorAll('.modal .modal-title')].at(-1)?.textContent.trim() || ''),
    options: () => page.evaluate(() => [...document.querySelectorAll('.modal .list-item')].map((b) => ({
      label: b.querySelector('.li-title')?.textContent || '',
      sub: b.querySelector('.li-sub')?.textContent || '',
      selected: b.classList.contains('selected'),
    }))),
    pick: (label) => page.locator('.modal .list-item', { hasText: label }).first().dispatchEvent('click'),
    playerButton: (label) => page.locator('#player-root .player-btn', { hasText: label }).first().dispatchEvent('click'),
    closeModal: () => press('Escape', 250),
    open: (ctx) => page.evaluate(async (c) => {
      window.__next = null;
      const player = await import('/ui/js/player.js');
      player.openPlayer({
        ...c,
        onNext: c.nextVideo ? (v) => { window.__next = v; } : undefined,
      });
    }, ctx),
    close: () => page.evaluate(async () => (await import('/ui/js/player.js')).closePlayer()),
  };
}

flow('player menus and end of file through libmpv', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  await page.addInitScript(installFakeNativeShell);
  await seed(page);
  const h = helpers(page);
  const mpvLog = () => page.evaluate(() => window.__fakeMpv.log);
  const loaded = () => page.waitForFunction(() => window.__fakeMpv.state.duration > 0 && window.__fakeMpv.state.time > 0, null, { timeout: 5000 });

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  // Whether the last key was swallowed: registered after the app's own key handling.
  await page.evaluate(() => window.addEventListener('keydown', (e) => { window.__lastKeyPrevented = e.defaultPrevented; }));
  const stream = `${mockAddon.BASE}/sample.webm`;
  const series = { type: 'series', id: 'mock:series1', name: 'Mock Series' };

  // ---- Next episode ----
  await h.open({ url: stream, meta: series, videoId: 'mock:series1:1:1', videoLabel: 'S01E01', nextVideo: { id: 'mock:series1:1:2' } });
  await loaded();
  await h.playerButton('Next episode');
  await check('next episode button hands the following episode on and closes the player',
    (await page.evaluate(() => window.__next?.id)) === 'mock:series1:1:2' && !(await h.playerOpen()));

  // ---- end of file ----
  await h.open({ url: stream, meta: series, videoId: 'mock:series1:1:2', videoLabel: 'S01E02', nextVideo: { id: 'mock:series1:1:3' } });
  await loaded();
  await page.evaluate(() => window.__fakeMpv.end('eof'));
  await check('end of file of an episode continues with the next one',
    (await page.evaluate(() => window.__next?.id)) === 'mock:series1:1:3' && !(await h.playerOpen()));
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.library') || '{}'));
  const entry = Object.values(saved).find((e) => e.id === 'mock:series1');
  await check('the finished episode is saved with its next episode', entry?.videoId === 'mock:series1:1:2'
    && entry.nextVideoId === 'mock:series1:1:3' && entry.duration === 1800, JSON.stringify(entry));

  await h.open({ url: stream, meta: MOVIE });
  await loaded();
  await page.evaluate(() => window.__fakeMpv.end('eof'));
  await check('end of file of a movie closes the player', !(await h.playerOpen()) && (await page.evaluate(() => window.__next)) === null);

  // ---- a playback error ----
  await h.clearToasts();
  await h.open({ url: stream, meta: MOVIE });
  await loaded();
  await page.evaluate(() => window.__fakeMpv.end('error', 'loading failed'));
  await check('a playback error after the start is shown and closes the player',
    (await h.toasts()).includes('This stream could not be played') && !(await h.playerOpen()), (await h.toasts()).join(' | '));

  // ---- a file that ends while nothing is loaded is ignored ----
  await h.open({ url: stream, meta: MOVIE });
  await loaded();
  await page.evaluate(() => window.__fakeMpv.end('stop'));
  await check('a stopped file leaves the player open', await h.playerOpen());

  // ---- menus (the file is still "playing": restart it) ----
  await h.open({ url: stream, meta: MOVIE });
  await loaded();
  // The addon's subtitles arrive in the background.
  await page.waitForTimeout(300);

  await h.playerButton('Speed');
  await check('speed menu offers the speeds, Normal selected', (await h.modalTitle()) === 'Playback speed'
    && (await h.options()).find((o) => o.selected)?.label === 'Normal');
  await h.pick('1.5×');
  await check('the chosen speed reaches mpv', (await mpvLog()).some((l) => l[0] === 'set' && l[1] === 'speed' && l[2] === 1.5));
  await h.playerButton('Speed');
  await check('the speed menu shows the chosen speed when reopened', (await h.options()).find((o) => o.selected)?.label === '1.5×');
  await h.closeModal();

  await page.evaluate((addonUrl) => window.__fakeMpv.emit('track-list', [
    { id: 1, type: 'video', selected: true, codec: 'h264' },
    { id: 1, type: 'audio', selected: true, codec: 'eac3', lang: 'eng', 'demux-channel-count': 6 },
    { id: 2, type: 'audio', selected: false, codec: 'aac', lang: 'ger', 'demux-channel-count': 2 },
    { id: 1, type: 'sub', selected: true, lang: 'fre', title: 'Forced' },
    { id: 2, type: 'sub', selected: false, external: true, 'external-filename': addonUrl, lang: 'eng' },
  ]), `${mockAddon.BASE}/sample.srt`);
  await h.playerButton('Subtitles');
  let opts = await h.options();
  await check('subtitle menu lists the embedded track, not the added addon file, and the addon subtitle',
    opts.some((o) => o.label.endsWith('(embedded)') && /fre|French|Forced/i.test(o.label))
    && opts.filter((o) => o.label.endsWith('(embedded)')).length === 1
    && opts.some((o) => o.label === 'ENG — Mock Addon'), JSON.stringify(opts));
  await check('the embedded track in use is selected', opts.find((o) => o.selected)?.label.endsWith('(embedded)'), JSON.stringify(opts));
  await h.closeModal();
  await page.evaluate((addonUrl) => window.__fakeMpv.emit('track-list', [
    { id: 1, type: 'audio', selected: true, codec: 'eac3', lang: 'eng' },
    { id: 1, type: 'sub', selected: false, lang: 'fre' },
    { id: 2, type: 'sub', selected: true, external: true, 'external-filename': addonUrl, lang: 'eng' },
  ]), `${mockAddon.BASE}/sample.srt`);
  await h.playerButton('Subtitles');
  opts = await h.options();
  await check('an added addon subtitle in use is selected as that addon subtitle',
    opts.find((o) => o.selected)?.label === 'ENG — Mock Addon', JSON.stringify(opts));
  await h.closeModal();

  // Audio chosen while the device is let go for a pause comes back on resume.
  await page.evaluate((tracks) => window.__fakeMpv.emit('track-list', tracks), [
    { id: 1, type: 'audio', selected: true, codec: 'eac3', lang: 'eng', 'demux-channel-count': 6 },
    { id: 2, type: 'audio', selected: false, codec: 'aac', lang: 'ger', 'demux-channel-count': 2 },
  ]);
  await h.press('Enter');
  const releasedAt = (await mpvLog()).length;
  await check('pausing a bitstream lets the audio device go', (await mpvLog()).some((l) => l[0] === 'set' && l[1] === 'aid' && l[2] === 'no'));
  await h.playerButton('Audio');
  await h.pick('German');
  const whilePaused = (await mpvLog()).slice(releasedAt);
  await check('a track chosen while the device is let go is not set yet',
    !whilePaused.some((l) => l[0] === 'set' && l[1] === 'aid'), JSON.stringify(whilePaused));
  await h.press('Enter');
  await check('resuming plays the track chosen while paused',
    (await mpvLog()).slice(releasedAt).some((l) => l[0] === 'set' && l[1] === 'aid' && l[2] === '2'),
    JSON.stringify((await mpvLog()).slice(releasedAt)));
  // While playing, a chosen track goes to mpv at once.
  const playingAt = (await mpvLog()).length;
  await h.playerButton('Audio');
  await h.pick('English');
  await check('a track chosen while playing is set at once',
    (await mpvLog()).slice(playingAt).some((l) => l[0] === 'set' && l[1] === 'aid' && l[2] === '1'),
    JSON.stringify((await mpvLog()).slice(playingAt)));

  await page.evaluate(() => window.__fakeMpv.emit('track-list', [{ id: 1, type: 'video', selected: true }]));
  await h.playerButton('Audio');
  opts = await h.options();
  await check('audio menu without tracks says so', (await h.modalTitle()) === 'Audio track'
    && opts.length === 1 && opts[0].label === 'No audio track', JSON.stringify(opts));
  await h.closeModal();

  // ---- keys ----
  await page.evaluate(async () => (await import('/ui/js/player.js')).closePlayer());
  await h.open({ url: stream, meta: MOVIE });
  await loaded();
  await check('the overlay starts hidden', !(await h.playerClass('show-controls')) && !(await h.playerClass('show-seek')));
  await h.press('s');
  await check('other keys are swallowed while watching', (await page.evaluate(() => window.__lastKeyPrevented)) === true
    && !(await page.evaluate(() => document.querySelector('#screens .screen:not(.hidden)')?.classList.contains('search-screen'))));
  await h.press('ArrowUp');
  await check('Up shows the controls', await h.playerClass('show-controls'));
  await page.evaluate(async () => (await import('/ui/js/nav.js')).Nav.focus(document.querySelector('#player-root .seek-bar')));
  const before = await page.evaluate(() => window.__fakeMpv.state.time);
  const seeksBefore = (await mpvLog()).filter((l) => l[1] === 'seek').length;
  await h.press('ArrowRight', 1000);
  const seeks = (await mpvLog()).filter((l) => l[1] === 'seek');
  await check('Right on the focused seek bar scrubs forward and commits the seek',
    seeks.length === seeksBefore + 1 && Number(seeks.at(-1)[2]) >= before + 9, JSON.stringify(seeks.at(-1)));
  await h.press('ArrowLeft', 1000);
  const back = (await mpvLog()).filter((l) => l[1] === 'seek');
  await check('Left on the focused seek bar scrubs back', back.length === seeksBefore + 2
    && Number(back.at(-1)[2]) < Number(seeks.at(-1)[2]), JSON.stringify(back.at(-1)));
  await h.press('x');
  await check('other keys are swallowed while the controls show', (await page.evaluate(() => window.__lastKeyPrevented)) === true
    && await h.playerClass('show-controls'));
  // Playing, nothing touched: the controls go after AUTOHIDE_MS (5 s).
  await check('controls hide again after the timeout while playing',
    !!await page.waitForFunction(() => !document.getElementById('player-root').classList.contains('show-controls'),
      null, { timeout: 8000 }).catch(() => null));

  // ---- stats sampling that fails ----
  await h.press('i', 300);
  // A marker row that the next successful sample replaces; the failed one leaves it.
  await page.evaluate(() => {
    document.querySelector('#player-root .stats-rows').append(Object.assign(document.createElement('div'), { id: 'stale-row' }));
    window.__fakeMpv.state.failGetMany = 'video-params'; // the stats panel's sample, not the watchdog's
  });
  await check('the stats panel survives a failed sample and keeps sampling', !!await page.waitForFunction(() =>
    !window.__fakeMpv.state.failGetMany && !document.getElementById('stale-row')
      && document.querySelectorAll('#player-root .stats-rows .stats-row').length > 0
      && !document.querySelector('#player-root .stats-panel').classList.contains('hidden'), null, { timeout: 4000 }).catch(() => null));
  await h.press('i', 200);

  const logged = (await mpvLog()).length;
  await h.close();
  await check('closing the player stops mpv', (await mpvLog()).slice(logged).some((l) => l[0] === 'command' && l[1] === 'stop')
    && !(await h.playerOpen()));

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

flow('player menus of the browser fallback', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({
    uiPort: UI_PORT,
    launchArgs: ['--autoplay-policy=no-user-gesture-required'],
    cleanup,
  });
  // A shell without a player: subtitles come through its fetch, playback through <video>.
  await page.addInitScript(() => {
    window.__proxied = [];
    window.shell = {
      proxyFetch: async (u) => {
        window.__proxied.push(u);
        const res = await fetch(u);
        return { ok: res.ok, status: res.status, body: await res.text() };
      },
    };
  });
  await seed(page);
  const h = helpers(page);
  await page.route(`${mockAddon.BASE}/subtitles/movie/mock%3Amovie4.json`, (route) => route.fulfill({
    contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
    body: JSON.stringify({ subtitles: [{ id: 'gone', lang: 'spa', url: `${mockAddon.BASE}/missing.srt` }] }),
  }));

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  await h.open({ url: `${mockAddon.BASE}/sample.webm`, meta: MOVIE });
  await page.waitForFunction(() => document.querySelector('#player-root video')?.currentTime > 0.5, null, { timeout: 15000 });
  await page.waitForTimeout(300);

  // An embedded text track, as a file with subtitles would have.
  await page.evaluate(() => {
    const t = document.createElement('track');
    t.kind = 'subtitles'; t.label = 'Director commentary'; t.srclang = 'en';
    t.src = 'data:text/vtt,' + encodeURIComponent('WEBVTT\n\n00:00.000 --> 00:30.000\nEmbedded cue\n');
    document.querySelector('#player-root video').append(t);
  });
  await h.playerButton('Subtitles');
  let opts = await h.options();
  await check('embedded text tracks are listed with the addon subtitles',
    opts.some((o) => o.label === 'Director commentary (embedded)') && opts.some((o) => o.label === 'ENG — Mock Addon'), JSON.stringify(opts));
  await h.pick('Director commentary (embedded)');
  await check('choosing an embedded track shows it', await page.evaluate(() => {
    const tracks = document.querySelector('#player-root video').textTracks;
    return [...tracks].find((t) => t.label === 'Director commentary')?.mode === 'showing';
  }));
  await h.playerButton('Subtitles');
  await h.pick('ENG — Mock Addon');
  await page.waitForTimeout(500);
  await check('an addon subtitle is fetched through the shell and shown',
    (await page.evaluate(() => window.__proxied)).some((u) => u.endsWith('/sample.srt'))
    && await page.evaluate(() => [...document.querySelector('#player-root video').textTracks]
      .some((t) => t.mode === 'showing' && t.label === 'eng')));
  await h.playerButton('Subtitles');
  opts = await h.options();
  await check('our own addon track is not listed as embedded',
    opts.filter((o) => o.label.endsWith('(embedded)')).length === 1, JSON.stringify(opts));
  await h.closeModal();

  await h.playerButton('Audio');
  opts = await h.options();
  await check('audio menu without alternate tracks says so', opts.length === 1
    && opts[0].label === 'Default (no alternate tracks available)', JSON.stringify(opts));
  await h.closeModal();
  // Chromium only lists audio tracks behind a flag; the element gets the list a
  // multi-language file would have.
  await page.evaluate(() => {
    const v = document.querySelector('#player-root video');
    Object.defineProperty(v, 'audioTracks', { configurable: true, value: [
      { label: 'English', language: 'en', enabled: true },
      { label: '', language: 'de', enabled: false },
      { label: '', language: '', enabled: false },
    ] });
  });
  await h.playerButton('Audio');
  opts = await h.options();
  await check('audio track menu lists the tracks by label, language or number with the enabled one selected',
    JSON.stringify(opts.map((o) => o.label)) === JSON.stringify(['English', 'de', 'Track 3'])
    && opts.find((o) => o.selected)?.label === 'English', JSON.stringify(opts));
  await h.pick('de');
  await check('the chosen audio track is the only one enabled', await page.evaluate(() =>
    JSON.stringify(document.querySelector('#player-root video').audioTracks.map((t) => t.enabled)) === '[false,true,false]'));

  await h.press('i', 1200);
  const statsText = await page.evaluate(() => document.querySelector('#player-root .stats-panel').textContent);
  await check('stats panel shows the browser playback figures', statsText.includes('Browser playback — limited stats')
    && /Frames dropped\s*\d+ of \d+/.test(statsText) && /Buffer health\s*-?\d+\.\d s/.test(statsText), statsText);
  await h.press('i', 200);
  await h.close();

  // A subtitle the addon lists but cannot serve.
  await h.clearToasts();
  await h.open({ url: `${mockAddon.BASE}/sample.webm`, meta: { ...MOVIE, id: 'mock:movie4', name: 'Mock Movie 4' } });
  await page.waitForFunction(() => document.querySelector('#player-root video')?.currentTime > 0.2, null, { timeout: 15000 });
  await page.waitForTimeout(300);
  await h.playerButton('Subtitles');
  await h.pick('SPA — Mock Addon');
  await page.waitForTimeout(500);
  await h.playerButton('Subtitles');
  opts = await h.options();
  await check('a subtitle that fails to load is reported and subtitles stay off',
    (await h.toasts()).includes('Could not load that subtitle') && opts.find((o) => o.selected)?.label === 'Off',
    `${(await h.toasts()).join(' | ')} ${JSON.stringify(opts)}`);
  await h.closeModal();
  await h.close();
  await check('closing the browser player leaves no source behind', await page.evaluate(() => !document.querySelector('#player-root video')));

  await saveJsCoverage();
  // The failed subtitle is logged on purpose; anything else is an error.
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});


// ---------------------------------------------------------------------------------------------
// Cast & more: the walkthrough's flows on both playback paths. The fixtures are in
// test/lib/mock-addon.js (CAST); `kind` is 'mpv' (simulated native shell, a 1800 s file) or
// 'web' (HTML5 <video>, the 30 s sample, looped so a long flow does not hit its end).
// ---------------------------------------------------------------------------------------------

const { CAST } = mockAddon;
const PREVIEW_MS = 3000; // castSeconds: 3 in every cast session
const FULL = CAST.metas.movie;
const STREAM_LINE = 'Sample stream 720p';
const toSeconds = (t) => String(t).trim().split(':').reduce((a, n) => a * 60 + Number(n), 0);
const castRequests = async () => (await (await fetch(`${mockAddon.BASE}/__requests`)).json()).requests;
const resetCastRequests = () => fetch(`${mockAddon.BASE}/__requests/reset`);

async function castSession(kind, cleanup, { addonOptions, settings } = {}) {
  const web = kind === 'web';
  const ui = await openUi({
    uiPort: UI_PORT,
    cleanup,
    addonOptions: { ...(web ? { castRuntime: 30 } : {}), ...addonOptions },
    launchArgs: web ? ['--autoplay-policy=no-user-gesture-required'] : [],
  });
  const { page } = ui;
  if (!web) await page.addInitScript(installFakeNativeShell);
  await seed(page, { castSeconds: 3, ...settings });
  await page.goto(ui.url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  // What the preview and the loading overlay did, with timestamps from the page's own clock.
  await page.evaluate(() => {
    const log = (window.__castLog = []);
    const root = document.getElementById('player-root');
    let on = false;
    let loading = null;
    new MutationObserver(() => {
      const p = root.querySelector('.cast-preview');
      const now = !!p && p.classList.contains('on');
      if (now !== on) { on = now; log.push({ kind: 'preview', on, t: performance.now() }); }
      const l = root.classList.contains('loading');
      if (l !== loading) { loading = l; log.push({ kind: 'loading', on: l, t: performance.now() }); }
    }).observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  });
  const h = helpers(page);
  const stream = `${mockAddon.BASE}/sample.webm`;
  const S = {
    ...ui, h, kind, web, stream,
    press: h.press,
    holdKey: async (k) => {
      await page.keyboard.down(k);
      await page.waitForTimeout(150);
      await page.keyboard.down(k); // auto-repeat
      await page.waitForTimeout(150);
      await page.keyboard.up(k);
      await page.waitForTimeout(300);
    },
    setSettings: (patch) => page.evaluate((p) => localStorage.setItem('stv.settings',
      JSON.stringify({ trailerPreviews: 'off', castSeconds: 3, ...p })), patch),
    // Opens a session and waits until the file plays.
    open: async (ctx) => {
      await page.evaluate(() => { window.__castLog.length = 0; window.__focusBefore = document.activeElement; });
      await h.open({ url: stream, streamTitle: STREAM_LINE, ...ctx });
      if (web) {
        await page.waitForFunction(() => document.querySelector('#player-root video')?.currentTime > 0.2, null, { timeout: 15000 });
        await page.evaluate(() => { document.querySelector('#player-root video').loop = true; });
      } else {
        await page.waitForFunction(() => window.__fakeMpv.state.duration > 0 && window.__fakeMpv.state.time > 0, null, { timeout: 5000 });
      }
    },
    paused: () => page.evaluate((w) => (w ? document.querySelector('#player-root video').paused : window.__fakeMpv.state.pause), web),
    pos: () => page.evaluate((w) => (w ? document.querySelector('#player-root video').currentTime : window.__fakeMpv.state.time), web),
    seekTo: (t) => page.evaluate(([w, to]) => {
      if (w) document.querySelector('#player-root video').currentTime = to;
      else window.shell.mpv.command('seek', to, 'absolute');
    }, [web, t]),
    // What a stall, a seek and a repeated playing event look like to the player.
    jolt: () => page.evaluate((w) => {
      if (w) {
        const v = document.querySelector('#player-root video');
        ['waiting', 'playing', 'playing'].forEach((t) => v.dispatchEvent(new Event(t)));
      } else {
        window.__fakeMpv.emit('paused-for-cache', true);
        window.__fakeMpv.emit('paused-for-cache', false);
      }
    }, web),
    endOfFile: () => page.evaluate((w) => {
      if (w) { const v = document.querySelector('#player-root video'); v.loop = false; v.currentTime = Math.max(0, v.duration - 0.3); }
      else window.__fakeMpv.end('eof');
    }, web),
    fileError: () => page.evaluate((w) => {
      if (w) document.querySelector('#player-root video').dispatchEvent(new Event('error'));
      else window.__fakeMpv.end('error', 'broken');
    }, web),
    // Every time the preview came on, with when it went off again (page clock, ms).
    previews: async () => {
      const log = await page.evaluate(() => window.__castLog);
      const shows = [];
      for (const e of log.filter((x) => x.kind === 'preview')) {
        if (e.on) shows.push({ from: e.t, to: null });
        else if (shows.length && shows.at(-1).to === null) shows.at(-1).to = e.t;
      }
      return { shows, ready: log.find((x) => x.kind === 'loading' && !x.on)?.t ?? null };
    },
    waitPreview: () => page.waitForSelector('#player-root .cast-preview.on', { timeout: 6000 }),
    previewGone: () => page.waitForFunction(() => !document.querySelector('#player-root .cast-preview.on'), null, { timeout: 8000 }),
    atPageTime: (t) => page.waitForFunction((to) => performance.now() >= to, t, { timeout: 8000, polling: 20 }),
    rootHas: (c) => page.evaluate((cls) => document.getElementById('player-root').classList.contains(cls), c),
    previewOn: () => page.evaluate(() => !!document.querySelector('#player-root .cast-preview.on')),
    labels: () => page.evaluate(() => [...document.querySelectorAll('#player-root .player-btn:not(.hidden) .label')].map((l) => l.textContent)),
    focus: () => page.evaluate(() => {
      const a = document.activeElement;
      return {
        cls: String(a.className), tab: a.dataset?.tab || '', label: a.querySelector?.('.label')?.textContent || '',
        name: a.querySelector?.('.cr-name')?.textContent || '', card: a.querySelector?.('.cc-title')?.textContent || '',
        text: (a.textContent || '').trim().slice(0, 80),
      };
    }),
    texts: (sel) => page.evaluate((q) => [...document.querySelectorAll(q)].map((n) => n.textContent.trim()), sel),
    visible: (sel) => page.evaluate((q) => {
      const e = document.querySelector(q);
      if (!e || e.getClientRects().length === 0) return false;
      const c = getComputedStyle(e);
      return c.visibility !== 'hidden' && c.display !== 'none' && Number(c.opacity) > 0;
    }, sel),
    snapshot: () => page.evaluate(() => {
      const root = document.getElementById('player-root');
      const p = root.querySelector('.cast-preview');
      const hint = p?.querySelector('.cast-hint');
      const shown = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'
        && getComputedStyle(e).display !== 'none' && Number(getComputedStyle(e).opacity) > 0;
      return {
        on: !!p?.classList.contains('on'),
        right: !!p?.classList.contains('right'),
        heading: p?.querySelector('.cast-heading')?.textContent.trim() || '',
        names: [...(p?.querySelectorAll('.cast-person .cp-name') || [])].map((n) => n.textContent.trim()),
        roles: [...(p?.querySelectorAll('.cast-person .cp-role') || [])].map((n) => n.textContent.trim()),
        hint: shown(hint) ? hint.textContent.trim() : '',
        classes: [...root.classList],
        // With libmpv the screen behind is hidden while the video plays, so its card
        // gives focus up to the body: what matters is that the player took none.
        focusKept: [window.__focusBefore, document.body].includes(document.activeElement)
          && !document.getElementById('player-root').contains(document.activeElement),
        topOpacity: Number(getComputedStyle(root.querySelector('.player-top')).opacity),
        title: root.querySelector('.pl-title')?.textContent || '',
        sub: root.querySelector('.pl-sub')?.textContent || '',
      };
    }),
    scopeDepth: () => page.evaluate(async () => (await import('/ui/js/nav.js')).Nav.scopeDepth()),
    // Down to the controls, Right to Cast & more, OK.
    openPanel: async () => {
      await h.press('ArrowDown');
      for (let i = 0; i < 4; i++) await h.press('ArrowRight', 120);
      await h.press('Enter', 300);
      await page.waitForSelector('#player-root .cast-panel.open', { timeout: 4000 });
    },
    panel: () => page.evaluate(() => {
      const q = (sel) => document.querySelector(`#player-root .cast-panel ${sel}`);
      const all = (sel) => [...document.querySelectorAll(`#player-root .cast-panel ${sel}`)].map((n) => n.textContent.trim());
      const shown = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'
        && getComputedStyle(e).display !== 'none' && Number(getComputedStyle(e).opacity) > 0;
      return {
        title: q('.cp-title')?.textContent.trim() || '', sub: q('.cp-sub')?.textContent.trim() || '',
        tabs: [...document.querySelectorAll('#player-root .cast-panel .cast-tab')].map((t) => t.dataset.tab),
        active: document.querySelector('#player-root .cast-panel .cast-tab.active')?.dataset.tab || '',
        rows: all('.cast-row .cr-name'), roles: all('.cast-row .cr-role'),
        back: q('.cast-back')?.textContent.trim() || '', status: q('.cast-status')?.textContent.trim() || '',
        profile: shown(q('.cast-profile')),
        pf: { name: q('.pf-name')?.textContent.trim() || '', role: q('.pf-role')?.textContent.trim() || '', bio: q('.pf-bio')?.textContent.trim() || '' },
        cards: all('.credit-card .cc-title'), cardSubs: all('.credit-card .cc-sub'),
        bottomOpacity: Number(getComputedStyle(document.querySelector('#player-root .player-bottom')).opacity),
      };
    }),
  };
  return S;
}

const noPageErrors = (S, check) => check('no uncaught page errors', S.pageErrors.length === 0, S.pageErrors.join('; '));

function castStartFlow(kind) {
  flow(`cast start preview through ${kind === 'mpv' ? 'libmpv' : 'the browser fallback'}`, async ({ check, cleanup }) => {
    const S = await castSession(kind, cleanup, { settings: { castAuto: 'start' } });
    const { page, h } = S;
    await resetCastRequests();

    // ---- the first playing event of a session ----
    await S.open({ meta: FULL });
    await S.waitPreview();
    await page.waitForTimeout(450); // the fade-in
    const snap = await S.snapshot();
    await check('the preview shows by itself on the first playing event', snap.on && snap.classes.includes('show-cast-preview'));
    await check('it has the Cast heading and up to four billed actors in order',
      snap.heading === 'Cast' && JSON.stringify(snap.names) === JSON.stringify(['Zephyra Quillon', 'Orlo Brantwick', 'Mirabel Thistledown', 'Tobias Wrenfield']),
      JSON.stringify(snap));
    await check('each actor has a role from the metadata when it has one',
      snap.roles.length === 0 || snap.roles.every((r) => typeof r === 'string'), JSON.stringify(snap.roles));
    await check('it shows the Down hint for the player controls', /Player controls/i.test(snap.hint), snap.hint);
    await check('it shows the title and stream line', snap.title === FULL.name && snap.sub.includes(STREAM_LINE) && snap.topOpacity > 0.9, JSON.stringify(snap));
    await check('transport controls stay hidden', !snap.classes.includes('show-controls') && !snap.classes.includes('show-seek'));
    await check('focus is unchanged', snap.focusKept);
    await check('playback was not interrupted', !(await S.paused()));
    await check('the add-on was asked once for the title\'s castinfo',
      (await castRequests()).filter((r) => r.id === FULL.id).length === 1, JSON.stringify(await castRequests()));

    const first = (await S.previews()).shows[0];
    // A stall and repeated playing events inside the window do not restart it.
    await S.atPageTime(first.from + 900);
    await S.jolt();
    await S.atPageTime(first.from + PREVIEW_MS - 600);
    await check('the preview is still shown just before the timeout', await S.previewOn());
    await S.atPageTime(first.from + PREVIEW_MS + 700);
    await check('the preview is gone just after the timeout', !(await S.previewOn()));
    const log = await S.previews();
    const length = log.shows[0].to - log.shows[0].from;
    await check('it was shown once, for the configured time, not extended by repeated events',
      log.shows.length === 1 && length > PREVIEW_MS - 250 && length < PREVIEW_MS + 350, JSON.stringify(log));
    await check('the controls never came up by themselves', !(await S.rootHas('show-controls')));

    // ---- later playing events in the same session never replay it ----
    await S.jolt();
    await h.press('Enter', 500); // pause
    await h.press('Enter', 500); // unpause
    await S.seekTo(12);
    await page.waitForTimeout(700);
    await S.jolt();
    await page.waitForTimeout(500);
    await check('buffering, seeking, pause and resume never replay it', (await S.previews()).shows.length === 1);
    await check('the pause preview is off in start-only mode', !(await S.previewOn()));
    await h.press('Escape', 300);

    // ---- Down reveals the controls and takes the preview away ----
    await S.open({ meta: FULL });
    await S.waitPreview();
    await h.press('ArrowDown', 700);
    await check('Down during the preview shows the controls with Pause focused',
      (await S.rootHas('show-controls')) && (await S.focus()).label === 'Pause');
    await check('the preview is hidden when the controls come up', !(await S.previewOn()));
    await h.close();

    // ---- source switch and new sessions ----
    await S.open({ meta: FULL, continued: true });
    await page.waitForTimeout(1200);
    await check('a source switch (continued) does not replay the preview', (await S.previews()).shows.length === 0);
    await h.close();
    await S.open({ meta: FULL, resumeTime: 10 });
    await S.waitPreview();
    await check('a newly opened session with a resume time gets its preview', (await S.previews()).shows.length === 1);
    await h.close();

    // ---- the mirrored side ----
    await S.setSettings({ castAuto: 'start', castSide: 'right' });
    await S.open({ meta: FULL });
    await S.waitPreview();
    await check('the preview can be mirrored to the right', (await S.snapshot()).right);
    await h.close();

    // ---- when it must not show ----
    const quiet = async (label, patch, meta = FULL) => {
      await S.setSettings({ castAuto: 'start', ...patch });
      await S.open({ meta });
      await page.waitForTimeout(1200);
      await check(label, (await S.previews()).shows.length === 0 && !(await S.rootHas('show-cast-preview')));
      const labels = await S.labels();
      await h.close();
      return labels;
    };
    await resetCastRequests();
    const disabled = await quiet('disabled: no start preview', { castEnabled: false });
    await check('disabled: no Cast & more button', !disabled.includes('Cast & more'), disabled.join());
    await check('disabled: no castinfo request at all', (await castRequests()).length === 0, JSON.stringify(await castRequests()));
    await check('disabled: no cast element is added to the player', await page.evaluate(() => !document.querySelector('.cast-preview, .cast-panel')));
    await quiet('pause-only: no start preview', { castAuto: 'pause' });
    await quiet('manual: no start preview', { castAuto: 'manual' });
    await quiet('movies switched off: no start preview', { castMovies: false });
    await quiet('a title that is neither movie nor series gets no preview', {}, { type: 'tv', id: FULL.id, name: 'Some Channel', cast: FULL.cast });
    await S.setSettings({ castAuto: 'start' });
    await S.open({ meta: CAST.metas.series, videoId: 'mock:cast-series:1:1', videoLabel: 'S01E01' });
    await S.waitPreview();
    await h.close();
    await S.setSettings({ castAuto: 'start', castSeries: false });
    await S.open({ meta: CAST.metas.series, videoId: 'mock:cast-series:1:1', videoLabel: 'S01E01' });
    await page.waitForTimeout(1200);
    await check('series switched off: no start preview', (await S.previews()).shows.length === 0);
    await h.close();

    await S.saveJsCoverage();
    noPageErrors(S, check);
  });
}

function castLateFlow(kind) {
  flow(`cast preview with late metadata through ${kind === 'mpv' ? 'libmpv' : 'the browser fallback'}`, async ({ check, cleanup }) => {
    const S = await castSession(kind, cleanup, { addonOptions: { metaDelayMs: 1500, castDelayMs: 1500 }, settings: { castAuto: 'start' } });
    const { page, h } = S;
    // A stub like the Home rows hand over: no cast of its own, the full meta comes from the add-on.
    const stub = (m) => ({ type: m.type, id: m.id, name: m.name });

    await S.open({ meta: FULL });
    await S.waitPreview();
    let log = await S.previews();
    await check('slow castinfo does not delay a preview that the metadata can already fill',
      log.shows[0].from - log.ready < 700, JSON.stringify(log));
    await S.previewGone();
    await h.close();

    // (the names-only title: the full one is already in the meta cache from the session above)
    await S.open({ meta: stub(CAST.metas.names) });
    await S.waitPreview();
    log = await S.previews();
    await check('late metadata appears after its delay', log.shows[0].from - log.ready > 1100, JSON.stringify(log));
    await S.previewGone();
    log = await S.previews();
    await check('late metadata gets only the remaining preview time',
      log.shows[0].to - log.shows[0].from < PREVIEW_MS - 900 && log.shows[0].to - log.ready < PREVIEW_MS + 350, JSON.stringify(log));
    await h.close();

    // Meta that arrives once the window is over shows nothing (a different title: the first is cached).
    await page.route('**/meta/movie/mock%3Acast-edition.json', async (route) => {
      await new Promise((r) => setTimeout(r, 3500));
      await route.continue();
    });
    await S.open({ meta: stub(CAST.metas.edition) });
    await page.waitForTimeout(PREVIEW_MS + 3500 + 2500);
    await check('metadata after the window shows no preview', (await S.previews()).shows.length === 0, JSON.stringify(await S.previews()));
    await check('but the player still gets its Cast & more button', (await S.labels()).includes('Cast & more'), (await S.labels()).join());
    await h.close();

    // Slow or missing data never blocks playback.
    await S.open({ meta: stub(CAST.metas.none) });
    await page.waitForTimeout(2500);
    await check('metadata with no cast: no preview, no button, still playing',
      (await S.previews()).shows.length === 0 && !(await S.labels()).includes('Cast & more') && !(await S.paused()));
    await h.close();
    await S.saveJsCoverage();
    noPageErrors(S, check);
  });
}

function castPauseFlow(kind) {
  flow(`cast pause preview and controls through ${kind === 'mpv' ? 'libmpv' : 'the browser fallback'}`, async ({ check, cleanup }) => {
    const S = await castSession(kind, cleanup);
    const { page, h } = S;
    await S.open({ meta: FULL });
    await S.waitPreview();
    await S.previewGone();

    // ---- controls row ----
    await h.press('ArrowDown');
    await check('the controls row is Pause, Subtitles, Audio, Speed, Cast & more, Stats',
      JSON.stringify(await S.labels()) === JSON.stringify(['Pause', 'Subtitles', 'Audio', 'Speed', 'Cast & more', 'Stats']), (await S.labels()).join());
    for (let i = 0; i < 4; i++) await h.press('ArrowRight', 120);
    await check('Right four times from Pause lands on Cast & more', (await S.focus()).label === 'Cast & more', JSON.stringify(await S.focus()));
    await h.press('Escape', 300);
    await check('Back hides the controls', !(await S.rootHas('show-controls')));

    // ---- OK pauses, with the preview next to the controls ----
    await h.press('Enter', 700);
    await check('OK with the controls hidden pauses', await S.paused());
    await check('the pause preview shows together with the controls',
      (await S.previewOn()) && (await S.rootHas('show-controls')) && (await S.rootHas('show-cast-preview')));
    await check('Play is focused', (await S.focus()).label === 'Play', JSON.stringify(await S.focus()));
    await check('the pause preview has no Down hint', !(await S.snapshot()).hint);
    await page.waitForTimeout(7000);
    await check('it stays well past the auto-hide time while paused', (await S.previewOn()) && (await S.rootHas('show-controls')));
    await h.press('Enter', 800);
    await check('OK on Play resumes', !(await S.paused()));
    await check('the preview fades on resume and the controls stay', !(await S.previewOn()) && (await S.rootHas('show-controls')));
    await check('resuming does not start a second start preview', (await S.previews()).shows.length === 2);
    await h.press('Escape', 300);

    // ---- paused from the Play button with focus elsewhere ----
    await h.press('ArrowDown');
    for (let i = 0; i < 3; i++) await h.press('ArrowRight', 120);
    await check('focus is on Speed', (await S.focus()).label === 'Speed');
    await h.playerButton('Pause');
    await page.waitForTimeout(600);
    await check('pausing with the button shows the preview and keeps focus where it was',
      (await S.paused()) && (await S.previewOn()) && (await S.focus()).label === 'Speed', JSON.stringify(await S.focus()));
    await h.playerButton('Subtitles');
    await page.waitForTimeout(500);
    await check('opening a menu hides the preview', !(await S.previewOn()) && (await h.modalTitle()) === 'Subtitles');
    await h.closeModal();
    await h.playerButton('Play');
    await page.waitForTimeout(500);
    await check('resumed from the button', !(await S.paused()));
    await h.press('Escape', 300);

    // ---- a background pause is not a pause by the viewer ----
    const before = (await S.previews()).shows.length;
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(700);
    await check('a background pause shows the controls but not the preview',
      (await S.paused()) && (await S.rootHas('show-controls')) && !(await S.previewOn()) && (await S.previews()).shows.length === before);
    await h.playerButton('Play');
    await h.press('Escape', 300);

    // ---- Up and Down while playing ----
    await h.press('ArrowUp', 600);
    await check('Up while playing reveals the controls with Pause focused and no preview',
      (await S.rootHas('show-controls')) && (await S.focus()).label === 'Pause' && !(await S.previewOn()));
    await h.close();

    // ---- the pause preview follows the setting ----
    await S.setSettings({ castAuto: 'start' });
    await S.open({ meta: FULL });
    await S.previewGone();
    await h.press('Enter', 700);
    await check('start-only: pausing shows no preview', (await S.paused()) && !(await S.previewOn()));
    await h.close();
    await S.setSettings({ castAuto: 'manual' });
    await S.open({ meta: FULL });
    await page.waitForTimeout(800);
    await h.press('Enter', 700);
    await check('manual: neither start nor pause shows a preview', (await S.previews()).shows.length === 0 && !(await S.previewOn()));
    await check('manual: the Cast & more button is there', (await S.labels()).includes('Cast & more'));
    await h.close();
    await S.setSettings({ castAuto: 'pause' });
    await S.open({ meta: FULL });
    await page.waitForTimeout(800);
    await check('pause-only: no start preview', (await S.previews()).shows.length === 0);
    await h.press('Enter', 700);
    await check('pause-only: the pause preview shows', await S.previewOn());
    await h.close();
    await S.saveJsCoverage();
    noPageErrors(S, check);
  });
}

function castPanelFlow(kind) {
  flow(`cast panel walkthrough through ${kind === 'mpv' ? 'libmpv' : 'the browser fallback'}`, async ({ check, cleanup }) => {
    const S = await castSession(kind, cleanup, { settings: { castAuto: 'manual' } });
    const { page, h } = S;
    await S.open({ meta: FULL, streamTitle: STREAM_LINE });
    await resetCastRequests();

    // ---- open ----
    await S.openPanel();
    await page.waitForFunction(() => document.querySelectorAll('#player-root .cast-panel .cast-row').length >= 7, null, { timeout: 4000 }).catch(() => null);
    await page.waitForTimeout(500);
    let pn = await S.panel();
    await check('OK on Cast & more opens the panel', await S.rootHas('show-cast-panel'));
    if (!S.web) {
      await check('captions are sent beside the panel through mpv',
        (await page.evaluate(() => window.__fakeMpv.log)).some((l) => l[0] === 'set' && l[1] === 'sub-align-x' && l[2] === 'right'));
    }
    await check('the control overlays are hidden while it is open', pn.bottomOpacity === 0, JSON.stringify(pn.bottomOpacity));
    await check('the first actor is focused', (await S.focus()).name === 'Zephyra Quillon', JSON.stringify(await S.focus()));
    await check('title, tabs, Back hint and status are shown',
      pn.title === FULL.name && JSON.stringify(pn.tabs) === JSON.stringify(['cast', 'trivia', 'music', 'crew'])
      && pn.active === 'cast' && /Back to player/.test(pn.back) && /^Playing\s*·\s*\d+:\d\d/.test(pn.status), JSON.stringify(pn));
    await check('the cast is in billing order without duplicates, links added at the end',
      JSON.stringify(pn.rows) === JSON.stringify(['Zephyra Quillon', 'Orlo Brantwick', 'Mirabel Thistledown', 'Tobias Wrenfield',
        'Ysolde Marchbanks', CAST.longName, 'Perpetua Gulliver', 'Hobart Lindqvist']), JSON.stringify(pn.rows));
    await check('roles come from the add-on', pn.roles[0] === 'Captain Wren Ashdown' && pn.roles[1] === 'Dr. Piers Lowtide', JSON.stringify(pn.roles));
    await check('a very long name stays inside the panel', await page.evaluate(() => {
      const panel = document.querySelector('#player-root .cast-panel').getBoundingClientRect();
      return [...document.querySelectorAll('#player-root .cast-panel .cast-row')].every((r) => {
        const b = r.getBoundingClientRect();
        return b.right <= panel.right + 1 && b.left >= panel.left - 1;
      });
    }));
    await check('a broken photo falls back to initials', await page.evaluate(() => {
      const row = [...document.querySelectorAll('#player-root .cast-panel .cast-row')].find((r) => r.textContent.includes('Ysolde'));
      return !!row && row.textContent.includes('YM');
    }));
    await check('playback state is unchanged by opening it', !(await S.paused()));
    const t1 = toSeconds(pn.status.split('·')[1]);
    await page.waitForTimeout(2500);
    const t2 = toSeconds((await S.panel()).status.split('·')[1]);
    await check('the status time advances from the playback clock', t2 > t1, `${t1} -> ${t2}`);
    const reqs = (await castRequests()).length;
    await page.waitForTimeout(4000);
    await check('no network requests happen on clock ticks', (await castRequests()).length === reqs, `${reqs} -> ${(await castRequests()).length}`);
    await check('auto-hide is suspended while browsing', (await S.rootHas('show-cast-panel')) && (await page.locator('#player-root .cast-panel.open').count()) === 1);

    // ---- second actor, profile, credit, back ----
    await h.press('ArrowDown');
    await check('Down selects the second actor', (await S.focus()).name === 'Orlo Brantwick', JSON.stringify(await S.focus()));
    const rowTop = await page.evaluate(() => document.activeElement.getBoundingClientRect().top);
    await h.press('Enter', 500);
    pn = await S.panel();
    await check('OK opens the profile in place', pn.profile && pn.pf.name === 'Orlo Brantwick' && pn.pf.role.includes('Dr. Piers Lowtide')
      && pn.pf.bio.includes('fictional performer') && /Back to cast/.test(pn.back), JSON.stringify(pn));
    await check('"Also in" lists the other credits, not the current title, no duplicates',
      JSON.stringify(pn.cards) === JSON.stringify(['Hollow Kettle', 'Saltmarsh Signals', 'The Orchard Ledger']), JSON.stringify(pn.cards));
    await check('a credit shows its year and kind', pn.cardSubs[0] === '2016 · Film' && pn.cardSubs[1] === '2022 · Series', JSON.stringify(pn.cardSubs));
    for (let i = 0; i < 3 && !(await S.focus()).card; i++) await h.press('ArrowDown');
    const firstCard = (await S.focus()).card;
    await h.press('ArrowRight');
    const nextCard = (await S.focus()).card;
    await check('Right moves to another credit', !!firstCard && !!nextCard && firstCard !== nextCard, `${firstCard} -> ${nextCard}`);
    await h.press('Enter', 500);
    await check('OK on a credit launches nothing', (await h.playerOpen()) && (await S.panel()).profile
      && (await page.evaluate(() => document.querySelector('#player-root .pl-title')?.textContent)) === FULL.name
      && (await page.evaluate(() => window.__next)) === null && (await page.locator('.modal').count()) === 0);
    await h.press('Escape', 500);
    pn = await S.panel();
    const rowTopBack = await page.evaluate(() => document.activeElement.getBoundingClientRect().top);
    await check('Back returns to the cast list with the same actor focused', !pn.profile && (await S.focus()).name === 'Orlo Brantwick', JSON.stringify(await S.focus()));
    await check('and the same scroll position', Math.abs(rowTop - rowTopBack) < 3, `${rowTop} -> ${rowTopBack}`);
    await check('the panel is still open after backing out of a profile', await S.rootHas('show-cast-panel'));

    // ---- the tabs ----
    await h.press('ArrowUp');
    await h.press('ArrowUp');
    await check('Up twice reaches the tabs', (await S.focus()).tab === 'cast', JSON.stringify(await S.focus()));
    await h.press('ArrowRight', 300);
    await check('Right switches to Trivia at once', (await S.focus()).tab === 'trivia' && (await S.panel()).active === 'trivia');
    pn = await page.evaluate(() => [...document.querySelectorAll('#player-root .cast-panel .trivia-item')].map((i) => ({
      title: i.querySelector('.tv-title')?.textContent || '', text: i.querySelector('.tv-text')?.textContent || '',
      source: i.querySelector('.tv-source')?.textContent || '', spoiler: i.classList.contains('spoiler'),
    })));
    await check('trivia shows the facts with their sources', pn.length === 4 && pn[0].text.includes('lighthouse') && pn[0].source.includes('Made-up production notes')
      && pn[2].source.includes('Made-up newsletter'), JSON.stringify(pn));
    await check('a spoiler is marked as one until revealed', pn[1].spoiler && !pn[0].spoiler);
    await h.press('ArrowDown');
    for (let i = 0; i < 5 && !(await page.evaluate(() => document.activeElement.classList.contains('spoiler'))); i++) await h.press('ArrowDown');
    await check('Down enters the section and reaches the spoiler', await page.evaluate(() => document.activeElement.classList.contains('spoiler')));
    await h.press('Enter', 300);
    await check('OK reveals the spoiler', await page.evaluate(() => !!document.querySelector('#player-root .cast-panel .trivia-item.revealed')));
    await h.press('ArrowUp');
    for (let i = 0; i < 5 && !(await S.focus()).tab; i++) await h.press('ArrowUp');
    await h.press('ArrowRight', 300);
    await check('Right switches to Music', (await S.panel()).active === 'music');

    // Pause so the clock stands still, then seek: cues follow the clock.
    await h.press('MediaPlayPause', 500);
    await check('the play/pause media key works with the panel open', await S.paused());
    await check('the status says Paused', /^Paused/.test((await S.panel()).status));
    const music = () => page.evaluate(() => {
      const q = (s) => document.querySelector(`#player-root .cast-panel ${s}`)?.textContent.trim() || '';
      return {
        heading: q('.music-heading'), now: !!document.querySelector('#player-root .cast-panel .music-now'),
        title: q('.mn-title'), artist: q('.mn-artist'), elapsed: q('.mn-elapsed'), total: q('.mn-total'),
        earlier: [...document.querySelectorAll('#player-root .cast-panel .music-track .mt-title')].map((n) => n.textContent.trim()),
      };
    });
    const at = async (t) => { await S.seekTo(t); await page.waitForTimeout(350); return music(); };
    let m = await at(3);
    await check('inside a cue: Now playing with title, artist, elapsed and length',
      m.heading === 'Now playing' && m.now && m.title === 'Harbor Lamps' && m.artist === 'The Quiet Tide Ensemble'
      && toSeconds(m.elapsed) >= 0 && toSeconds(m.elapsed) <= 2 && toSeconds(m.total) === 4, JSON.stringify(m));
    m = await at(13);
    await check('after a forward seek the cue changes and earlier songs are listed', m.title === 'Low Water'
      && m.earlier.includes('Harbor Lamps') && m.earlier.includes('Salt and Static'), JSON.stringify(m));
    m = await at(3);
    await check('after a seek back the cue changes back and nothing earlier is listed', m.title === 'Harbor Lamps' && m.earlier.length === 0, JSON.stringify(m));
    m = await at(11);
    await check('between cues there is no Now playing', !m.now && m.heading !== 'Now playing', JSON.stringify(m));
    if (kind === 'mpv') {
      // The fake clock is exact: start is inclusive, end exclusive.
      const titles = [];
      for (const t of [1.99, 2, 5.99, 6, 9.99, 10, 11.99, 12, 19.99, 20]) titles.push([t, (await at(t)).title]);
      await check('cue boundaries: start inclusive, end exclusive', JSON.stringify(titles) === JSON.stringify([
        [1.99, ''], [2, 'Harbor Lamps'], [5.99, 'Harbor Lamps'], [6, 'Salt and Static'], [9.99, 'Salt and Static'], [10, ''],
        [11.99, ''], [12, 'Low Water'], [19.99, 'Low Water'], [20, ''],
      ]), JSON.stringify(titles));
    } else {
      m = await at(5.5);
      const a = m.title;
      m = await at(6.5);
      await check('adjacent cues hand over at their boundary', a === 'Harbor Lamps' && m.title === 'Salt and Static', `${a} -> ${m.title}`);
    }
    await at(3);
    await h.press('MediaPlayPause', 500);
    await check('the media key resumes', !(await S.paused()));
    const e1 = toSeconds((await music()).elapsed);
    await page.waitForTimeout(1600);
    const e2 = toSeconds((await music()).elapsed);
    await check('the elapsed time follows the playback clock', e2 > e1 || (await music()).title !== 'Harbor Lamps', `${e1} -> ${e2}`);

    await S.seekTo(8);
    await h.press('MediaPlayPause', 400);
    const p0 = await S.pos();
    // Not a key the browser driver can press: sent as the event the remote produces.
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'MediaFastForward', bubbles: true, cancelable: true })));
    await page.waitForTimeout(1200);
    await check('the fast-forward media key still scrubs with the panel open', (await S.pos()) > p0 + 8 && (await S.rootHas('show-cast-panel')), `${p0} -> ${await S.pos()}`);
    await h.press('MediaPlayPause', 300);
    await h.press('i', 400);
    await check('Info shows the stats while the panel is open', await S.visible('#player-root .stats-panel'));
    await h.press('i', 300);
    await check('and hides them again', !(await S.visible('#player-root .stats-panel')));

    // ---- crew ----
    await h.press('ArrowRight', 300);
    await check('Right switches to Crew', (await S.panel()).active === 'crew');
    const crew = await page.evaluate(() => [...document.querySelectorAll('#player-root .cast-panel .crew-row')]
      .map((r) => [r.querySelector('.cw-name').textContent.trim(), r.querySelector('.cw-job').textContent.trim()]));
    await check('crew lists the director first, then the others with their jobs', crew.length === 4 && crew[0][1] === 'Director'
      && crew[0][0] === 'Ignatius Peabody' && crew.some((c) => c[1] === 'Composer'), JSON.stringify(crew));
    await h.press('ArrowLeft', 300);
    await h.press('ArrowLeft', 300);
    await h.press('ArrowLeft', 300);
    await check('Left walks back to the Cast tab', (await S.panel()).active === 'cast');

    // ---- leaving ----
    await h.press('Escape', 500);
    await check('Back from the panel returns to the controls on Cast & more',
      !(await S.rootHas('show-cast-panel')) && (await S.rootHas('show-controls')) && (await S.focus()).label === 'Cast & more', JSON.stringify(await S.focus()));
    await check('the panel is closed and the controls are back', (await page.locator('#player-root .cast-panel.open').count()) === 0);
    await h.press('Escape', 400);
    await check('Back again hides the controls', !(await S.rootHas('show-controls')) && (await h.playerOpen()));
    await h.press('Escape', 400);
    await check('Back again exits the player', !(await h.playerOpen()));

    // ---- the panel opened while paused stays paused ----
    await S.open({ meta: FULL });
    await h.press('Enter', 400);
    await check('paused', await S.paused());
    await h.press('ArrowDown');
    await h.press('ArrowRight', 120);
    await h.press('ArrowRight', 120);
    await h.press('ArrowRight', 120);
    await h.press('ArrowRight', 120);
    await h.press('Enter', 600);
    await check('a panel opened while paused leaves playback paused and says so',
      (await S.paused()) && /^Paused/.test((await S.panel()).status), (await S.panel()).status);
    await h.close();

    // ---- a held Back unwinds one layer at a time ----
    await S.open({ meta: FULL });
    await S.openPanel();
    await h.press('ArrowDown');
    await h.press('Enter', 500);
    await check('profile open', (await S.panel()).profile);
    await S.holdKey('Escape');
    await check('a held Back leaves only the profile', !(await S.panel()).profile && (await S.rootHas('show-cast-panel')));
    await S.holdKey('Escape');
    await check('a held Back then leaves only the panel', !(await S.rootHas('show-cast-panel')) && (await S.rootHas('show-controls')) && (await h.playerOpen()),
      await page.evaluate(() => document.getElementById('player-root').className));
    await S.holdKey('Escape');
    await check('a held Back then hides only the controls', !(await S.rootHas('show-controls')) && (await h.playerOpen()));
    await h.close();
    await S.saveJsCoverage();
    noPageErrors(S, check);
  });
}

function castDegradeFlow(kind) {
  flow(`cast degradation through ${kind === 'mpv' ? 'libmpv' : 'the browser fallback'}`, async ({ check, cleanup }) => {
    const S = await castSession(kind, cleanup, { settings: { castAuto: 'start' } });
    const { page, h } = S;

    // ---- names only: the zero-configuration experience ----
    await S.open({ meta: CAST.metas.names });
    await S.waitPreview();
    await page.waitForTimeout(450);
    const snap = await S.snapshot();
    await check('names alone are enough for the preview', snap.heading === 'Cast' && snap.names.length === 4 && snap.names[0] === 'Zephyra Quillon', JSON.stringify(snap));
    await S.previewGone();
    await S.openPanel();
    let pn = await S.panel();
    await check('names only: no Trivia or Music tabs, Crew from director and writers',
      JSON.stringify(pn.tabs) === JSON.stringify(['cast', 'crew']), JSON.stringify(pn.tabs));
    await check('names only: five rows', pn.rows.length === 5, JSON.stringify(pn.rows));
    await h.press('ArrowDown');
    await h.press('Enter', 400);
    await check('names only: OK on a row opens nothing', !(await S.panel()).profile && (await S.focus()).name === 'Orlo Brantwick', JSON.stringify(await S.panel()));
    await h.press('ArrowUp');
    await h.press('ArrowUp');
    await h.press('ArrowRight', 300);
    const crew = await S.texts('#player-root .cast-panel .crew-row .cw-job');
    await check('names only: crew has the director and the writers', crew[0] === 'Director' && crew.filter((j) => j === 'Writer').length === 2, JSON.stringify(crew));
    await h.close();

    // ---- nothing usable: the original player ----
    await S.open({ meta: CAST.metas.none });
    await page.waitForTimeout(1200);
    await check('no cast: no preview', (await S.previews()).shows.length === 0 && !(await S.rootHas('show-cast-preview')));
    await h.press('ArrowDown');
    await check('no cast: no Cast & more button', JSON.stringify(await S.labels()) === JSON.stringify(['Pause', 'Subtitles', 'Audio', 'Speed', 'Stats']), (await S.labels()).join());
    for (let i = 0; i < 4; i++) await h.press('ArrowRight', 120);
    await check('no cast: Right four times lands on Stats', (await S.focus()).label === 'Stats');
    await h.close();

    // ---- tabs switched off ----
    await S.setSettings({ castAuto: 'start', castTrivia: false, castMusic: false, castCrew: false });
    await S.open({ meta: FULL });
    await S.openPanel();
    await page.waitForTimeout(400);
    pn = await S.panel();
    await check('tabs switched off in the settings are absent', pn.tabs.every((t) => t === 'cast'), JSON.stringify(pn.tabs));
    await h.close();
    await S.setSettings({ castAuto: 'start', castTrivia: false, castCrew: false });
    await S.open({ meta: FULL });
    await S.openPanel();
    await page.waitForTimeout(400);
    await check('only Music left: Cast and Music tabs', JSON.stringify((await S.panel()).tabs) === JSON.stringify(['cast', 'music']), JSON.stringify((await S.panel()).tabs));
    await h.close();
    await S.setSettings({ castAuto: 'start' });

    // ---- failing, broken and wrong-shaped answers ----
    let mode = 'pass';
    await page.route('**/castinfo/**', async (route) => {
      if (mode === 'fail') return route.fulfill({ status: 500, headers: { 'Access-Control-Allow-Origin': '*' }, body: 'boom' });
      if (mode === 'malformed') return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: '{"castinfo": {"cast": [' });
      if (mode === 'garbage') return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ castinfo: { cast: 'nobody', crew: 7, trivia: { a: 1 }, music: [] } }) });
      return route.continue();
    });
    for (mode of ['fail', 'malformed', 'garbage']) {
      await h.clearToasts();
      await S.open({ meta: { ...FULL, id: `mock:cast-${mode}` } });
      await S.waitPreview();
      await page.waitForTimeout(450);
      const names = (await S.snapshot()).names;
      await S.previewGone();
      await S.openPanel();
      await page.waitForTimeout(400);
      pn = await S.panel();
      await check(`castinfo ${mode}: the cast from the metadata is still shown`, names[0] === 'Zephyra Quillon' && pn.rows.length === 8 && pn.tabs.includes('cast'), JSON.stringify(pn));
      await check(`castinfo ${mode}: no trivia or music tabs, no complaint`,
        !pn.tabs.includes('trivia') && !pn.tabs.includes('music') && (await h.toasts()).length === 0, JSON.stringify([pn.tabs, await h.toasts()]));
      await h.close();
    }
    mode = 'pass';

    // ---- music that is not verified for this cut or this title ----
    for (const [label, meta] of [['another cut', CAST.metas.edition], ['another title', CAST.metas.wrongId]]) {
      await S.open({ meta });
      await S.openPanel();
      await page.waitForTimeout(400);
      await h.press('ArrowUp');
      await h.press('ArrowUp');
      for (let i = 0; i < 4 && (await S.focus()).tab !== 'music'; i++) await h.press('ArrowRight', 250);
      await S.seekTo(3);
      await page.waitForTimeout(400);
      const m = await page.evaluate(() => ({
        heading: document.querySelector('#player-root .cast-panel .music-heading')?.textContent.trim(),
        now: !!document.querySelector('#player-root .cast-panel .music-now'),
        tracks: [...document.querySelectorAll('#player-root .cast-panel .music-track .mt-title')].map((n) => n.textContent.trim()),
      }));
      await check(`music for ${label} is an untimed Soundtrack`, m.heading === 'Soundtrack' && !m.now
        && m.tracks.length === 3 && m.tracks[0] === 'Harbor Lamps', JSON.stringify(m));
      await h.close();
    }
    await S.saveJsCoverage();
    noPageErrors(S, check);
  });
}

function castEpisodesFlow(kind) {
  flow(`cast for episodes and clean-up through ${kind === 'mpv' ? 'libmpv' : 'the browser fallback'}`, async ({ check, cleanup }) => {
    const S = await castSession(kind, cleanup);
    const { page, h } = S;
    const series = CAST.metas.series;
    const ep = (n, next) => ({
      meta: series, videoId: `mock:cast-series:1:${n}`, videoLabel: `S01E0${n}`,
      ...(next ? { nextVideo: { id: `mock:cast-series:1:${n + 1}` } } : {}),
    });

    await S.open(ep(1, true));
    await S.waitPreview();
    await page.waitForTimeout(1100);
    let snap = await S.snapshot();
    await check('an episode with its own cast is titled Episode cast', snap.heading === 'Episode cast', JSON.stringify(snap));
    await check('the preview shows the series title and the episode label', snap.title === 'Lantern Station' && snap.sub.includes('S01E01'), JSON.stringify(snap));
    await S.previewGone();
    await h.press('ArrowDown');
    await check('Next episode is the last button',
      JSON.stringify(await S.labels()) === JSON.stringify(['Pause', 'Subtitles', 'Audio', 'Speed', 'Cast & more', 'Stats', 'Next episode']), (await S.labels()).join());
    for (let i = 0; i < 4; i++) await h.press('ArrowRight', 120);
    await h.press('Enter', 500);
    await page.waitForTimeout(400);
    let pn = await S.panel();
    await check('the panel names the series and the episode', pn.title === 'Lantern Station' && pn.sub.includes('S01E01'), JSON.stringify(pn));
    await check('the episode cast adds the episode\'s guest', pn.rows.includes('Guest Pilar Oakes') && pn.rows.includes('Mirabel Thistledown'), JSON.stringify(pn.rows));
    await check('episode music has a tab', pn.tabs.includes('music'), JSON.stringify(pn.tabs));
    await h.press('Escape', 400);
    await h.playerButton('Next episode');
    await check('Next episode hands the following episode on and closes the player',
      (await page.evaluate(() => window.__next?.id)) === 'mock:cast-series:1:2' && !(await h.playerOpen()));
    await check('nothing of the episode is left behind', await page.evaluate(() => !document.querySelector('.cast-panel, .cast-preview')));

    await S.open(ep(2, false));
    await S.waitPreview();
    await page.waitForTimeout(1100);
    snap = await S.snapshot();
    await check('the next episode gets a fresh preview', (await S.previews()).shows.length === 1 && snap.on, JSON.stringify(snap));
    await check('an episode without its own cast falls back to the Series cast', snap.heading === 'Series cast' && snap.sub.includes('S01E02'), JSON.stringify(snap));
    await S.previewGone();
    await S.openPanel();
    await page.waitForTimeout(400);
    pn = await S.panel();
    await check('the new episode starts with a fresh panel: no guest, no music of the last one',
      !pn.rows.includes('Guest Pilar Oakes') && !pn.tabs.includes('music') && pn.active === 'cast' && !pn.profile, JSON.stringify(pn));
    await check('the show\'s crew from the metadata is there', pn.tabs.includes('crew'));
    await h.close();

    // end of file hands over to the next episode the same way
    await S.open(ep(1, true));
    await S.waitPreview();
    await S.previewGone();
    await S.openPanel();
    await S.endOfFile();
    await page.waitForFunction(() => document.getElementById('player-root').classList.contains('hidden'), null, { timeout: 5000 });
    await check('the end of an episode with its panel open continues with the next one',
      (await page.evaluate(() => window.__next?.id)) === 'mock:cast-series:1:2');
    await S.open(ep(2, false));
    await S.waitPreview();
    await check('and the next episode\'s preview timer is fresh', (await S.previews()).shows.length === 1);
    await h.close();

    // ---- clean-up: close, error and end of file with the panel (or a profile) open ----
    const underlying = async () => {
      const first = await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120));
      let moved = false;
      for (const k of ['ArrowRight', 'ArrowDown', 'ArrowLeft']) {
        await h.press(k, 250);
        if ((await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120))) !== first) moved = true;
      }
      return moved;
    };
    const closedClean = async (label) => {
      await check(`${label}: no cast element is left in the DOM`, await page.evaluate(() => !document.querySelector('.cast-panel, .cast-preview')));
      await check(`${label}: no extra scope on the navigation stack`, (await S.scopeDepth()) === 0, String(await S.scopeDepth()));
      await check(`${label}: arrow keys move the focus on the underlying screen`, await underlying());
    };
    const withProfile = async () => {
      await S.open({ meta: FULL });
      await S.waitPreview();
      await S.previewGone();
      await S.openPanel();
      await page.waitForTimeout(300);
      await h.press('ArrowDown');
      await h.press('Enter', 400);
    };
    await withProfile();
    await check('a profile is open', (await S.panel()).profile);
    await h.close();
    await closedClean('closing the player with a profile open');

    await withProfile();
    await h.clearToasts();
    await S.fileError();
    await page.waitForFunction(() => document.getElementById('player-root').classList.contains('hidden'), null, { timeout: 5000 });
    await check('a playback error with the panel open is reported and closes the player', (await h.toasts()).includes('This stream could not be played'), (await h.toasts()).join());
    await closedClean('a playback error');

    await S.open({ meta: FULL });
    await S.waitPreview();
    await S.previewGone();
    await S.openPanel();
    await S.endOfFile();
    await page.waitForFunction(() => document.getElementById('player-root').classList.contains('hidden'), null, { timeout: 5000 });
    await closedClean('end of file');

    await S.saveJsCoverage();
    noPageErrors(S, check);
  });
}

for (const kind of ['mpv', 'web']) {
  castStartFlow(kind);
  castLateFlow(kind);
  castPauseFlow(kind);
  castPanelFlow(kind);
  castDegradeFlow(kind);
  castEpisodesFlow(kind);
}
