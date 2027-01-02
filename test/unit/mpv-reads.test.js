// Reading an mpv property on the main thread must never wait for the video output: with a render loop
// that draws on that thread it costs pictures of the film. MpvController refuses those properties
// (native/tests/tst_mpv.cpp); here, that nobody goes around it and nobody asks for one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const sources = (dir, ends) => fs.readdirSync(path.join(ROOT, dir)).filter((f) => ends.test(f))
  .map((f) => [`${dir}/${f}`, fs.readFileSync(path.join(ROOT, dir, f), 'utf8')]);
const native = sources('native', /\.(cpp|h|qml|js)$/);
const controller = native.find(([file]) => file === 'native/mpvcontroller.cpp')[1];
const refused = controller.match(/kAsksTheOutput = \{([^}]*)\}/)[1].match(/[\w-]+/g);

test('libmpv is read in one place, and by the HDR surface on its own thread', () => {
  const reads = native.flatMap(([file, text]) => [...text.matchAll(/mpv_get_property\w*\s*\(/g)].map((m) => `${file} ${m[0]}`))
    .filter((read) => !read.includes('_async'));
  assert.deepEqual(reads, ['native/hdrsurface.cpp mpv_get_property_string(', 'native/mpvcontroller.cpp mpv_get_property(']);
});

test('no command is waited for but the stop at the end', () => {
  const waits = native.flatMap(([file, text]) => [...text.matchAll(/mpv_command(_node|_string|_ret)?\s*\(/g)].map((m) => `${file} ${m[0]}`));
  assert.deepEqual(waits, ['native/mpvcontroller.cpp mpv_command(']);
  assert.match(controller, /"stop", nullptr \};\s*mpv_command\(/);
});

test('nothing asks for a property of the video output', () => {
  assert.ok(refused.includes('vo-passes'));
  const asked = [...native, ...sources('ui/js', /\.js$/)].flatMap(([file, text]) => {
    const rest = file === 'native/mpvcontroller.cpp' ? text.replace(/kAsksTheOutput = \{[^}]*\}/, '') : text;
    return refused.filter((name) => new RegExp(`['"]${name}(/[^'"]*)?['"]`).test(rest)).map((name) => `${file} ${name}`);
  });
  assert.deepEqual(asked, []);
});
