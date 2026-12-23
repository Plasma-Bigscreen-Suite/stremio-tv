// Left and Right inside a row of cards in headless Chromium: a row scrolled
// along keeps its earlier cards under the nav rail, and Left walks back
// through them before it reaches the rail.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8093;

flow('rows: Left walks back through a scrolled row', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
    // Continue Watching takes the first row, so the poster row below it is
    // the one in the middle lane.
    const lib = {};
    for (let i = 1; i <= 3; i++) {
      lib[`movie:mock:movie${i}`] = { type: 'movie', id: `mock:movie${i}`, name: `Movie ${i}`, time: 100, duration: 1000, updatedAt: Date.now() - i };
    }
    localStorage.setItem('stv.library', JSON.stringify(lib));
  }, [manifest, mockAddon.BASE]);
  const openHome = async () => {
    await page.goto(url);
    await page.waitForSelector('.meta-card', { timeout: 10000 });
    await page.waitForTimeout(400);
    // The second row sits in the middle lane, level with the rail's icons:
    // there a card scrolled under the rail is further away than the rail is.
    await press('ArrowDown', 1, 800);
  };

  const press = async (k, times = 1, wait = 150) => {
    for (let i = 0; i < times; i++) { await page.keyboard.press(k); await page.waitForTimeout(wait); }
  };
  // The focused card's place in its row, or 'rail' / the element's class.
  const where = () => page.evaluate(() => {
    const a = document.activeElement;
    if (a.closest('#sidebar')) return 'rail';
    const row = a.closest('.meta-row');
    return row ? [...row.children].indexOf(a) : a.className;
  });
  // Every card from `from` back to the first, in the order Left should visit them.
  const back = (from) => Array.from({ length: from }, (_, i) => from - 1 - i);

  await openHome();
  const first = await where();
  await press('ArrowRight', 5);
  await page.waitForTimeout(800);
  const far = await where();
  await check('Right moves along the row', far === first + 5, `${first} -> ${far}`);
  const scrolled = await page.evaluate(() => document.activeElement.closest('.meta-row').scrollLeft);
  await check('the row has scrolled its first cards under the rail', scrolled > 300, String(scrolled));
  const slow = [];
  for (let i = 0; i <= far; i++) { await press('ArrowLeft', 1, 900); slow.push(await where()); }
  await check('Left visits every earlier card before the rail', JSON.stringify(slow) === JSON.stringify([...back(far), 'rail']), JSON.stringify(slow));

  // The same with the presses coming faster than the row scrolls.
  await saveJsCoverage();
  await openHome();
  await press('ArrowRight', 5, 40);
  const quick = [];
  for (let i = 0; i < far; i++) { await press('ArrowLeft', 1, 40); quick.push(await where()); }
  await check('quick Left presses also visit every card', JSON.stringify(quick) === JSON.stringify(back(far)), JSON.stringify(quick));

  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));
  await saveJsCoverage();
});
