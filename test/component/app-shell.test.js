// The app around the screens, in headless Chromium: the router's error and Back paths,
// Exit, profiles (duplicate names, rename, PIN removal, deleting the profile in use, a PIN
// without SubtleCrypto), dialogs, key handlers, the keyboard's Paste, a trailer that will
// not play, broken stream data, a remote command cancelled by the native side, and one that takes the audio output.
//   npm run test:component

const crypto = require('crypto');
const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');
const installFakeNativeShell = require('../lib/fake-native-shell.js');

const UI_PORT = 8095;
const B = mockAddon.BASE;
// A PIN is four arrows; the profile stores sha256("stv:<id>:<pin>").
const pinHash = (id, pin) => crypto.createHash('sha256').update(`stv:${id}:${pin}`).digest('hex');

async function seed(page) {
  const manifest = await (await fetch(`${B}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    if (window !== window.top) return;
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [manifest, B]);
  return manifest;
}

function helpers(page) {
  const press = async (k, wait = 150) => { await page.keyboard.press(k); await page.waitForTimeout(wait); };
  return {
    press,
    toasts: () => page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent)),
    clearToasts: () => page.evaluate(() => { document.getElementById('toast-root').innerHTML = ''; }),
    modalTitle: () => page.evaluate(() => [...document.querySelectorAll('.modal .modal-title')].at(-1)?.textContent.trim() || ''),
    options: () => page.evaluate(() => [...document.querySelectorAll('.modal .list-item')].map((b) => b.querySelector('.li-title')?.textContent || '')),
    pick: (label) => page.locator('.modal .list-item', { hasText: label }).last().dispatchEvent('click'),
    current: () => page.evaluate(() => window.stremioTV.router.current()),
    screenText: () => page.evaluate(() => document.querySelector('#screens .screen:not(.hidden)')?.textContent || ''),
    oskDone: () => page.locator('.modal .osk-key', { hasText: /^Done$/ }).last().dispatchEvent('click'),
    pin: async (arrows) => { for (const a of arrows) await press(a, 60); await page.waitForTimeout(300); },
  };
}

flow('app shell in a plain browser', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({
    uiPort: UI_PORT,
    pageOptions: { permissions: ['clipboard-read', 'clipboard-write'] },
    cleanup,
  });
  const manifest = await seed(page);
  // A window that is asked to close records it instead.
  await page.addInitScript(() => { window.__closed = 0; window.close = () => { window.__closed++; }; });
  // YouTube's embedded player refusing every trailer.
  await page.route('https://www.youtube-nocookie.com/embed/**', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<script>addEventListener('message', (e) => { if (JSON.parse(e.data).event === 'listening')
      parent.postMessage(JSON.stringify({ event: 'onError', info: 150 }), '*'); });</script>`,
  }));
  const consoleErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  const h = helpers(page);

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  // ---- router ----
  await page.evaluate(() => localStorage.setItem('stv.library', JSON.stringify({ 'movie:broken': null })));
  await h.clearToasts();
  await page.evaluate(() => window.stremioTV.router.push('home'));
  await check('router: a screen that throws shows "Screen failed to load" and stays where it was',
    (await h.toasts()).some((t) => t.startsWith('Screen failed to load:')) && (await page.locator('#screens .screen').count()) === 1,
    (await h.toasts()).join(' | '));
  const errorsBefore = consoleErrors.length;
  await page.evaluate(() => window.stremioTV.router.refresh());
  await check('router: a refresh whose render fails keeps the screen and logs the error',
    (await page.locator('#screens .screen:not(.hidden) .meta-card').count()) > 0 && consoleErrors.length > errorsBefore);
  await page.evaluate(() => localStorage.removeItem('stv.library'));

  await page.evaluate(() => document.querySelector('#screens .screen .meta-card').focus());
  await page.evaluate(() => window.stremioTV.router.push('detail', { type: 'movie', id: 'mock:movie5' }));
  await page.waitForSelector('.screen:not(.hidden) .detail-title');
  // The card that opened the page is gone (its row was redrawn) by the time Back is pressed.
  await page.evaluate(() => document.querySelector('#screens .screen.hidden .meta-card').remove());
  await page.evaluate(() => window.stremioTV.router.back());
  await check('router: Back focuses the first item of the page when the opener is gone', await h.current() === 'home'
    && await page.evaluate(() => !!document.activeElement.closest('#screens .screen:not(.hidden)')));
  await page.evaluate(() => window.stremioTV.router.show('library'));
  await page.evaluate(() => window.stremioTV.router.back());
  await check('router: Back on another top-level screen goes Home', (await h.current()) === 'home');
  await page.evaluate(() => { window.stremioTV.router.back(); });
  await page.waitForSelector('.modal');
  await check('router: Back on Home asks before exiting', (await h.modalTitle()) === 'Exit Stremio TV?');
  await h.pick('Cancel');
  await check('router: cancelling stays', (await page.evaluate(() => window.__closed)) === 0 && (await h.current()) === 'home');
  await page.evaluate(() => { window.stremioTV.router.back(); });
  await page.waitForSelector('.modal');
  await h.pick('Exit');
  await check('router: Exit without a native shell closes the window', (await page.evaluate(() => window.__closed)) === 1);

  // ---- dialogs and key handlers ----
  const modals = await page.evaluate(async () => {
    const ui = await import('/ui/js/ui.js');
    const locked = ui.openModal(Object.assign(document.createElement('div'), { className: 'modal', textContent: 'Locked' }), { locked: true });
    ui.pickerModal('Open menu', [{ label: 'One', value: 1 }]);
    const before = document.querySelectorAll('.modal').length;
    ui.closeAllModals();
    const after = [...document.querySelectorAll('.modal')].map((m) => m.textContent);
    locked.setLocked(false);
    locked.close();
    return { before, after, left: document.querySelectorAll('.modal').length };
  });
  await check('ui: closeAllModals leaves locked dialogs open', modals.before === 2
    && JSON.stringify(modals.after) === '["Locked"]' && modals.left === 0, JSON.stringify(modals));

  await page.evaluate(async () => {
    const { Nav } = await import('/ui/js/nav.js');
    window.__throwing = () => { throw new Error('handler broke'); };
    Nav.pushKeyHandler(window.__throwing);
    Nav.focus(document.querySelector('#screens .screen:not(.hidden) .meta-card'));
  });
  const focusedBefore = await page.evaluate(() => document.activeElement.textContent);
  await h.press('ArrowRight');
  await check('nav: a throwing key handler does not stop the others', consoleErrors.some((e) => e.includes('key handler error'))
    && (await page.evaluate(() => document.activeElement.textContent)) !== focusedBefore);
  await page.evaluate(async () => (await import('/ui/js/nav.js')).Nav.popKeyHandler(window.__throwing));

  // ---- keyboard ----
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.evaluate(async () => { (await import('/ui/js/keyboard.js')).oskPrompt({ title: 'Paste here' }).then((v) => { window.__pasted = v; }); });
  await page.waitForSelector('.modal .osk-display');
  await h.clearToasts();
  await page.locator('.modal .osk-key', { hasText: /^Paste$/ }).dispatchEvent('click');
  await page.waitForTimeout(300);
  await check('keyboard: pasting an empty clipboard says so', (await h.toasts()).includes('Clipboard is empty'));
  await h.oskDone();
  await check('keyboard: and leaves the text empty', (await page.evaluate(() => window.__pasted)) === '');

  // ---- trailer ----
  await h.clearToasts();
  await page.evaluate(async () => (await import('/ui/js/trailer.js')).playTrailer({
    name: 'Unplayable', trailers: [{ source: 'blockedTrailer1', type: 'Trailer' }] }));
  await check('trailer: an unplayable trailer says so', !!await page.waitForFunction(() =>
    [...document.querySelectorAll('#toast-root .toast')].some((t) => t.textContent === 'This trailer can’t be played here'),
  null, { timeout: 10000 }).catch(() => null));

  // ---- streams with broken data ----
  await page.evaluate(() => window.stremioTV.Storage.setSettings({ streamingServer: '/' }));
  await page.evaluate(async () => { (await import('/ui/js/streams.js')).playFlow({ type: 'movie', id: 'mock:movie6', name: 'Mock Movie 6' }, null); });
  await page.waitForSelector('.modal .list-item', { timeout: 10000 });
  await h.clearToasts();
  await page.locator('.modal .list-item', { hasText: 'Mock Torrent' }).dispatchEvent('click');
  await check('streams: a torrent with an unusable streaming server address is refused',
    (await h.toasts()).includes('This stream has no playable URL')
    && await page.evaluate(() => document.getElementById('player-root').classList.contains('hidden')), (await h.toasts()).join(' | '));
  await page.evaluate(async () => (await import('/ui/js/ui.js')).closeAllModals());
  await page.evaluate(() => window.stremioTV.Storage.setSettings({ streamingServer: '' }));
  // An installed addon saved without its manifest.
  await page.evaluate(() => localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: 'http://broken.invalid/manifest.json' }])));
  await h.clearToasts();
  const status = await page.evaluate(async () => (await import('/ui/js/streams.js')).playFlow({ type: 'movie', id: 'mock:movie6', name: 'Mock Movie 6' }, null));
  await check('streams: stream data that cannot be read is reported', status?.status === 'stream_error'
    && (await h.toasts()).some((t) => t.startsWith('Could not fetch streams:')) && (await page.locator('.modal').count()) === 0,
  `${JSON.stringify(status)} ${(await h.toasts()).join(' | ')}`);
  await page.evaluate(([m, base]) => localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }])), [manifest, B]);

  // ---- profiles ----
  await page.evaluate((hash) => {
    localStorage.setItem('stv.profiles', JSON.stringify([{ id: 'main', name: 'Main' }, { id: 'kid', name: 'Kid', pin: hash }]));
    window.stremioTV.Profiles.setActive('kid');
  }, pinHash('kid', 'UDLR'));
  const openGate = async () => {
    await page.locator('[data-action="profiles"]').dispatchEvent('click');
    await page.waitForSelector('.profile-gate');
  };
  const manage = async (name) => {
    await page.locator('.profile-gate .btn', { hasText: 'Manage profiles' }).dispatchEvent('click');
    await page.waitForSelector('.modal .list-item');
    // With one profile left there is nothing to choose.
    if ((await h.modalTitle()) === 'Manage which profile?') await h.pick(name);
    await page.waitForTimeout(200);
  };
  const profiles = () => page.evaluate(() => JSON.parse(localStorage.getItem('stv.profiles')));
  await openGate();
  await page.locator('[data-profile="add"]').dispatchEvent('click');
  await page.waitForSelector('.modal .osk-display');
  await page.keyboard.type('mAIN');
  await h.clearToasts();
  await h.oskDone();
  await check('profiles: a second profile with the same name is refused', (await h.toasts()).includes('There is already a profile with that name')
    && (await profiles()).length === 2);

  await manage('Kid');
  await check('profiles: a locked profile can be renamed, have its PIN removed or be deleted',
    JSON.stringify(await h.options()) === JSON.stringify(['Rename', 'Change PIN', 'Remove PIN', 'Delete profile']), JSON.stringify(await h.options()));
  await h.pick('Rename');
  await h.pin(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
  await page.waitForSelector('.modal .osk-display');
  for (let i = 0; i < 3; i++) await h.press('Backspace', 30);
  await page.keyboard.type('Little one, with a very long name');
  await h.oskDone();
  await page.waitForTimeout(200);
  await check('profiles: rename after the PIN, cut to 24 characters', (await profiles()).find((p) => p.id === 'kid')?.name === 'Little one, with a very ',
    JSON.stringify(await profiles()));

  await manage('Little one');
  await h.pick('Remove PIN');
  await h.clearToasts();
  await h.pin(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
  await check('profiles: remove the PIN', !(await profiles()).find((p) => p.id === 'kid').pin
    && (await h.toasts()).some((t) => t.endsWith('is no longer locked')));

  await manage('Main');
  await check('profiles: Main cannot be deleted', !(await h.options()).includes('Delete profile'));
  await h.press('Escape', 200);
  await manage('Little one');
  await h.pick('Delete profile');
  await check('profiles: deleting asks first', (await h.modalTitle()).startsWith('Delete Little one'));
  await h.pick('Delete');
  await page.waitForTimeout(200);
  await check('profiles: the profile is deleted', (await profiles()).length === 1);
  await h.press('Escape', 300);
  await check('profiles: deleting the profile in use locks the picker until one is chosen', (await page.locator('.profile-gate').count()) === 1);

  // A non-secure page has no SubtleCrypto (crypto.subtle is undefined there).
  await page.evaluate(() => Object.defineProperty(crypto, 'subtle', { value: undefined, configurable: true }));
  await manage('Main');
  await h.pick('Lock with a PIN');
  await h.pin(['ArrowLeft', 'ArrowLeft', 'ArrowUp', 'ArrowDown']);
  await h.pin(['ArrowLeft', 'ArrowLeft', 'ArrowUp', 'ArrowDown']);
  const weakHash = (await profiles())[0].pin;
  await check('profiles: without SubtleCrypto the PIN is still stored as a hash', /^x[0-9a-f]+$/.test(weakHash || ''), String(weakHash));
  await page.locator('[data-profile="main"]').dispatchEvent('click');
  await h.pin(['ArrowLeft', 'ArrowLeft', 'ArrowUp', 'ArrowDown']);
  await check('profiles: and unlocks with the same PIN', (await page.locator('.profile-gate').count()) === 0
    && (await page.locator('#sidebar-profile').textContent()) === 'Main');

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});

flow('app shell in the simulated native shell', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({
    uiPort: UI_PORT,
    // Stream searches take long enough to be cancelled while they run.
    addonOptions: { streamDelayMs: 3000 },
    cleanup,
  });
  await page.addInitScript(installFakeNativeShell, { bridge: true });
  await seed(page);
  const h = helpers(page);

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  await check('bridge: the UI tells the shell it is ready', (await page.evaluate(() => window.__fakeBridge.ready)) === true);

  await page.evaluate(() => window.stremioTV.Storage.saveProgress({ type: 'movie', id: 'mock:movie1', name: 'Mock Movie 1', time: 40, duration: 100 }));
  await page.evaluate(() => window.__fakeBridge.request({ id: 'r1', command: 'open', content_type: 'movie', content_id: 'mock:movie1', resume: true }));
  await page.waitForSelector('.loading-modal', { timeout: 5000 });
  await page.evaluate(() => window.__fakeBridge.cancel('unknown'));
  await check('bridge: a cancel for another request changes nothing', (await page.locator('.loading-modal').count()) === 1);
  await page.evaluate(() => window.__fakeBridge.cancel('r1'));
  await page.waitForTimeout(300);
  const done = await page.evaluate(() => window.__fakeBridge.completed.find((c) => c.id === 'r1'));
  await check('bridge: a cancelled request closes what it opened and answers as cancelled',
    (await page.locator('.modal').count()) === 0 && done?.result.ok === false && done.result.error.code === 'command_timeout',
    JSON.stringify(done));
  await page.waitForTimeout(3200);
  await check('bridge: the cancelled search opens nothing when its answer comes', (await page.locator('.modal').count()) === 0);

  await releaseAudioChecks();

  await page.evaluate(() => window.stremioTV.router.show('home'));
  await page.evaluate(() => { window.stremioTV.router.back(); });
  await page.waitForSelector('.modal');
  await h.pick('Exit');
  await check('router: Exit in the native shell quits the app', (await page.evaluate(() => window.__quits)) === 1);

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));

  // ---- pause with release_audio: a cast needs the soundbar ----
  async function releaseAudioChecks() {
    let n = 0;
    const send = async (command, fields = {}) => {
      const id = `audio${++n}`;
      await page.evaluate((r) => window.__fakeBridge.request(r), { id, command, ...fields });
      await page.waitForFunction((i) => window.__fakeBridge.completed.some((c) => c.id === i), id, { timeout: 6000 });
      return page.evaluate((i) => window.__fakeBridge.completed.find((c) => c.id === i).result, id);
    };
    const mpv = () => page.evaluate(() => ({ ao: window.__fakeMpv.state.ao, pause: window.__fakeMpv.state.pause }));
    const open = async () => {
      await page.evaluate(async (url) => (await import('/ui/js/player.js')).openPlayer({
        url, meta: { type: 'movie', id: 'mock:movie1', name: 'Mock Movie 1' }, streamTitle: 'x' }), `${B}/sample.webm`);
      await page.waitForFunction(() => window.__fakeMpv.state.time > 0, null, { timeout: 5000 });
    };
    const label = () => page.evaluate(() => document.querySelector('#player-root .player-btn .label').textContent);

    const none = await send('pause', { release_audio: true });
    await check('release_audio: refused with no player', none.error?.code === 'not_playing', JSON.stringify(none));

    // Dolby straight to the soundbar's ALSA device.
    await page.evaluate(() => { window.__fakeMpv.audio = { ao: 'alsa', format: 'spdif-eac3' }; });
    await open();
    await send('pause');
    await page.waitForTimeout(200);
    const plain = await mpv();
    await check('release_audio: a plain pause keeps a direct device', plain.pause && plain.ao === 'alsa', JSON.stringify(plain));
    const released = await send('pause', { release_audio: true });
    await check('release_audio: asked while already paused, it answers once the output is closed',
      released.ok && released.result.audio_open === false && (await mpv()).ao === null && (await mpv()).pause, JSON.stringify(released));
    await page.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')); });
    await page.waitForTimeout(300);
    await check('release_audio: focus coming back resumes nothing', (await mpv()).pause && (await mpv()).ao === null && (await label()) === 'Play');
    await send('play');
    await page.waitForFunction(() => window.__fakeMpv.state.ao === 'alsa', null, { timeout: 3000 });
    await check('release_audio: play takes the device back', (await mpv()).pause === false);

    const straight = await send('pause', { release_audio: true });
    await check('release_audio: while playing it pauses and closes', straight.result?.audio_open === false
      && (await mpv()).pause && (await mpv()).ao === null && (await label()) === 'Play', JSON.stringify(straight));
    await h.press('Enter', 300);
    await check('release_audio: OK on the remote resumes with sound', (await mpv()).pause === false && (await mpv()).ao === 'alsa', JSON.stringify(await mpv()));

    await page.evaluate(() => { window.__fakeMpv.state.aoStuck = true; });
    const stuck = await send('pause', { release_audio: true });
    await check('release_audio: an output that will not close is reported as open', stuck.ok && stuck.result.audio_open === true
      && (await mpv()).pause, JSON.stringify(stuck));
    await send('stop');
  }
});
