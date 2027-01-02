// Regression test for "video plays behind the stream dialogs" (native libmpv
// path, simulated in headless Chromium with test/lib/fake-native-shell.js):
//   - slow stream addon (like AIOStreams) + impatient double OK press
//   - nothing may stay drawn over the video once playback starts
//   - inline spinner must spin in place
//   npm run test:component     (SHOTS=1 for screenshots)

const path = require('path');
const fs = require('fs');
const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');
const installFakeNativeShell = require('../lib/fake-native-shell.js');

const UI_PORT = 8098;
const STREAM_DELAY_MS = 1500;
const SHOT_DIR = process.env.SHOT_DIR || path.join(__dirname, '..', 'shots');

flow('native player flow against a fake shell', async ({ check, cleanup }) => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const { page, pageErrors, saveJsCoverage, url } = await openUi({
    uiPort: UI_PORT,
    addonOptions: { streamDelayMs: STREAM_DELAY_MS },
    cleanup,
  });
  const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') }); };
  const press = async (k, wait = 120) => { await page.keyboard.press(k); await page.waitForTimeout(wait); };
  const modalCount = () => page.locator('.modal-backdrop').count();
  const modalText = () => page.evaluate(() => document.getElementById('modal-root').textContent);
  const playerOpen = () => page.evaluate(() => !document.getElementById('player-root').classList.contains('hidden'));
  const loadfiles = () => page.evaluate(() => window.__fakeMpv.log.filter((l) => l[1] === 'loadfile').length);

  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(installFakeNativeShell);
  await page.addInitScript(([m, base]) => {
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
  }, [manifest, mockAddon.BASE]);

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  await page.evaluate(() => window.stremioTV.router.push('detail', { type: 'movie', id: 'mock:movie1' }));
  await page.waitForSelector('.detail-title');
  await page.waitForTimeout(300);
  await check('Play is focused on the detail page', await page.evaluate(() => document.activeElement.textContent.includes('Play')));

  // ---- impatient remote: OK, nothing seems to happen, OK again ----
  await press('Enter', 300);
  await check('"Finding streams" dialog shows', (await modalText()).includes('Finding streams'));
  const focusInDialog = await page.evaluate(() => !!document.activeElement.closest('#modal-root'));
  await check('focus moves into the loading dialog (not left on Play behind it)', focusInDialog);
  await shot('n1-finding-streams');

  // inline spinner must rotate in place, not slide up-left
  const drift = await page.evaluate(() => {
    const sp = document.querySelector('.spinner-inline');
    if (!sp) return null;
    const m = new DOMMatrix(getComputedStyle(sp).transform);
    return Math.abs(m.m41) + Math.abs(m.m42);
  });
  await check('loading spinner spins in place (no translate drift)', drift !== null && drift < 0.5, `drift=${drift}`);

  await press('Enter', 300);
  await check('second OK does not start a second search', (await modalCount()) === 1, `${await modalCount()} dialogs`);

  // ---- streams arrive; pick the first ----
  await page.waitForFunction(() => document.querySelectorAll('#modal-root .list-item').length > 0, null, { timeout: 10000 });
  await page.waitForTimeout(STREAM_DELAY_MS + 300); // give any duplicate search time to land
  await check('exactly one dialog (the stream list) is open', (await modalCount()) === 1, `${await modalCount()} dialogs`);
  await check('first stream is focused', await page.evaluate(() => !!document.activeElement.closest('#modal-root .list-item')));
  await shot('n2-streams');
  await press('Enter', 200);

  // ---- playing: nothing may cover the video ----
  await page.waitForTimeout(STREAM_DELAY_MS + 800);
  await check('player is open', await playerOpen());
  await check('no dialog is drawn over the video', (await modalCount()) === 0, (await modalText()).slice(0, 60));
  await check('mpv loaded the file exactly once', (await loadfiles()) === 1, `${await loadfiles()} loadfile calls`);
  await check('page is see-through for mpv', await page.evaluate(() => document.documentElement.classList.contains('native-video-playing')));
  const t = await page.evaluate(() => window.__fakeMpv.state.time);
  await check('playback is progressing', t > 0.5, `t=${t}`);
  await shot('n3-playing');

  // ---- remote keys reach the player, not a hidden dialog ----
  const aidSets = () => page.evaluate(() => window.__fakeMpv.log.filter((l) => l[0] === 'set' && l[1] === 'aid').map((l) => l[2]));
  await press('Enter', 200);
  await check('OK pauses mpv', await page.evaluate(() => window.__fakeMpv.state.pause === true));
  await check('passthrough via PipeWire: audio let go while paused (no loop)', (await aidSets()).at(-1) === 'no', (await aidSets()).join(','));
  await press('Enter', 200);
  await check('OK resumes mpv', await page.evaluate(() => window.__fakeMpv.state.pause === false));
  await check('and the audio track comes back', (await aidSets()).at(-1) === '1', (await aidSets()).join(','));
  const stall = async (ms) => {
    await page.evaluate(() => window.__fakeMpv.emit('paused-for-cache', true));
    await page.waitForTimeout(ms);
    const during = (await aidSets()).length;
    await page.evaluate(() => window.__fakeMpv.emit('paused-for-cache', false));
    await page.waitForTimeout(100);
    return during;
  };
  const before = (await aidSets()).length;
  await check('a short buffering stall keeps the audio open', (await stall(1000)) === before && (await aidSets()).length === before, (await aidSets()).join(','));
  await check('a long stall lets it go', (await stall(2500)) === before + 1, (await aidSets()).join(','));
  await check('and takes it back when playback resumes', (await aidSets()).slice(before).join(',') === 'no,1', (await aidSets()).join(','));

  // ---- stats for nerds: Info key toggles a panel that names the bottleneck ----
  const tBefore = await page.evaluate(() => window.__fakeMpv.state.time);
  await page.evaluate(() => { window.__fakeMpv.state.slow = true; });
  await press('i', 2300);
  const tAfter = await page.evaluate(() => window.__fakeMpv.state.time);
  await check('video keeps playing under the stats panel', tAfter - tBefore > 1.5 && !(await page.evaluate(() => window.__fakeMpv.state.pause)), `${tBefore} -> ${tAfter}`);
  await check('the panel never takes focus or input', await page.evaluate(() => {
    const p = document.querySelector('.stats-panel');
    return getComputedStyle(p).pointerEvents === 'none' && !p.contains(document.activeElement);
  }));
  const stats = await page.evaluate(() => {
    const p = document.querySelector('.stats-panel');
    return p && !p.classList.contains('hidden') ? p.textContent : '';
  });
  await check('Info key opens Stats for nerds', stats.includes('Stats for nerds'));
  await check('stats show the decoder path', stats.includes('Software — CPU'), stats.slice(0, 200));
  await check('stats blame the CPU decoder', /software decoding HEVC 3840×2160 on the CPU/.test(stats));
  await check('stats blame the slow network', /downloading at 20\.0 Mbps, the stream needs 40\.6 Mbps/.test(stats));
  await shot('n3b-stats');
  const resolutionRow = () => page.evaluate(() => [...document.querySelectorAll('.stats-row')]
    .find((r) => r.textContent.startsWith('Resolution'))?.textContent || '');
  await check('stats without a word from the shell only name HDR', /3840×2160@23\.976 HDR$/.test(await resolutionRow()), await resolutionRow());
  const saysOfRange = async (video, want) => {
    await page.evaluate((v) => { window.__fakeMpv.state.video = v; }, video);
    for (let i = 0; i < 15 && !(await resolutionRow()).includes(want); i++) await page.waitForTimeout(200);
    return (await resolutionRow()).includes(want);
  };
  await check('stats name the HDR output', await saysOfRange({ range: 'HDR10', path: 'hdr-surface', fallback: '',
    surface: { depth: 10, transfer: 'pq', primaries: 'bt.2020', maxLuminance: 800, maxCll: 800 } },
  'HDR10 as HDR (10-bit PQ bt.2020 800 nits, CLL 800)'), await resolutionRow());
  await check('stats name Dolby Vision profile 5 as HDR', await saysOfRange({ range: 'DV P5', path: 'hdr-surface', fallback: '',
    surface: { renderer: 'gpu-next', depth: 10, transfer: 'pq', primaries: 'bt.2020', maxLuminance: 1001, maxCll: 0 } },
  'DV P5 as HDR (10-bit PQ bt.2020 1001 nits)'), await resolutionRow());
  await check('stats say why an HDR title is shown as SDR', await saysOfRange({ range: 'DV P5', path: 'embedded',
    fallback: 'Dolby Vision profile 5 is not supported in HDR', surface: {} },
  'DV P5 as SDR (Dolby Vision profile 5 is not supported in HDR)'), await resolutionRow());
  await page.evaluate(() => { window.__fakeMpv.state.video = undefined; });
  await press('Enter', 200);
  await check('OK still pauses with the panel open', await page.evaluate(() => window.__fakeMpv.state.pause === true));
  await press('Enter', 200);
  await check('and resumes', await page.evaluate(() => window.__fakeMpv.state.pause === false));
  await press('i', 200);
  await page.evaluate(() => { window.__fakeMpv.state.slow = false; });
  await check('Info key closes Stats for nerds', await page.evaluate(() => document.querySelector('.stats-panel').classList.contains('hidden')));

  // ---- a stream the connection can never keep up with ----
  await page.evaluate(() => { window.__fakeMpv.state.slow = true; });
  await page.waitForFunction(() => document.getElementById('modal-root').textContent.includes('too big'), null, { timeout: 20000 })
    .catch(() => {});
  const offer = await modalText();
  await check('a hopeless stream offers a smaller one', offer.includes('too big for your connection'), offer.slice(0, 120));
  await check('with the numbers', /gives 20\.0 Mbps; this stream needs 40\.6 Mbps/.test(offer) && /under about [\d.]+ GB/.test(offer), offer.slice(0, 300));
  await page.evaluate(() => { window.__fakeMpv.state.slow = false; });
  const switchAt = await page.evaluate(() => window.__fakeMpv.state.time);
  await check('"Find a smaller stream" is focused', await page.evaluate(() => document.activeElement.textContent.includes('Find a smaller stream')));
  await press('Enter', 300);
  await check('it closes the player', !(await playerOpen()));
  await page.waitForFunction(() => document.querySelectorAll('#modal-root .list-item').length > 0, null, { timeout: 10000 });
  const hint = await page.evaluate(() => document.querySelector('#modal-root .modal-hint')?.textContent || '');
  await check('the stream list says what size fits', /plays files up to about [\d.]+ GB/.test(hint), hint);
  await shot('n3c-smaller-stream');
  await press('Enter', 200);
  await page.waitForTimeout(800);
  await check('the new stream plays', await playerOpen());
  const resumed = await page.evaluate(() => window.__fakeMpv.log.filter((l) => l[1] === 'seek').at(-1));
  await check('from where you were', !!resumed && Math.abs(Number(resumed[2]) - switchAt) < 2, JSON.stringify(resumed));

  // ---- a stream that is slow at its source: the connection has done better ----
  // The addon now lists a second copy of the stream; the one playing is the first.
  const isStreams = (u) => u.pathname.startsWith('/stream/');
  await page.route(isStreams, (route) => route.fulfill({
    contentType: 'application/json',
    headers: { 'Access-Control-Allow-Origin': '*' },
    body: JSON.stringify({ streams: [
      { name: 'Mock HD', title: 'Sample stream 720p', url: `${mockAddon.BASE}/sample.webm` },
      { name: 'Mock Mirror', title: 'The same file from elsewhere', url: `${mockAddon.BASE}/sample.webm?mirror` },
    ] }),
  }));
  await page.evaluate(() => {
    localStorage.setItem('stv.connection', JSON.stringify({ bps: 100e6, at: Date.now() }));
    window.__fakeMpv.state.slow = true;
  });
  await page.waitForFunction(() => document.getElementById('modal-root').textContent.includes('This stream is slow'), null, { timeout: 20000 })
    .catch(() => {});
  const slowOffer = await modalText();
  await check('a stream slower than the connection is called slow, not too big',
    slowOffer.includes('This stream is slow') && !slowOffer.includes('too big'), slowOffer.slice(0, 120));
  await check('it names the source, with the numbers',
    /arrives at 20\.0 Mbps and needs 40\.6 Mbps\. Your connection has reached 100\.0 Mbps, so it is the stream's source that is slow/.test(slowOffer), slowOffer.slice(0, 300));
  await page.evaluate(() => { window.__fakeMpv.state.slow = false; });
  await check('"Pick another stream" is focused', await page.evaluate(() => document.activeElement.textContent.includes('Pick another stream')));
  await shot('n3d-slow-stream');
  await press('Enter', 300);
  await check('it closes the player too', !(await playerOpen()));
  await page.waitForFunction(() => document.querySelectorAll('#modal-root .list-item').length > 0, null, { timeout: 10000 });
  const slowList = await page.evaluate(() => ({
    hint: document.querySelector('#modal-root .modal-hint')?.textContent || '',
    items: [...document.querySelectorAll('#modal-root .list-item')].map((i) => i.textContent),
    focused: document.activeElement.textContent,
  }));
  await check('the stream list says the source was slow', slowList.hint.includes('slow at its source, not because of your connection'), slowList.hint);
  await check('the slow stream is marked, the other is not',
    slowList.items.length === 2 && slowList.items[0].includes('This one was slow just now') && !slowList.items[1].includes('slow'), JSON.stringify(slowList.items));
  await check('the list opens on the other stream', slowList.focused.includes('Mock Mirror'), slowList.focused);
  await shot('n3e-another-stream');
  await press('Enter', 200);
  await page.waitForTimeout(800);
  const mirror = await page.evaluate(() => window.__fakeMpv.log.filter((l) => l[1] === 'loadfile').at(-1));
  await check('the other stream plays', (await playerOpen()) && String(mirror?.[2]).endsWith('?mirror'), JSON.stringify(mirror));
  await page.unroute(isStreams);
  await page.evaluate(() => localStorage.removeItem('stv.connection'));

  // ---- Back during the search cancels it cleanly ----
  await press('Escape', 400);
  await check('one Back press exits the player', !(await playerOpen()));
  await check('mpv stopped', await page.evaluate(() => window.__fakeMpv.state.file === ''));
  await check('page is opaque again', await page.evaluate(() => !document.documentElement.classList.contains('native-video-playing')));
  await page.waitForSelector('.detail-title', { timeout: 5000 });
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.library') || '{}')['movie:mock:movie1']);
  await check('watch progress saved from mpv', !!saved && saved.time > 1, saved ? `t=${saved.time}` : 'none');
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('.screen:not(.hidden) .btn')].find((x) => x.textContent.includes('Play'));
    b.focus();
  });
  await press('Enter', 300);
  await press('Escape', 200);
  await check('Back closes the loading dialog', (await modalCount()) === 0);
  await page.waitForTimeout(STREAM_DELAY_MS + 500);
  await check('cancelled search does not pop up a stream list later', (await modalCount()) === 0, `${await modalCount()} dialogs`);
  await check('focus is back on the page', await page.evaluate(() => !!document.activeElement.closest('#screens')));

  // ---- OK on the Cancel button also cancels ----
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('.screen:not(.hidden) .btn')].find((x) => x.textContent.includes('Play'));
    b.focus();
  });
  await press('Enter', 300);
  await press('ArrowDown', 150);
  await check('one arrow press reaches the Cancel button',
    await page.evaluate(() => document.activeElement.textContent.includes('Cancel')));
  await press('Enter', 200);
  await page.waitForTimeout(STREAM_DELAY_MS + 500);
  await check('Cancel closes the search for good', (await modalCount()) === 0);

  await updateChecks();
  await homeAssistantChecks();
  await passthroughPauseChecks();
  await hdrChecks();
  await dolbyVisionChecks();

  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));
  await saveJsCoverage();
  return;

  // ---- Home Assistant: Settings by remote alone, publishing, commands ----
  async function homeAssistantChecks() {
    const fakeHA = (expr) => page.evaluate(`(() => { const ha = window.__fakeHA; return ${expr}; })()`);
    const focused = (attr) => page.evaluate((a) => document.activeElement?.getAttribute(a), attr);
    const subOf = (which) => page.evaluate((w) => document.querySelector(`[data-ha="${w}"] .li-sub`)?.textContent || '', which);
    const lastConfigured = () => fakeHA('ha.configured[ha.configured.length - 1]');
    const lastPublished = () => fakeHA('ha.published[ha.published.length - 1]');
    // Arrow keys until `done()` holds (at most `max` presses).
    const pressUntil = async (k, done, max = 15) => {
      for (let i = 0; i < max; i++) {
        if (await done()) return true;
        await press(k, 100);
      }
      return done();
    };
    // Type on the on-screen keyboard with arrows + OK only, then Done.
    const oskKey = async (label) => {
      for (let i = 0; i < 40; i++) {
        const d = await page.evaluate((l) => {
          const target = [...document.querySelectorAll('#modal-root .osk-key')].find((k) => k.textContent === l);
          if (!target) return { missing: true };
          if (document.activeElement === target) return { here: true };
          const a = document.activeElement.getBoundingClientRect();
          const b = target.getBoundingClientRect();
          return { dx: b.left + b.width / 2 - (a.left + a.width / 2), dy: b.top + b.height / 2 - (a.top + a.height / 2) };
        }, label);
        if (d.missing) throw new Error(`no on-screen key "${label}"`);
        if (d.here) { await press('Enter', 60); return; }
        if (Math.abs(d.dy) > 10) await press(d.dy > 0 ? 'ArrowDown' : 'ArrowUp', 30);
        else await press(d.dx > 0 ? 'ArrowRight' : 'ArrowLeft', 30);
      }
      throw new Error(`could not reach on-screen key "${label}"`);
    };
    const oskType = async (text, { clear = false } = {}) => {
      if (clear) await oskKey('Clear');
      for (const ch of text) await oskKey(ch);
      await oskKey('Done');
      await page.waitForTimeout(200);
    };
    const toItem = async (which) => {
      const ok = await pressUntil('ArrowDown', async () => (await focused('data-ha')) === which)
        || await pressUntil('ArrowUp', async () => (await focused('data-ha')) === which);
      if (!ok) throw new Error(`could not reach the "${which}" item`);
    };

    await check('HA: boot configures the link as off', (await fakeHA('ha.configured[0]'))?.enabled === false);
    await check('HA: boot reports idle', (await fakeHA('ha.published[0]'))?.state === 'idle');

    // Into Settings from the detail page: Left into the rail, down to Settings.
    await pressUntil('ArrowLeft', () => page.evaluate(() => !!document.activeElement.closest('#sidebar')), 10);
    await pressUntil('ArrowDown', async () => (await page.evaluate(() => document.activeElement.dataset.screen)) === 'settings', 10);
    await press('Enter', 400);
    const haItem = () => page.evaluate(() => document.querySelector('[data-setting="home-assistant"]')?.textContent || '');
    await check('HA: Settings lists Home Assistant', (await haItem()).includes('Home Assistant'));
    await check('HA: the item says what is sent, and that it is off', /Off.*sends what you watch.*your own MQTT broker/.test(await haItem()), await haItem());
    await pressUntil('ArrowDown', async () => (await focused('data-setting')) === 'home-assistant');
    await check('HA: reachable with arrow keys', (await focused('data-setting')) === 'home-assistant');
    await press('Enter', 400);
    await check('HA: screen opens on the on/off item', (await focused('data-ha')) === 'toggle');
    await shot('ha-1-screen');

    // Enter manually: four keyboard prompts, then the connection test.
    await toItem('manual');
    await press('Enter', 300);
    await check('HA: manual entry asks for the broker address', (await modalText()).includes('Broker address'));
    await oskType('broker.test');
    await check('HA: then the port, pre-filled with 1883', (await modalText()).includes('port')
      && (await page.evaluate(() => document.querySelector('#modal-root .osk-display').textContent)).includes('1883'));
    await oskType('');
    await check('HA: then the username', (await modalText()).includes('username'));
    await oskType('stremio');
    await check('HA: then the password', (await modalText()).includes('password'));
    await oskType('secret');
    await page.waitForTimeout(400);
    const cfg = await lastConfigured();
    await check('HA: manual entry configures the link',
      cfg && cfg.enabled && cfg.host === 'broker.test' && cfg.port === 1883 && cfg.username === 'stremio'
        && cfg.password === 'secret' && cfg.box === 'living_room', JSON.stringify(cfg));
    await check('HA: and ends in a connection test', (await fakeHA('ha.tests.length')) === 1 && (await subOf('test')).includes('Connected'), await subOf('test'));
    await check('HA: live status shows Connected', (await subOf('toggle')).includes('Connected to broker.test:1883'), await subOf('toggle'));
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings')));
    await check('HA: settings stored', stored.haEnabled === true && stored.haHost === 'broker.test' && stored.haPassword === 'secret');
    await shot('ha-2-connected');

    // One field on its own: a wrong password shows the broker's error.
    await toItem('password');
    await press('Enter', 300);
    await oskType('nope', { clear: true });
    await page.waitForTimeout(200);
    await check('HA: password changed alone', (await lastConfigured()).password === 'nope');
    await check('HA: the broker error shows', (await subOf('toggle')).includes('Not authorised'), await subOf('toggle'));
    await toItem('test');
    await press('Enter', 400);
    await check('HA: Test connection shows the error', (await subOf('test')).includes('Not authorised'), await subOf('test'));
    await toItem('box');
    await press('Enter', 300);
    await oskType('den', { clear: true });
    await check('HA: box name editable', (await lastConfigured()).box === 'den' && (await subOf('box')).includes('stremio_tv/den/'), await subOf('box'));
    await press('Enter', 300);
    await oskType('living_room', { clear: true });

    // Set up with phone: QR + link; the phone's login fills the same fields.
    await toItem('phone');
    await press('Enter', 400);
    await check('HA: phone setup shows a QR code', await page.evaluate(() => !!document.querySelector('#modal-root img.ha-qr')?.src.startsWith('data:image/png')));
    await check('HA: and the same link in text', (await modalText()).includes('http://192.168.1.50:8765/setup?code=4F7K9Q'));
    await check('HA: the setup page is running', await fakeHA('ha.setup.open'));
    await check('HA: focus is on the dialog button', await page.evaluate(() => !!document.activeElement.closest('#modal-root')));
    await shot('ha-3-phone');
    await page.evaluate(() => window.__fakeHA.phone({ phase: 'testing' }));
    await page.waitForTimeout(100);
    await check('HA: TV shows the test running', (await modalText()).includes('Testing'));
    await page.evaluate(() => window.__fakeHA.phone({ phase: 'done', ok: false, error: 'Not authorised: check the username and password' }));
    await page.waitForTimeout(100);
    await check('HA: TV shows the phone attempt failing', (await modalText()).includes('Not authorised'));
    await page.evaluate(() => window.__fakeHA.phone({
      phase: 'done', ok: true, error: '', settings: { host: '10.0.0.2', port: 1884, username: 'phone', password: 'secret' },
    }));
    await page.waitForTimeout(300);
    await check('HA: TV shows Connected', (await modalText()).includes('Connected'));
    const phoneCfg = await lastConfigured();
    await check('HA: phone login configures the link', phoneCfg.host === '10.0.0.2' && phoneCfg.port === 1884
      && phoneCfg.username === 'phone' && phoneCfg.enabled, JSON.stringify(phoneCfg));
    await check('HA: and fills the same fields', (await subOf('host')) === '10.0.0.2' && (await subOf('port')) === '1884');
    await press('Enter', 300);
    await check('HA: Done closes the dialog', (await modalCount()) === 0);
    await check('HA: closing stops the setup page', (await fakeHA('ha.setup.open')) === false);

    // Off and on again.
    await toItem('toggle');
    await press('Enter', 200);
    await check('HA: turning off disconnects', (await lastConfigured()).enabled === false);
    await check('HA: shows Off', (await page.evaluate(() => document.querySelector('.toggle-pill').textContent)) === 'Off');
    await press('Enter', 200);
    await check('HA: turning on reconnects', (await lastConfigured()).enabled === true);
    await page.waitForTimeout(200);

    // ---- playback publishes; commands from HA drive the player ----
    await page.route((u) => u.pathname.includes('/meta/movie/') && u.pathname.includes('movie1'), async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.meta.imdb_id = 'tt0063350';
      body.meta.poster = 'https://images.metahub.space/poster/medium/tt0063350/img';
      await route.fulfill({ response: res, json: body });
    });
    await page.route('https://images.metahub.space/**', (route) => route.fulfill({ status: 404 }));
    await page.evaluate(() => window.stremioTV.router.push('detail', { type: 'movie', id: 'mock:movie1' }));
    await page.waitForSelector('.detail-title');
    await page.waitForTimeout(300);
    await page.evaluate(() => [...document.querySelectorAll('.screen:not(.hidden) .btn')].find((x) => /Play|Resume/.test(x.textContent)).focus());
    await press('Enter', 300);
    // Resume goes straight back into the stream used before; Play asks.
    await page.waitForFunction(() => document.querySelectorAll('#modal-root .list-item').length > 0
      || !document.getElementById('player-root').classList.contains('hidden'), null, { timeout: 10000 });
    if (await page.locator('#modal-root .list-item').count()) await press('Enter', 200);
    await page.waitForFunction(() => window.__fakeMpv.state.time > 1, null, { timeout: 10000 });
    await page.waitForTimeout(300);
    const st = await lastPublished();
    await check('HA: playing is published', st.state === 'playing', JSON.stringify(st));
    await check('HA: with title, type and IMDb id', st.title === 'Mock Movie 1' && st.type === 'movie' && st.imdb_id === 'tt0063350' && st.episode === null);
    await check('HA: with the poster', st.poster === 'https://images.metahub.space/poster/medium/tt0063350/img');
    await check('HA: with position, duration and progress', st.position >= 0 && st.duration === 1800 && st.progress >= 0 && st.progress < 5,
      `${st.position} / ${st.duration} = ${st.progress}%`);
    // While playing, the position is re-sent every 15 s.
    const sent = await fakeHA('ha.published.length');
    await page.waitForTimeout(15500);
    const tick = await lastPublished();
    await check('HA: position re-sent every 15 s while playing', (await fakeHA('ha.published.length')) > sent
      && tick.state === 'playing' && tick.position >= 10 && tick.progress > 0, `${tick.position} s, ${tick.progress}%`);

    await page.evaluate(() => window.__fakeHA.command('pause'));
    await page.waitForTimeout(200);
    await check('HA: "pause" pauses mpv', await page.evaluate(() => window.__fakeMpv.state.pause === true));
    await check('HA: paused is published', (await lastPublished()).state === 'paused');
    await page.evaluate(() => window.__fakeHA.command('pause'));
    await page.waitForTimeout(200);
    await check('HA: a second "pause" keeps it paused', await page.evaluate(() => window.__fakeMpv.state.pause === true));
    await page.evaluate(() => window.__fakeHA.command('play'));
    await page.waitForTimeout(200);
    await check('HA: "play" resumes', await page.evaluate(() => window.__fakeMpv.state.pause === false));
    await check('HA: playing is published again', (await lastPublished()).state === 'playing');
    const before = await page.evaluate(() => window.__fakeMpv.state.time);
    await page.evaluate(() => window.__fakeHA.command('seek:+30'));
    await page.waitForTimeout(200);
    const after = await page.evaluate(() => window.__fakeMpv.state.time);
    await check('HA: "seek:+30" skips forward', after >= before + 29, `${before.toFixed(1)} -> ${after.toFixed(1)}`);
    await check('HA: the new position is published', (await lastPublished()).position >= Math.floor(before + 29));
    await page.evaluate(() => window.__fakeHA.command('seek:-30'));
    await page.waitForTimeout(200);
    await check('HA: "seek:-30" skips back', (await page.evaluate(() => window.__fakeMpv.state.time)) < after - 25);
    await page.evaluate(() => window.__fakeHA.command('toggle'));
    await page.waitForTimeout(200);
    await check('HA: "toggle" pauses', await page.evaluate(() => window.__fakeMpv.state.pause === true));
    await page.evaluate(() => window.__fakeHA.command('bogus'));
    await page.evaluate(() => window.__fakeHA.command('stop'));
    await page.waitForTimeout(400);
    await check('HA: "stop" closes the player', !(await playerOpen()));
    await check('HA: idle is published', (await lastPublished()).state === 'idle');
    await page.evaluate(() => window.__fakeHA.command('play'));
    await page.waitForTimeout(200);
    await check('HA: commands with no player open are ignored', !(await playerOpen()));
  }
  // ---- Settings → Update Stremio TV: asks the box's updater to run now ----
  async function updateChecks() {
    await page.evaluate(() => window.stremioTV.router.push('settings'));
    const sel = '.screen:not(.hidden) [data-setting="update"]';
    await page.waitForSelector(sel, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    const sub = () => page.evaluate((q) => document.querySelector(q + ' .li-sub')?.textContent || '', sel);
    const toasts = () => page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent));
    const runs = () => page.evaluate(() => window.__fakeUpdate.runs.splice(0));
    // Queue the updater's answers, clear old toasts, and press OK on the row.
    const start = async (...answers) => {
      await page.evaluate((a) => {
        window.__fakeUpdate.answers.push(...a);
        document.getElementById('toast-root').innerHTML = '';
      }, answers);
      await page.evaluate((q) => document.querySelector(q).focus(), sel);
      await press('Enter', 100);
    };
    const modalText = () => page.evaluate(() => document.getElementById('modal-root').textContent);
    const choose = async (label) => {
      await page.evaluate((l) => [...document.querySelectorAll('#modal-root .list-item')].find((x) => x.textContent.includes(l)).focus(), label);
      await press('Enter', 100);
    };
    const idle = await sub();
    await check('Settings offers Update Stremio TV with the installed version',
      idle.startsWith('Version 1.2.3. Checks for a new release'), idle);

    await start();
    await check('update: the row says it is checking', (await sub()) === 'Checking for a new release…', await sub());
    await press('Enter', 100);
    await page.waitForTimeout(500);
    await check('update: OK again while it runs starts nothing new', JSON.stringify(await runs()) === '[false]');
    await check('update: a box without the updater says how to set it up',
      (await toasts()).some((t) => t.includes('Updates are not set up on this box')), (await toasts()).join(' | '));
    await check('update: the row is back to its description', (await sub()) === idle, await sub());

    await start({ state: 'installed', detail: '2.0.0' });
    await page.waitForTimeout(500);
    await check('update: a new release is installed and announced',
      (await toasts()).some((t) => t.startsWith('Stremio TV 2.0.0 is installed.')), (await toasts()).join(' | '));
    await check('update: that was an ordinary run, not a forced one', JSON.stringify(await runs()) === '[false]');

    await start({ state: 'current', detail: '1.2.3' });
    await page.waitForTimeout(500);
    await check('update: already the newest asks whether to install it again',
      (await modalText()).includes('Stremio TV 1.2.3 is already the newest release.'), await modalText());
    await choose('Close');
    await page.waitForTimeout(400);
    await check('update: Close leaves it there', JSON.stringify(await runs()) === '[false]' && (await toasts()).length === 0,
      (await toasts()).join(' | '));

    await start({ state: 'current', detail: '1.2.3' }, { state: 'installed', detail: '1.2.3' });
    await page.waitForTimeout(500);
    await choose('Install it again');
    await check('update: the row says it is installing again', (await sub()) === 'Installing the latest release again…', await sub());
    await page.waitForTimeout(500);
    await check('update: Install it again forces a second run', JSON.stringify(await runs()) === '[false,true]');
    await check('update: the forced install is announced',
      (await toasts()).some((t) => t.startsWith('Stremio TV 1.2.3 is installed.')), (await toasts()).join(' | '));

    await start({ state: 'failed', detail: 'Missing or incorrect checksum for stremio-tv-x86_64.flatpak' });
    await page.waitForTimeout(500);
    await check('update: a failure shows the updater\'s reason',
      (await toasts()).some((t) => t.startsWith('Missing or incorrect checksum')), (await toasts()).join(' | '));
    await start({ state: 'failed', detail: '' });
    await page.waitForTimeout(500);
    await check('update: a failure without a reason still says so', (await toasts()).includes('The update failed.'), (await toasts()).join(' | '));
    await runs();
  }

  // ---- Settings → HDR video, and what the shell is told before each file ----
  async function hdrChecks() {
    await page.evaluate(() => window.stremioTV.router.push('settings'));
    const sel = '.screen:not(.hidden) [data-setting="hdr"]';
    await page.waitForSelector(sel, { timeout: 5000 });
    await page.waitForTimeout(300);
    const row = () => page.locator(sel).textContent();
    await check('Settings offers HDR video, automatic by default', (await row()).startsWith('HDR videoAutomatic.'), await row());
    const labels = await page.locator('.screen:not(.hidden) .setting-item .li-title').allTextContents();
    await check('it follows the audio settings', labels[labels.indexOf('HDR video') - 1] === 'Passthrough pause', labels.join('|'));
    await check('it looks like its neighbours', await page.evaluate((q) => {
      const item = document.querySelector(q);
      const style = (n) => { const c = getComputedStyle(n); return [n.className, c.padding, c.fontSize, c.color, c.backgroundColor, n.offsetWidth].join(); };
      return style(item) === style(item.previousElementSibling);
    }, sel));
    await shot('n9-settings-hdr');
    await page.evaluate((q) => document.querySelector(q).focus(), sel);
    await press('Enter', 300);
    await check('Automatic and Off are offered',
      (await page.locator('#modal-root .list-item').allTextContents()).map((t) => t.replace(/[^A-Za-z]/g, '')).join('|') === 'Automatic|Off',
      (await page.locator('#modal-root .list-item').allTextContents()).join('|'));
    await press('Escape', 300);
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings') || '{}').hdrMode);
    await check('Back changes nothing', (await row()).startsWith('HDR videoAutomatic.') && (await stored()) !== 'off', String(await stored()));
    await press('Enter', 300);
    await press('ArrowDown', 150);
    await press('Enter', 400);
    await check('Off is stored and shown', (await stored()) === 'off' && (await row()).startsWith('HDR videoOff.'), await row());

    await page.evaluate(async (url) => {
      window.__mpvLog.length = 0;
      (await import('./js/player.js')).openPlayer({ url, meta: { type: 'movie', id: 'mock:movie3', name: 'Mock Movie 3' }, streamTitle: 'x' });
    }, `${mockAddon.BASE}/sample.webm`);
    const told = await page.evaluate(() => window.__mpvLog.map((l) => (l[0] === 'hdrMode' ? `hdr=${l[1]}` : l[1])));
    await check('the shell hears of it before the file is opened', told.includes('hdr=off')
      && told.indexOf('hdr=off') < told.indexOf('loadfile'), told.join(' '));
    await page.waitForTimeout(600);
    await press('Escape', 400);
    if (await playerOpen()) await press('Escape', 400);
    await check('player closed after the HDR check', !(await playerOpen()));
  }

  // Settings → Dolby Vision sound delay, with the remote: Left and Right step, OK opens the list.
  async function soundDelayChecks() {
    const sel = '.screen:not(.hidden) [data-setting="dolby-vision-delay"]';
    const value = async () => /^Dolby Vision sound delay(\d+) ms\./.exec(await page.locator(sel).textContent())?.[1];
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings') || '{}').dolbyVisionDelay);
    const focused = () => page.evaluate((q) => document.activeElement === document.querySelector(q), sel);
    const told = () => page.evaluate(() => window.__mpvLog.filter((l) => l[0] === 'dolbyVisionDelay').map((l) => l[1]).join());
    const hold = async (key) => {
      await page.keyboard.down(key);
      for (let i = 0; i < 40; i++) await page.keyboard.down(key);
      await page.keyboard.up(key);
      await page.waitForTimeout(100);
    };
    await page.evaluate(() => { window.__mpvLog.length = 0; });
    await page.evaluate(() => document.querySelector('.screen:not(.hidden) [data-setting="dolby-vision"]').focus());
    await press('ArrowDown', 150);
    await check('sound delay: below Dolby Vision, 0 by default', (await focused()) && (await value()) === '0', await value());
    await press('ArrowRight');
    await press('ArrowRight');
    await check('sound delay: Right adds 10 ms, and the focus stays', (await value()) === '20' && (await stored()) === 20 && await focused(), await value());
    await press('ArrowLeft');
    await check('sound delay: Left takes 10 ms off', (await value()) === '10' && (await stored()) === 10 && await focused(), await value());
    await check('sound delay: the shell hears of every step', (await told()) === '10,20,10', await told());
    await hold('ArrowRight');
    await check('sound delay: held Right ends at 300 ms', (await value()) === '300' && (await stored()) === 300 && await focused(), await value());
    await hold('ArrowLeft');
    await check('sound delay: held Left ends at 0 and stays in the row', (await value()) === '0' && (await stored()) === 0 && await focused(), await value());
    await press('ArrowLeft', 300);
    await check('sound delay: at 0 Left goes to the menu, as from any row', await page.evaluate(() => !!document.activeElement.closest('[data-nav-stop]')));
    await page.evaluate((q) => document.querySelector(q).focus(), sel);
    await press('Enter', 300);
    await press('Escape', 300);
    await check('sound delay: Back in the list changes nothing', (await stored()) === 0 && (await value()) === '0');
    await press('Enter', 300);
    for (let i = 0; i < 12; i++) await press('ArrowDown', 30);
    await press('Enter', 400);
    await check('sound delay: OK opens the list to pick from', (await value()) === '120' && (await stored()) === 120 && await focused(), await value());
    await check('sound delay: Up and Down leave the row', await (async () => {
      await press('ArrowUp', 150);
      return page.evaluate(() => document.activeElement.dataset.setting === 'dolby-vision');
    })());
  }

  // ---- Dolby Vision through the external player: the setting, and a film that has the display ----
  async function dolbyVisionChecks() {
    const sel = '.screen:not(.hidden) [data-setting="dolby-vision"]';
    const openSettings = async () => {
      await page.evaluate(() => window.stremioTV.router.show('settings'));
      await page.waitForSelector('.screen:not(.hidden) [data-setting="hdr"]', { timeout: 5000 });
      await page.waitForTimeout(300);
    };
    const labels = () => page.locator('.screen:not(.hidden) .setting-item .li-title').allTextContents();
    await openSettings();
    await check('Dolby Vision: no setting without the player for it', (await page.locator(sel).count()) === 0);
    const without = await labels();
    await page.evaluate(() => { window.__fakeMpv.state.dolbyVision = true; });
    await openSettings();
    const row = () => page.locator(sel).textContent();
    await check('Dolby Vision: a setting with it, automatic by default', (await row()).startsWith('Dolby VisionAutomatic.'), await row());
    const now = await labels();
    const added = ['Dolby Vision', 'Dolby Vision sound delay'];
    await check('Dolby Vision: two rows more, after HDR video, and nothing else',
      now.slice(now.indexOf('HDR video') + 1).slice(0, 2).join('|') === added.join('|')
      && now.filter((l) => !added.includes(l)).join('|') === without.join('|'), now.join('|'));
    await check('Dolby Vision: they look like their neighbour', await page.evaluate((q) => {
      const item = document.querySelector(q);
      const style = (n) => [n, ...n.querySelectorAll('.li-title, .li-sub, svg')].map((part) => {
        const c = getComputedStyle(part);
        return [part.getAttribute('class'), c.padding, c.margin, c.fontSize, c.color, c.backgroundColor, part === n ? n.offsetWidth : ''].join();
      }).join('|');
      return [item, item.nextElementSibling].every((n) => style(n) === style(item.previousElementSibling));
    }, sel));
    await shot('n10-settings-dolby-vision');
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings') || '{}').dolbyVision);
    await page.evaluate((q) => document.querySelector(q).focus(), sel);
    await press('Enter', 300);
    await press('Escape', 300);
    await check('Dolby Vision: Back changes nothing', (await stored()) !== 'off' && (await row()).startsWith('Dolby VisionAutomatic.'));
    await press('Enter', 300);
    await press('ArrowDown', 150);
    await press('Enter', 400);
    await check('Dolby Vision: Off is stored and shown', (await stored()) === 'off' && (await row()).startsWith('Dolby VisionOff.'), await row());
    await soundDelayChecks();

    const open = async (next) => {
      await page.evaluate(async ([url, more]) => {
        window.__mpvLog.length = 0;
        window.__next = null;
        (await import('./js/player.js')).openPlayer({ url, meta: { type: 'movie', id: 'mock:movie3', name: 'Mock Movie 3' }, streamTitle: 'x',
          nextVideo: more ? { id: 'mock:next' } : null, onNext: (video) => { window.__next = video.id; } });
      }, [`${mockAddon.BASE}/sample.webm`, next]);
      await page.waitForTimeout(700);
    };
    const fake = (fn, ...args) => page.evaluate(([f, a]) => window.__fakeMpv[f](...a), [fn, args]);
    const paused = () => page.evaluate(() => window.__fakeMpv.state.pause);
    const controls = () => page.evaluate(() => document.getElementById('player-root').classList.contains('show-controls'));
    const toasts = () => page.locator('#toast-root .toast').allTextContents();
    await open();
    const told = await page.evaluate(() => window.__mpvLog.map((l) => ({ dolbyVisionMode: `dv=${l[1]}`, dolbyVisionDelay: `delay=${l[1]}` }[l[0]] ?? l[1])));
    await check('Dolby Vision: the shell hears of the settings before the file is opened', ['dv=off', 'delay=120'].every((l) => told.includes(l)
      && told.indexOf(l) < told.indexOf('loadfile')), told.join(' '));

    // The film has the whole display: the window loses the focus, which means nothing.
    await fake('emit', 'exclusive-display', true);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(200);
    await check('Dolby Vision: losing the focus does not pause it', !(await paused()) && !(await controls()));
    // The remote's keys arrive through the shell and do what they do in the window.
    const at = await page.evaluate(() => window.__fakeMpv.state.time);
    await fake('key', 'MediaFastForward');
    await page.waitForTimeout(900);
    await check('Dolby Vision: a forwarded key seeks', (await page.evaluate(() => window.__fakeMpv.state.time)) >= at + 10);
    await fake('key', 'Enter');
    await page.waitForTimeout(100);
    await fake('key', 'Enter', true);
    await page.waitForTimeout(100);
    await check('Dolby Vision: a held key counts once', await paused());
    await fake('key', 'Enter');
    await page.waitForTimeout(100);
    await check('Dolby Vision: and once more resumes', !(await paused()));

    // The desktop is back with the film paused: as after any pause.
    await fake('emit', 'pause', true);
    await page.waitForTimeout(1200);
    await fake('emit', 'exclusive-display', false);
    await page.waitForTimeout(100);
    await check('Dolby Vision: back in the window, paused, the controls show', (await controls()) && await playerOpen());
    await fake('emit', 'external-waiting', 'Yielded');
    await page.waitForTimeout(100);
    await check('Dolby Vision: a line says why it stays paused', (await toasts()).includes('The TV screen is in use. The film stays paused.'), (await toasts()).join('|'));
    await press('Enter', 300);
    await fake('emit', 'exclusive-display', true);
    await fake('emit', 'exclusive-display', false);
    await fake('emit', 'external-fallback', 'Busy');
    await page.waitForTimeout(100);
    await check('Dolby Vision: a line says that it plays without', (await toasts()).includes('Dolby Vision is not available right now. Playing without it.')
      && !(await paused()) && await playerOpen(), (await toasts()).join('|'));
    await shot('n11-dolby-vision-notice');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(200);
    await check('Dolby Vision: in the window the focus counts again', await paused());

    // Left with the remote, and seen to the end.
    await fake('end', 'closed');
    await page.waitForTimeout(200);
    await check('Dolby Vision: Back in the film closes the player', !(await playerOpen()) && (await page.evaluate(() => window.__next)) === null);
    await open(true);
    await fake('emit', 'exclusive-display', true);
    await fake('key', 'MediaStop');
    await page.waitForTimeout(200);
    await check('Dolby Vision: a forwarded Stop closes the player', !(await playerOpen()) && await page.evaluate(() => window.__mpvLog.some((l) => l[1] === 'stop')));
    await open(true);
    await fake('emit', 'exclusive-display', true);
    await fake('emit', 'exclusive-display', false);
    await fake('end', 'eof');
    await page.waitForTimeout(200);
    await check('Dolby Vision: the end goes on to the next episode', (await page.evaluate(() => window.__next)) === 'mock:next');

    // ---- one episode after the other, without giving the display back in between ----
    const log = () => page.evaluate(() => window.__mpvLog.map((l) => (l[0] === 'set' ? 'set' : l[1] === 'loadfile' || l[0] === 'prepareNext' ? `${l[0] === 'prepareNext' ? 'prepare' : 'load'}` : l[1])).filter((l) => ['stop', 'load', 'prepare'].includes(l)).join());
    const setting = (value) => page.evaluate((v) => window.stremioTV.Storage.setSettings({ dolbyVision: v }), value);
    const episode = async (n) => {
      await page.evaluate(async (number) => {
        const { getMeta } = await import('./js/addons.js');
        const meta = await getMeta('series', 'mock:series1');
        await (await import('./js/streams.js')).playFlow(meta, meta.videos[number - 1], { preferBinge: 'mock-hd' });
      }, n);
      await page.waitForTimeout(700);
      await fake('emit', 'exclusive-display', true);
      await page.evaluate(() => { window.__mpvLog.length = 0; });
    };
    const label = () => page.evaluate(() => document.querySelector('#player-root .pl-sub')?.textContent.slice(0, 6) || '');
    const until = (what) => page.waitForFunction((w) => window.__mpvLog.some((l) => l[0] === w || l[1] === w), what, { timeout: 5000 }).then(() => true, () => false);
    const answer = (dolbyVision) => page.evaluate((d) => window.__fakeMpv.emit('external-next', { url: window.__mpvLog.findLast((l) => l[0] === 'prepareNext')[1], dolbyVision: d }), dolbyVision);
    const pressNext = () => page.evaluate(() => [...document.querySelectorAll('#player-root .player-btn')].find((b) => b.textContent.includes('Next episode')).click());
    const leave = () => page.evaluate(async () => (await import('./js/player.js')).closePlayer());
    const watched = (n) => page.evaluate((id) => JSON.parse(localStorage.getItem('stv.watched') || '{}')['series:mock:series1']?.[id], `mock:series1:1:${n}`);
    await setting('auto');

    await episode(1);
    await page.waitForTimeout(600);
    await check('next episode: nobody looks for it in the middle of a film', (await log()) === '', await log());
    await page.evaluate(() => window.shell.mpv.command('seek', 1700, 'absolute'));
    await check('next episode: near the end it is found and looked into, unseen', (await until('prepareNext')) && (await modalCount()) === 0);
    await answer(true);
    await page.waitForTimeout(600);
    await check('next episode: once', (await log()) === 'prepare', await log());
    await fake('end', 'eof');
    await page.waitForTimeout(200);
    await check('next episode: it follows at the end, and the display is kept', (await log()) === 'prepare,load' && (await modalCount()) === 0
      && (await label()) === 'S01E02', `${await log()} ${await label()}`);
    await check('next episode: the finished one is saved as seen', (await watched(1))?.done === true && (await watched(1)).time >= 1700, JSON.stringify(await watched(1)));
    await fake('emit', 'exclusive-display', true);
    await page.waitForTimeout(600);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(100);
    await check('next episode: it has the display as well', !(await paused()));

    // The button, long before anything is prepared: the film goes on until the answer is there.
    await page.evaluate(() => { window.__mpvLog.length = 0; });
    await pressNext();
    await pressNext();
    await page.waitForTimeout(300);
    await check('next episode: the button waits for the answer, with the film running', (await log()) === '' && (await playerOpen()) && (await label()) === 'S01E02');
    await until('prepareNext');
    await answer(true);
    await page.waitForTimeout(200);
    await check('next episode: then it follows', (await log()) === 'prepare,load' && (await label()) === 'S01E03', `${await log()} ${await label()}`);
    await leave();

    await episode(1);
    await pressNext();
    await until('prepareNext');
    await answer(false);
    await page.waitForTimeout(200);
    await check('next episode: one that is not Dolby Vision gives the display back first', (await log()) === 'prepare,stop,load' && (await label()) === 'S01E02',
      `${await log()} ${await label()}`);
    await leave();

    await episode(1);
    await pressNext();
    await until('prepareNext');
    const asked = Date.now();
    await page.waitForFunction(() => window.__mpvLog.some((l) => l[1] === 'stop'), undefined, { timeout: 15000 }).catch(() => {});
    await check('next episode: without an answer it gives the display back after a while', Date.now() - asked > 5000 && (await until('loadfile'))
      && (await log()) === 'prepare,stop,load', `${Date.now() - asked} ms ${await log()}`);
    await leave();

    // The film is over before the answer: the shell gave the display back by itself.
    await episode(1);
    await page.evaluate(() => window.shell.mpv.command('seek', 1700, 'absolute'));
    await until('prepareNext');
    await fake('emit', 'exclusive-display', false);
    await fake('end', 'eof');
    await page.waitForTimeout(300);
    await check('next episode: known too late, it starts as in the window', (await modalText()).includes('Finding streams'), await modalText());
    await until('loadfile');
    await page.waitForTimeout(200);
    await check('next episode: and plays', (await log()) === 'prepare,stop,load' && (await label()) === 'S01E02', `${await log()} ${await label()}`);
    await leave();

    // Turned off during the film, and left while the button was waiting.
    await episode(1);
    await setting('off');
    await pressNext();
    await page.waitForTimeout(300);
    await check('next episode: with the setting Off nothing is prepared', (await log()) === 'stop' && (await modalText()).includes('Finding streams'), await log());
    await until('loadfile');
    await leave();
    await setting('auto');
    await episode(1);
    await pressNext();
    await until('prepareNext');
    await leave();
    await answer(true);
    await page.waitForTimeout(300);
    await check('next episode: Stop while it waits is the end of it', (await log()) === 'prepare,stop' && !(await playerOpen()), await log());
  }

  // ---- Settings → Passthrough pause: Dolby/DTS pause signal (patched mpv) ----
  async function passthroughPauseChecks() {
    await page.evaluate(() => window.stremioTV.router.push('settings'));
    const sel = '.screen:not(.hidden) [data-setting="passthrough-pause"]';
    await page.waitForSelector(sel, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(300);
    const item = await page.$(sel);
    await check('Settings offers Passthrough pause (patched mpv)', !!item);
    await check('defaulting to closing the audio', !!item && (await item.textContent()).includes('Close the audio'));
    if (!item) return;
    await page.evaluate((q) => document.querySelector(q).focus(), sel);
    await press('Enter', 300);
    await page.evaluate(() => [...document.querySelectorAll('#modal-root .list-item')].find((x) => x.textContent.includes('pause signal')).focus());
    await press('Enter', 300);
    await check('choosing the pause signal is stored', await page.evaluate(() => JSON.parse(localStorage.getItem('stv.settings')).passthroughPause === 'bursts'));

    await page.evaluate(() => window.stremioTV.router.push('detail', { type: 'movie', id: 'mock:movie1' }));
    await page.waitForSelector('.screen:not(.hidden) .detail-title');
    await page.waitForTimeout(300);
    await page.evaluate(() => [...document.querySelectorAll('.screen:not(.hidden) .btn')].find((x) => /Play|Resume/.test(x.textContent)).focus());
    await press('Enter', 300);
    await page.waitForFunction(() => document.querySelectorAll('#modal-root .list-item').length > 0
      || !document.getElementById('player-root').classList.contains('hidden'), null, { timeout: 10000 });
    if (await page.locator('#modal-root .list-item').count()) await press('Enter', 200);
    await page.waitForTimeout(1500);
    const log = () => page.evaluate(() => window.__fakeMpv.log.filter((l) => l[0] === 'set' && (l[1] === 'aid' || l[1] === 'audio-spdif-pause-bursts')).map((l) => `${l[1]}=${l[2]}`));
    await check('mpv gets the pause-burst option', (await log()).includes('audio-spdif-pause-bursts=true'), (await log()).slice(-4).join(' '));
    const before = (await log()).filter((x) => x === 'aid=no').length;
    await press('Enter', 300);
    await check('paused', await page.evaluate(() => window.__fakeMpv.state.pause === true));
    await check('with the pause signal the audio stays open', (await log()).filter((x) => x === 'aid=no').length === before, (await log()).slice(-4).join(' '));
    // Another app comes to the front: it needs the audio device, pause
    // signal or not.
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(300);
    await check('another app in front gets the audio device', (await log()).filter((x) => x === 'aid=no').length === before + 1, (await log()).slice(-4).join(' '));
    await press('Enter', 300);
    await check('resuming takes the audio track back', await page.evaluate(() => window.__fakeMpv.state.pause === false)
      && /^aid=\d+$/.test((await log()).slice(-1)[0] || ''), (await log()).slice(-4).join(' '));
    await press('Enter', 300);
    await check('paused again', await page.evaluate(() => window.__fakeMpv.state.pause === true));
    await check('a pause in front keeps the pause signal', (await log()).filter((x) => x === 'aid=no').length === before + 1, (await log()).slice(-4).join(' '));
    await press('Enter', 200);
    await press('Escape', 400);
    await check('player closed', !(await playerOpen()));
  }

});
