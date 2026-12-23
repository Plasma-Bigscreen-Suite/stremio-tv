const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('the installed updater applies only a verified Flatpak bundle', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stremio-update-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stub = (name, script) => fs.writeFileSync(path.join(home, name), '#!/bin/sh\n' + script, { mode: 0o755 });
  stub('systemctl', 'exit 0\n');
  stub('flatpak', `case "$1" in
    info) printf 'Version: 1.0.0\\nArch: x86_64\\n' ;;
    install) touch "$HOME/installed" ;;
    *) exit 1 ;;
  esac\n`);
  stub('curl', `case "$1" in
    -fsSLI) echo 'https://github.com/example/releases/tag/v2.0.0' ;;
    *) while [ "$1" != -o ]; do shift; done
       case "$3" in
         */SHA256SUMS) cp "$HOME/manifest" "$2" ;;
         */stremio-tv-x86_64.flatpak) printf bundle > "$2" ;;
         *) exit 1 ;;
       esac ;;
  esac\n`);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), PATH: home + ':' + process.env.PATH };
  const installer = path.resolve(__dirname, '../../native/packaging/auto-update/install.sh');
  const setup = spawnSync('sh', [installer], { env });
  assert.equal(setup.status, 0, setup.stderr.toString());
  const update = () => spawnSync(path.join(home, '.local/bin/stremio-tv-update'), [], { env });
  const bundle = 'stremio-tv-x86_64.flatpak';
  const hash = createHash('sha256').update('bundle').digest('hex');
  const manifest = path.join(home, 'manifest');
  for (const contents of [null, hash + '  other.flatpak\n', '0'.repeat(64) + '  ' + bundle + '\n']) {
    if (contents !== null) fs.writeFileSync(manifest, contents);
    assert.notEqual(update().status, 0);
    assert.equal(fs.existsSync(path.join(home, 'installed')), false);
  }
  fs.writeFileSync(manifest, hash + '  ' + bundle + '\n');
  const verified = update();
  assert.equal(verified.status, 0, verified.stderr.toString());
  assert.equal(fs.existsSync(path.join(home, 'installed')), true);
});

test('the updater answers a request from the app and can be forced', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stremio-update-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stub = (name, script) => fs.writeFileSync(path.join(home, name), '#!/bin/sh\n' + script, { mode: 0o755 });
  stub('systemctl', 'echo "$@" >> "$HOME/systemctl.log"\n');
  stub('flatpak', `case "$1" in
    info) printf 'Version: 1.0.0\\nArch: x86_64\\n' ;;
    install) [ ! -e "$HOME/broken" ] && echo x >> "$HOME/installed" ;;
    *) exit 1 ;;
  esac\n`);
  stub('curl', `case "$1" in
    -fsSLI) echo "https://github.com/example/releases/tag/v$(cat "$HOME/latest")" ;;
    *) while [ "$1" != -o ]; do shift; done
       case "$3" in
         */SHA256SUMS) cp "$HOME/manifest" "$2" ;;
         */stremio-tv-x86_64.flatpak) printf bundle > "$2" ;;
         *) exit 1 ;;
       esac ;;
  esac\n`);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), PATH: home + ':' + process.env.PATH };
  const installer = path.resolve(__dirname, '../../native/packaging/auto-update/install.sh');
  assert.equal(spawnSync('sh', [installer], { env }).status, 0);
  const units = path.join(home, 'config/systemd/user');
  const watched = fs.readFileSync(path.join(units, 'stremio-tv-update.path'), 'utf8');
  assert.match(watched, /PathExists=%h\/\.var\/app\/io\.github\.shreyasajj\.StremioTV\/cache\/stremio-tv-update\.request/);
  assert.match(watched, /Unit=stremio-tv-update\.service/);
  assert.match(fs.readFileSync(path.join(home, 'systemctl.log'), 'utf8'), /enable --now stremio-tv-update\.timer stremio-tv-update\.path/);

  const state = path.join(home, '.var/app/io.github.shreyasajj.StremioTV/cache');
  fs.mkdirSync(state, { recursive: true });
  const request = path.join(state, 'stremio-tv-update.request');
  const status = path.join(state, 'stremio-tv-update.status');
  const installs = () => (fs.existsSync(path.join(home, 'installed')) ? fs.readFileSync(path.join(home, 'installed'), 'utf8').length / 2 : 0);
  const update = (...args) => spawnSync(path.join(home, '.local/bin/stremio-tv-update'), args, { env });
  const ask = (what) => {
    fs.writeFileSync(request, what + '\n');
    const run = update();
    assert.equal(fs.existsSync(request), false, 'the request is taken');
    return { code: run.status, answer: fs.readFileSync(status, 'utf8') };
  };
  fs.writeFileSync(path.join(home, 'manifest'), createHash('sha256').update('bundle').digest('hex') + '  stremio-tv-x86_64.flatpak\n');

  // Already the newest: says so, installs nothing.
  fs.writeFileSync(path.join(home, 'latest'), '1.0.0');
  assert.deepEqual(ask('check'), { code: 0, answer: 'current 1.0.0\n' });
  assert.equal(installs(), 0);
  // Forced from the app: the same release is installed again.
  assert.deepEqual(ask('force'), { code: 0, answer: 'installed 1.0.0\n' });
  assert.equal(installs(), 1);
  // Forced by hand: installed again, and with no request there is no answer to write.
  fs.rmSync(status);
  assert.equal(update('--force').status, 0);
  assert.equal(installs(), 2);
  assert.equal(fs.existsSync(status), false);
  // A newer release on request.
  fs.writeFileSync(path.join(home, 'latest'), '2.0.0');
  assert.deepEqual(ask('check'), { code: 0, answer: 'installed 2.0.0\n' });
  assert.equal(installs(), 3);

  // Failures are answered too: a bad checksum, Flatpak refusing, no release to read.
  fs.writeFileSync(path.join(home, 'manifest'), '0'.repeat(64) + '  stremio-tv-x86_64.flatpak\n');
  const unverified = ask('check');
  assert.equal(unverified.code, 1);
  assert.match(unverified.answer, /^failed Missing or incorrect checksum/);
  fs.writeFileSync(path.join(home, 'manifest'), createHash('sha256').update('bundle').digest('hex') + '  stremio-tv-x86_64.flatpak\n');
  fs.writeFileSync(path.join(home, 'broken'), '');
  assert.match(ask('check').answer, /^failed Flatpak could not install/);
  fs.rmSync(path.join(home, 'latest'));
  assert.match(ask('check').answer, /^failed /);
  assert.equal(installs(), 3);

  assert.equal(spawnSync('sh', [installer, '--remove'], { env }).status, 0);
  assert.deepEqual(fs.readdirSync(units), []);
});
