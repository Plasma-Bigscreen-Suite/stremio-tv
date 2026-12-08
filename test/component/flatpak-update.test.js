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
