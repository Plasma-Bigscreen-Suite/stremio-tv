// Runs a long remote-control flow as one node:test test whose checks are
// subtests, so each check is a row in the JUnit report and a failed check
// does not hide the ones after it.
//
//   flow('name', async ({ check, cleanup }) => { await check('label', cond, info); });
const test = require('node:test');
const assert = require('node:assert');

function flow(name, body, options = {}) {
  test(name, options, async (t) => {
    const cleanups = [];
    const check = (label, cond, info = '') =>
      t.test(label, () => assert.ok(cond, info ? `${label} — ${info}` : label));
    try {
      await body({ check, cleanup: (fn) => cleanups.unshift(fn), t });
    } finally {
      for (const fn of cleanups) {
        try { await fn(); } catch (e) { console.error('cleanup failed:', e.message); }
      }
    }
  });
}

module.exports = { flow };
