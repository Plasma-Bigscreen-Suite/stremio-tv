// What the browser tests share: the UI's static server, the mock addon,
// a headless Chromium page with its uncaught errors collected, and the
// page's JavaScript coverage saved when the test ends.
const { chromium } = require('playwright-core');
const staticServer = require('./static-server.js');
const mockAddon = require('./mock-addon.js');
const { findChromium } = require('./chromium.js');
const { saveCoverage } = require('./browser-coverage.js');

const closeServer = (server) => new Promise((resolve) => {
  server.closeAllConnections?.();
  server.close(() => resolve());
});

async function openUi({ uiPort, addonOptions, launchArgs = [], pageOptions = {}, cleanup }) {
  const ui = staticServer.createServer().listen(uiPort);
  const addon = mockAddon.createServer(addonOptions).listen(mockAddon.PORT);
  cleanup(() => Promise.all([closeServer(ui), closeServer(addon)]));

  const browser = await chromium.launch({
    executablePath: findChromium(),
    headless: !process.env.HEADED,
    args: ['--no-sandbox', ...launchArgs],
  });
  cleanup(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, ...pageOptions });
  const pageErrors = [];
  page.on('pageerror', (e) => { console.log('PAGE ERROR:', e.message); pageErrors.push(e.message); });

  // Precise coverage straight from the DevTools protocol: the counts of a
  // document go away with it, so they are kept before a reload as well as
  // at the end of the flow (each call takes the counts since the last).
  const measured = !!process.env.NODE_V8_COVERAGE;
  let cdp = null;
  if (measured) {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  }
  const saveJsCoverage = async () => {
    if (measured) saveCoverage((await cdp.send('Profiler.takePreciseCoverage')).result);
  };
  return { page, browser, pageErrors, saveJsCoverage, url: `http://127.0.0.1:${uiPort}/ui/index.html` };
}

module.exports = { openUi };
