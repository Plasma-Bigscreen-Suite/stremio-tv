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

async function seed(page) {
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [manifest, mockAddon.BASE]);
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
