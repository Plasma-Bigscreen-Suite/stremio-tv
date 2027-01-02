// A player page that stands still while it is compared with another one.
const fs = require('fs');
const path = require('path');

// A comparison can take longer than the player waits before it hides the controls, seeks, or takes OK
// and Back away from the skip button: those waits never end, and the clock stands still.
async function holdWaits(page) {
  const held = [['player', 'AUTOHIDE_MS'], ['player', 'SEEK_COMMIT_MS'], ['skipbutton', 'HOLD_OK_MS']].map(([file, name]) =>
    Number(fs.readFileSync(path.join(__dirname, `../../ui/js/${file}.js`), 'utf8').match(new RegExp(`const ${name} = (\\d+);`))[1]));
  await page.evaluate((waits) => {
    const real = window.setTimeout, now = Date.now();
    window.setTimeout = (fn, ms, ...more) => real(fn, waits.includes(ms) ? 1e6 : ms, ...more);
    Date.now = () => now;
  }, held);
}

// Movements are over; the flash and the turning ring stand still 250 ms in.
const holdAnimations = (page) => page.evaluate(() => document.getAnimations().forEach((a) => {
  if (a.effect.getTiming().iterations === Infinity || a.animationName === 'flash') { a.pause(); a.currentTime = 250; } else a.finish();
}));

module.exports = { holdWaits, holdAnimations };
