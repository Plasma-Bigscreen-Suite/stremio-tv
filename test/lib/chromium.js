// Finds the Chromium the browser tests drive: CHROMIUM_PATH, a Playwright
// download, or the distribution's package.
const fs = require('fs');
const path = require('path');

function playwrightBuilds(dir) {
  try {
    return fs.readdirSync(dir)
      .filter((d) => d.startsWith('chromium'))
      .flatMap((d) => [
        path.join(dir, d, 'chrome-linux', 'chrome'),
        path.join(dir, d, 'chrome-linux64', 'chrome'),
        path.join(dir, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        path.join(dir, d, 'chrome-linux', 'headless_shell'),
      ]);
  } catch { return []; }
}

function findChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    ...playwrightBuilds(process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers'),
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ }
  }
  throw new Error('No chromium found; set CHROMIUM_PATH');
}

module.exports = { findChromium };
