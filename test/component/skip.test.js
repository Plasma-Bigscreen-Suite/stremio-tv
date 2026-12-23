// The Skip button: chapters from the player, timestamps from the online
// source, and the button's behaviour with the remote, in headless Chromium
// through the simulated native shell.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');
const installFakeNativeShell = require('../lib/fake-native-shell.js');

const UI_PORT = 8103;
const STREAM = `${mockAddon.BASE}/sample.webm`;

async function start(cleanup, settings = {}) {
  const session = await openUi({ uiPort: UI_PORT, cleanup });
  const { page } = session;
  await page.addInitScript(installFakeNativeShell);
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base, extra]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off', castEnabled: false, ...extra }));
  }, [manifest, mockAddon.BASE, settings]);
  await page.goto(session.url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });
  return session;
}

flow('the file\'s chapters reach the player', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage } = await start(cleanup);
  const chapters = [{ title: 'Intro', time: 5 }, { title: 'Part 1', time: 60 }];
  const result = await page.evaluate(async ([url, list]) => {
    const { MpvVideo } = await import('/ui/js/mpv-video.js');
    const video = new MpvVideo();
    const seen = [];
    video.addEventListener('chapterschange', () => seen.push(video.chapters.length));
    const loaded = () => new Promise((resolve) => video.addEventListener('loadedmetadata', resolve, { once: true }));
    const before = video.chapters;
    window.__fakeMpv.chapters = list;
    video.src = url;
    await loaded();
    const first = video.chapters;
    window.__fakeMpv.chapters = [];
    video.src = url + '?again';
    const reset = video.chapters;
    await loaded();
    const second = video.chapters;
    window.__fakeMpv.emit('chapter-list', 'nonsense');
    const junk = video.chapters;
    video.destroy();
    return { before, first, reset, second, junk, seen };
  }, [STREAM, chapters]);
  await check('a new player has no chapters', Array.isArray(result.before) && result.before.length === 0);
  await check('the chapters mpv reports are the video\'s chapters', JSON.stringify(result.first) === JSON.stringify(chapters), JSON.stringify(result.first));
  await check('chapters are announced', result.seen[0] === 2, JSON.stringify(result.seen));
  await check('another file starts without the last one\'s chapters', result.reset?.length === 0 && result.second?.length === 0);
  await check('a chapter list that is not a list counts as none', Array.isArray(result.junk) && result.junk.length === 0);
  await saveJsCoverage();
  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '));
});
