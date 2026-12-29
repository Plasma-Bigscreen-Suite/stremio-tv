// Watched bars: the player records how far each episode was played, and a
// season list shows a bar on every one of them.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');
const installFakeNativeShell = require('../lib/fake-native-shell.js');

const UI_PORT = 8102;
const SERIES = { type: 'series', id: 'mock:series1', name: 'Mock Series' };

flow('watched bars per episode', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  await page.addInitScript(installFakeNativeShell);
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off', castEnabled: false }));
  }, [manifest, mockAddon.BASE]);
  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  const stored = (key) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || '{}'), key);
  const open = (ctx) => page.evaluate(async (c) => (await import('/ui/js/player.js')).openPlayer(c), ctx);
  const close = () => page.evaluate(async () => (await import('/ui/js/player.js')).closePlayer());
  const loaded = () => page.waitForFunction(() => window.__fakeMpv.state.duration > 0 && window.__fakeMpv.state.time > 0, null, { timeout: 5000 });
  const seek = (t) => page.evaluate((s) => window.shell.mpv.command('seek', s, 'absolute'), t);
  const play = async (videoId, to) => {
    await open({ url: `${mockAddon.BASE}/sample.webm`, meta: SERIES, videoId, videoLabel: videoId });
    await loaded();
    await seek(to);
    await page.waitForTimeout(150);
    await close();
  };
  // Bar width per episode, in percent; null where there is no bar.
  const bars = () => page.evaluate(() => Object.fromEntries(
    [...document.querySelectorAll('.screen:not(.hidden) .episode-item')].map((item) => {
      const fill = item.querySelector('.progress-strip > div');
      return [item.dataset.videoId, fill ? parseInt(fill.style.width, 10) : null];
    })));
  const detail = async () => {
    await page.evaluate(() => window.stremioTV.router.show('detail', { type: 'series', id: 'mock:series1' }));
    await page.waitForSelector('.screen:not(.hidden) .episode-item', { timeout: 5000 });
  };

  // ---- the player records each episode (the fake file is 1800 s long) ----
  await play('mock:series1:1:1', 1700);
  await play('mock:series1:1:2', 450);
  const watched = (await stored('stv.watched'))['series:mock:series1'] || {};
  await check('each played episode has its own record', Math.round(watched['mock:series1:1:1']?.time / 10) === 170
    && Math.round(watched['mock:series1:1:2']?.time / 10) === 45 && watched['mock:series1:1:1']?.done === true
    && !watched['mock:series1:1:2']?.done, JSON.stringify(watched));
  await check('the title keeps its single library record, of the episode played last',
    (await stored('stv.library'))['series:mock:series1']?.videoId === 'mock:series1:1:2');

  // ---- the season list ----
  await detail();
  let b = await bars();
  await check('a watched episode has a full bar', b['mock:series1:1:1'] === 100, JSON.stringify(b));
  await check('a started episode has a bar up to where it stopped', b['mock:series1:1:2'] === 25, JSON.stringify(b));
  await check('an episode never played has no bar', b['mock:series1:1:3'] === null, JSON.stringify(b));

  // Playing a watched episode again from the start does not shrink its bar.
  await play('mock:series1:1:1', 60);
  await detail();
  b = await bars();
  await check('a full bar stays full', b['mock:series1:1:1'] === 100, JSON.stringify(b));

  // An episode only the library record knows (played before bars were kept).
  await page.evaluate(() => {
    localStorage.removeItem('stv.watched');
    const lib = JSON.parse(localStorage.getItem('stv.library'));
    Object.assign(lib['series:mock:series1'], { videoId: 'mock:series1:1:3', time: 900, duration: 1800 });
    localStorage.setItem('stv.library', JSON.stringify(lib));
  });
  await detail();
  b = await bars();
  await check('the episode in the library record keeps its bar', b['mock:series1:1:3'] === 50 && b['mock:series1:1:1'] === null, JSON.stringify(b));

  // A damaged store must not break the title page.
  await page.evaluate(() => localStorage.setItem('stv.watched', '"nope"'));
  await detail();
  await check('a damaged watched store still shows the season', Object.keys(await bars()).length >= 3);

  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
