// First start in headless Chromium, with nothing stored yet: the default addons
// (Cinemeta, OpenSubtitles) are fetched once. Both outcomes are driven here with
// stand-ins for strem.io, so they never depend on the network:
//  - the fetch fails: the error toast, and with more than one profile the
//    required "Who's watching?" choice before Home;
//  - the fetch succeeds: both addons installed, no error, one profile straight in.
// Every request that leaves 127.0.0.1 is answered here, so none reaches the network.
//   npm run test:component

const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8094;
const CINEMETA = 'https://v3-cinemeta.strem.io/manifest.json';
const OPENSUBTITLES = 'https://opensubtitles-v3.strem.io/manifest.json';
const FAILED = 'Could not reach the default addons';

// Answers every request that is not for the local servers: the handler's reply,
// or a refusal; each one is recorded.
async function offline(page, handler = () => null) {
  const seen = [];
  await page.context().route((url) => url.hostname !== '127.0.0.1', async (route) => {
    const url = route.request().url();
    seen.push(url);
    const reply = handler(url);
    if (reply) await route.fulfill(reply);
    else await route.abort('internetdisconnected');
  });
  return seen;
}

function state(page) {
  return page.evaluate(() => ({
    toasts: [...document.querySelectorAll('#toast-root .toast')].map((t) => ({ text: t.textContent, error: t.classList.contains('error') })),
    gate: document.querySelector('.profile-gate .profile-gate-title')?.textContent || '',
    tiles: [...document.querySelectorAll('.profile-gate [data-profile]')].map((t) => t.dataset.profile),
    addons: JSON.parse(localStorage.getItem('stv.addons') || '[]').map((a) => a.manifest.id),
    firstRunDone: localStorage.getItem('stv.firstRunDone'),
    screen: window.stremioTV?.router.current(),
    profile: document.getElementById('sidebar-profile')?.textContent,
  }));
}

flow('first start without the default addons', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  const seen = await offline(page);
  // Two profiles and no addons: nothing installed, nothing marked done.
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('stv.profiles', JSON.stringify([{ id: 'main', name: 'Main' }, { id: 'kid', name: 'Kid' }]));
  });

  await page.goto(url);
  await page.waitForSelector('.profile-gate', { timeout: 20000 });
  let s = await state(page);
  await check('the default addons were asked for', seen.includes(CINEMETA) && seen.includes(OPENSUBTITLES), JSON.stringify(seen));
  await check('first start is announced', s.toasts.some((t) => t.text.startsWith('First start')), JSON.stringify(s.toasts));
  await check('the failure is shown as an error toast',
    s.toasts.some((t) => t.error && t.text.startsWith(FAILED)), JSON.stringify(s.toasts));
  await check('no addon is installed', s.addons.length === 0, JSON.stringify(s.addons));
  await check('first start is not tried again', s.firstRunDone === '1');
  await check('who is watching is asked before Home', s.gate === 'Who’s watching?' && s.screen !== 'home',
    `${s.gate} / ${s.screen}`);
  await check('both profiles and Guest are offered',
    ['main', 'kid', 'guest'].every((id) => s.tiles.includes(id)), JSON.stringify(s.tiles));

  await page.locator('.profile-gate [data-profile="kid"]').dispatchEvent('click');
  await page.waitForFunction(() => !document.querySelector('.profile-gate') && window.stremioTV.router.current() === 'home');
  s = await state(page);
  await check('the chosen profile lands on Home', s.screen === 'home' && s.profile === 'Kid', `${s.screen} / ${s.profile}`);

  // A second start does not fetch the defaults again.
  const before = seen.length;
  await saveJsCoverage();
  await page.reload();
  await page.waitForSelector('.profile-gate', { timeout: 20000 });
  s = await state(page);
  await check('a later start asks nothing of strem.io',
    !seen.slice(before).some((u) => new URL(u).hostname.endsWith('.strem.io')), JSON.stringify(seen.slice(before)));
  await check('and shows no addon error', !s.toasts.some((t) => t.text.startsWith(FAILED)), JSON.stringify(s.toasts));

  await saveJsCoverage();
  await check('no page errors', pageErrors.length === 0, pageErrors.join('; '));
});

flow('first start with the default addons', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  // Stand-in manifests with nothing for Home to fetch.
  const manifest = (id, name) => ({ id, version: '1.0.0', name, types: ['movie'], catalogs: [], resources: ['meta'] });
  const seen = await offline(page, (u) => ({
    [CINEMETA]: { json: manifest('com.linvo.cinemeta', 'Cinemeta') },
    [OPENSUBTITLES]: { json: manifest('org.stremio.opensubtitlesv3', 'OpenSubtitles v3') },
  })[u]);

  await page.goto(url);
  await page.waitForFunction(() => window.stremioTV?.router.current() === 'home', null, { timeout: 20000 });
  const s = await state(page);
  await check('the default addons were asked for', seen.includes(CINEMETA) && seen.includes(OPENSUBTITLES), JSON.stringify(seen));
  await check('first start is announced', s.toasts.some((t) => t.text.startsWith('First start')), JSON.stringify(s.toasts));
  await check('both default addons are installed',
    s.addons.includes('com.linvo.cinemeta') && s.addons.includes('org.stremio.opensubtitlesv3'), JSON.stringify(s.addons));
  await check('no error toast', !s.toasts.some((t) => t.error), JSON.stringify(s.toasts));
  await check('first start is marked done', s.firstRunDone === '1');
  await check('the one profile goes straight to Home', !s.gate && s.screen === 'home' && s.profile === 'Main',
    `${s.gate} / ${s.screen} / ${s.profile}`);

  await saveJsCoverage();
  await check('no page errors', pageErrors.length === 0, pageErrors.join('; '));
});
