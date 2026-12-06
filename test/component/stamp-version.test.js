// native/packaging/stamp-version.sh, as the release build runs it, on a copy of the files it
// rewrites: CMake's project() version and the metainfo's newest <release>.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const META = 'io.github.shreyasajj.StremioTV.metainfo.xml';

function copy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
  fs.mkdirSync(path.join(dir, 'native', 'packaging'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'native', 'CMakeLists.txt'), path.join(dir, 'native', 'CMakeLists.txt'));
  for (const f of ['stamp-version.sh', META])
    fs.copyFileSync(path.join(ROOT, 'native', 'packaging', f), path.join(dir, 'native', 'packaging', f));
  const read = () => ({
    cmake: fs.readFileSync(path.join(dir, 'native', 'CMakeLists.txt'), 'utf8'),
    meta: fs.readFileSync(path.join(dir, 'native', 'packaging', META), 'utf8'),
  });
  const stamp = (...args) => spawnSync('sh', [path.join(dir, 'native', 'packaging', 'stamp-version.sh'), ...args],
    { encoding: 'utf8' });
  return { dir, read, stamp, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const releases = (meta) => [...meta.matchAll(/<release version="([^"]+)" date="([^"]+)"\/>/g)].map((m) => `${m[1]} ${m[2]}`);

test('writes the version into project() and as the first <release>', () => {
  const t = copy();
  try {
    const run = t.stamp('1.2.3', '2027-01-02');
    assert.strictEqual(run.status, 0, run.stderr);
    assert.match(run.stdout, /Stamped 1\.2\.3 \(2027-01-02\)/);
    const { cmake, meta } = t.read();
    assert.match(cmake, /^project\(StremioTVNative VERSION 1\.2\.3 /m);
    assert.strictEqual(releases(meta)[0], '1.2.3 2027-01-02');
  } finally { t.done(); }
});

test('stamping twice leaves one entry for the version', () => {
  const t = copy();
  try {
    assert.strictEqual(t.stamp('1.2.3', '2027-01-02').status, 0);
    const once = t.read();
    assert.strictEqual(t.stamp('1.2.3', '2027-01-02').status, 0);
    assert.deepStrictEqual(t.read(), once);
    assert.strictEqual(releases(once.meta).filter((r) => r.startsWith('1.2.3 ')).length, 1);
  } finally { t.done(); }
});

test('replaces an older entry of the same version instead of duplicating it', () => {
  const t = copy();
  try {
    const before = releases(t.read().meta);
    assert.ok(before.some((r) => r.startsWith('0.9.0 ')), 'the metainfo lists 0.9.0');
    assert.strictEqual(t.stamp('0.9.0', '2027-03-04').status, 0);
    const after = releases(t.read().meta);
    assert.strictEqual(after[0], '0.9.0 2027-03-04');
    assert.strictEqual(after.filter((r) => r.startsWith('0.9.0 ')).length, 1);
    assert.strictEqual(after.length, before.length);
  } finally { t.done(); }
});

test('rejects versions that are not MAJOR.MINOR.PATCH and changes nothing', () => {
  const t = copy();
  try {
    const before = t.read();
    for (const bad of [[], ['v1.2.3'], ['1.2'], ['1.2.3-rc1'], ['1.2.3\n4.5.6']]) {
      const run = t.stamp(...bad);
      assert.strictEqual(run.status, 2, `${JSON.stringify(bad)}: ${run.stdout}${run.stderr}`);
      assert.match(run.stderr, /usage: .* MAJOR\.MINOR\.PATCH/);
    }
    assert.deepStrictEqual(t.read(), before);
  } finally { t.done(); }
});

test('uses the given date, else today in UTC', () => {
  const t = copy();
  try {
    assert.strictEqual(t.stamp('2.0.0').status, 0);
    const today = new Date().toISOString().slice(0, 10);
    assert.strictEqual(releases(t.read().meta)[0], `2.0.0 ${today}`);
  } finally { t.done(); }
});
