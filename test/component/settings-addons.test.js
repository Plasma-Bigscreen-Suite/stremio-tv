// Settings, Add-ons and Library screens in headless Chromium against the
// mock addon: every setting's dialog (chosen and backed out of), adding,
// importing, restoring and removing addons, and the library grid.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8099;
const STREMIO_API = 'https://api.strem.io/api/**';

flow('settings, add-ons and library screens', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [manifest, mockAddon.BASE]);

  // Offline stand-ins: nothing reaches strem.io; the two default addons'
  // manifests, and api.strem.io, which refuses the password "wrong".
  await page.route(/^https:\/\/[^/]*strem\.io\//, (route) => route.fulfill({ status: 404, body: '' }));
  const defaults = [];
  await page.route(/^https:\/\/(v3-cinemeta|opensubtitles-v3)\.strem\.io\/manifest\.json$/, (route) => {
    const id = new URL(route.request().url()).hostname.split('.')[0];
    defaults.push(id);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id, name: id, version: '1.0.0', resources: ['meta'], types: ['movie'], catalogs: [] }) });
  });
  const api = [];
  await page.route(STREMIO_API, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    api.push(body.type);
    if (body.type === 'Login' && body.password === 'wrong') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ error: { message: 'Wrong password' } }) });
    }
    const result = body.type === 'Login' ? { authKey: 'k' }
      : body.type === 'AddonCollectionGet' ? { addons: [
        { transportUrl: 'https://one.example/manifest.json', manifest: { id: 'one', name: 'One', resources: ['stream'], catalogs: [{ id: 'c' }] } },
        { transportUrl: 'https://two.example/manifest.json', manifest: { id: 'two', name: 'Two', resources: [{ name: 'meta' }] } },
      ] } : {};
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result }) });
  });

  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  const show = (name) => page.evaluate((n) => window.stremioTV.router.show(n), name);
  const title = () => page.evaluate(() => document.querySelector('.screen:not(.hidden) .screen-title')?.textContent || '');
  const settings = () => page.evaluate(() => window.stremioTV.Storage.getSettings());
  const sub = (name) => page.locator('.setting-item', { hasText: name }).locator('.li-sub').textContent();
  const open = async (text, selector = '.setting-item') => {
    await page.locator(selector, { hasText: text }).first().dispatchEvent('click');
    await page.waitForSelector('.modal', { timeout: 5000 });
  };
  const pick = async (text) => {
    await page.locator('.modal .list-item', { hasText: text }).first().dispatchEvent('click');
    await page.waitForTimeout(200);
  };
  const back = async () => { await page.keyboard.press('Escape'); await page.waitForTimeout(200); };
  // Types into the on-screen keyboard and presses its Done key.
  const type = async (text) => {
    await page.waitForSelector('.osk-rows', { timeout: 5000 });
    await page.keyboard.type(text, { delay: 5 });
    await page.locator('.osk-key', { hasText: /^Done$/ }).dispatchEvent('click');
    await page.waitForTimeout(300);
  };
  const toasts = () => page.evaluate(() => [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent));
  const lastToast = async () => (await toasts()).at(-1) || '';

  // ---- Settings ----
  await show('settings');
  await check('Settings opens', (await title()) === 'Settings', await title());
  await check('no audio or Home Assistant settings without the native shell',
    (await page.locator('.setting-item', { hasText: 'Audio output device' }).count()) === 0
    && (await page.locator('[data-setting="home-assistant"]').count()) === 0);

  await open('Subtitle size');
  await check('the current subtitle size is preselected',
    (await page.locator('.modal .list-item.selected').textContent()).includes('100%'));
  await pick('150%');
  await check('a subtitle size is kept and applied',
    (await settings()).subtitleSize === 150
    && (await page.evaluate(() => document.documentElement.style.getPropertyValue('--cue-size'))) === '150%'
    && (await sub('Subtitle size')) === '150%');
  await open('Subtitle size');
  await back();
  await check('backing out of the subtitle size changes nothing', (await settings()).subtitleSize === 150);

  await open('Trailer previews');
  await pick('On, muted');
  await check('trailer previews can be muted', (await settings()).trailerPreviews === 'muted'
    && (await sub('Trailer previews')).startsWith('On, muted.'));
  await open('Trailer previews');
  await back();
  await check('backing out of trailer previews changes nothing', (await settings()).trailerPreviews === 'muted');

  await open('Streaming server URL');
  await type('http://127.0.0.1:11470');
  await check('a streaming server URL is kept', (await settings()).streamingServer === 'http://127.0.0.1:11470'
    && (await lastToast()) === 'Streaming server set'
    && (await sub('Streaming server URL')) === 'http://127.0.0.1:11470');
  await open('Streaming server URL');
  await back();
  await check('backing out of the keyboard keeps the URL', (await settings()).streamingServer === 'http://127.0.0.1:11470');
  await open('Streaming server URL');
  for (let i = 0; i < 'http://127.0.0.1:11470'.length; i++) await page.keyboard.press('Backspace');
  await page.locator('.osk-key', { hasText: /^Done$/ }).dispatchEvent('click');
  await page.waitForTimeout(300);
  await check('an empty URL clears the streaming server', (await settings()).streamingServer === ''
    && (await lastToast()) === 'Streaming server cleared');

  await page.evaluate(() => window.stremioTV.Storage.saveProgress({ type: 'movie', id: 'tt1', name: 'Seen', time: 50, duration: 100 }));
  await open('Clear watch history');
  await pick('Cancel');
  await check('cancelling keeps the watch history', Object.keys(await page.evaluate(() => window.stremioTV.Storage.getLibrary())).length === 1);
  await open('Clear watch history');
  await pick('Clear');
  await check('watch history can be cleared', Object.keys(await page.evaluate(() => window.stremioTV.Storage.getLibrary())).length === 0
    && (await lastToast()) === 'Watch history cleared');

  await page.evaluate(() => { window.__closed = 0; window.close = () => { window.__closed++; }; });
  await open('Exit Stremio TV');
  await pick('Cancel');
  await check('cancelling Exit keeps the app open', (await page.evaluate(() => window.__closed)) === 0);
  await open('Exit Stremio TV');
  await pick('Exit');
  await check('Exit closes the window without a native shell', (await page.evaluate(() => window.__closed)) === 1);
  await page.evaluate(() => { window.shell = { quit: () => { window.__quit = true; } }; });
  await open('Exit Stremio TV');
  await pick('Exit');
  await check('Exit asks the native shell to quit', (await page.evaluate(() => window.__quit)) === true);

  // With libmpv (a stand-in for the native shell's mpv object), the audio
  // output settings appear.
  await page.evaluate(() => {
    window.shell = { mpv: { get: async (name) => (name === 'audio-device-list'
      ? [{ name: 'auto', description: 'Autoselect' }, { name: 'alsa/hdmi:CARD=PCH,DEV=0', description: 'HDMI' }, { name: 'pipewire' }]
      : null) } };
  });
  await show('settings');
  await check('the audio device defaults to the system\'s', (await sub('Audio output device')) === 'System default (PipeWire/PulseAudio)');
  await check('the passthrough pause mode is not offered by an mpv without it',
    (await page.locator('[data-setting="passthrough-pause"]').count()) === 0);
  await open('Audio output device');
  const devices = await page.evaluate(() => [...document.querySelectorAll('.modal .list-item')].map((i) => i.textContent));
  await check('every device but auto is offered once', devices.length === 3 && devices[1] === 'HDMIalsa/hdmi:CARD=PCH,DEV=0' && devices[2] === 'pipewirepipewire', devices.join(' | '));
  await back();
  await check('backing out keeps the default device', (await settings()).audioDevice === 'auto' || !(await settings()).audioDevice);
  await open('Audio output device');
  await pick('HDMI');
  await check('a chosen device is kept and named', (await settings()).audioDevice === 'alsa/hdmi:CARD=PCH,DEV=0'
    && (await sub('Audio output device')) === 'HDMI — alsa/hdmi:CARD=PCH,DEV=0'
    && (await lastToast()) === 'Applies from the next video you play');
  await page.evaluate(() => window.stremioTV.Storage.setSettings({ audioDevice: 'gone' }));
  await show('settings');
  await check('a device that is no longer there is shown by name', (await sub('Audio output device')) === 'gone');
  await open('Surround passthrough');
  await back();
  await check('backing out keeps passthrough off', ((await settings()).audioPassthrough || '') === '');
  await open('Surround passthrough');
  await pick('Dolby Digital, Dolby Digital+');
  await check('a passthrough preset is kept', (await settings()).audioPassthrough === 'ac3,eac3,dts'
    && (await sub('Surround passthrough')).startsWith('Dolby Digital, Dolby Digital+ (incl. Atmos) and DTS.'));
  await page.evaluate(() => { delete window.shell; });
  await show('settings');

  await page.locator('.setting-item', { hasText: 'About' }).dispatchEvent('click');
  await check('About does nothing', (await page.locator('.modal').count()) === 0 && (await title()) === 'Settings');
  await page.locator('.setting-item', { hasText: 'Stremio account' }).dispatchEvent('click');
  await page.waitForTimeout(300);
  await check('Stremio account leads to Add-ons', (await title()) === 'Add-ons', await title());

  // ---- Add-ons ----
  const addonNames = () => page.evaluate(() => [...document.querySelectorAll('.addon-list .li-title')].map((t) => t.firstChild.textContent.trim()));
  await check('the installed addon is listed with what it offers', (await addonNames()).join() === manifest.name
    && (await page.locator('.addon-list .kv-label').last().textContent()).includes('catalog'));

  await page.locator('.btn', { hasText: 'Add addon by URL' }).dispatchEvent('click');
  await back();
  await check('backing out of Add addon adds nothing', (await addonNames()).length === 1);
  await page.locator('.btn', { hasText: 'Add addon by URL' }).dispatchEvent('click');
  await type('127.0.0.1:1/nothing');
  await check('an unreachable addon is reported', (await lastToast()).startsWith('Could not install addon:')
    && (await addonNames()).length === 1);
  await page.locator('.btn', { hasText: 'Add addon by URL' }).dispatchEvent('click');
  await type(`${mockAddon.BASE}/manifest.json`);
  await check('adding the same addon again replaces it', (await lastToast()) === `Installed: ${manifest.name}`
    && (await addonNames()).length === 1);

  const importButton = page.locator('.btn', { hasText: 'Import from Stremio account' });
  await importButton.dispatchEvent('click');
  await back();
  await importButton.dispatchEvent('click');
  await type('me@example.com');
  await back();
  await check('backing out of the import asks nothing of Stremio', api.length === 0);
  await importButton.dispatchEvent('click');
  await type('me@example.com');
  await type('wrong');
  await check('a refused login is reported', (await lastToast()) === 'Import failed: Wrong password' && api.join() === 'Login');
  await importButton.dispatchEvent('click');
  await type('me@example.com');
  await type('secret');
  await check('the account\'s addons are imported and the session ended',
    (await lastToast()) === 'Imported 2 addons from your account'
    && (await addonNames()).join() === `${manifest.name},One,Two`
    && api.slice(1).join() === 'Login,AddonCollectionGet,Logout', api.join());
  await check('an addon without a version or logo shows placeholders',
    (await page.locator('.addon-list .list-item', { hasText: 'Two' }).locator('.kv-label').first().textContent()) === 'v?'
    && (await page.locator('.addon-list .list-item', { hasText: 'Two' }).locator('div.addon-logo').count()) === 1);

  await page.locator('.list-item', { hasText: 'One' }).locator('.btn.danger').dispatchEvent('click');
  await pick('Cancel');
  await check('cancelling Remove keeps the addon', (await addonNames()).includes('One'));
  for (const name of [manifest.name, 'One', 'Two']) {
    await page.locator('.addon-list .list-item', { hasText: name }).locator('.btn.danger').dispatchEvent('click');
    await pick('Remove');
  }
  await check('removing every addon leaves a note', (await addonNames()).length === 0
    && (await page.locator('.addon-list .empty-note').count()) === 1
    && (await lastToast()) === 'Removed Two');

  await page.locator('.btn', { hasText: 'Restore default addons' }).dispatchEvent('click');
  await page.waitForTimeout(500);
  await check('the default addons can be restored', defaults.join() === 'v3-cinemeta,opensubtitles-v3'
    && (await addonNames()).join() === 'v3-cinemeta,opensubtitles-v3'
    && (await lastToast()).startsWith('Default addons restored'));

  // ---- Library ----
  await show('library');
  await check('an empty library says so', (await page.locator('.empty-note').count()) === 1 && (await title()) === 'Library');
  await page.evaluate(() => window.stremioTV.Storage.saveProgress({ type: 'movie', id: 'tt-old', name: 'Older', time: 10, duration: 100 }));
  await page.waitForTimeout(20);
  await page.evaluate(() => window.stremioTV.Storage.saveProgress({ type: 'movie', id: 'tt-new', name: 'Newer', time: 0 }));
  await show('library');
  const cards = await page.evaluate(() => [...document.querySelectorAll('.meta-grid .meta-card')].map((c) => c.textContent));
  await check('the library lists the newest first', cards.length === 2 && cards[0].includes('Newer') && cards[1].includes('Older'), cards.join(' | '));
  await page.locator('.meta-grid .meta-card').first().dispatchEvent('click');
  await page.waitForTimeout(500);
  await check('a library card opens its details', await page.evaluate(() => !!document.querySelector('.screen.detail-screen:not(.hidden)')));

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
