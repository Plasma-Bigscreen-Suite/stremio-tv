// What the sandbox lets the application do. A new permission is a decision: it is written down
// here as well, and none is broader than its purpose.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('the Flatpak asks for these permissions and no others', () => {
  const manifest = fs.readFileSync(path.join(__dirname, '../../native/packaging/flatpak/io.github.shreyasajj.StremioTV.yml'), 'utf8');
  const block = /^finish-args:\n((?:[ \t]+.*\n)+)/m.exec(manifest)[1];
  const args = [...block.matchAll(/^ {2}- (--\S+)$/gm)].map((m) => m[1]);
  assert.deepEqual(args.filter((a) => !a.startsWith('--env=')).sort(), [
    '--device=all',
    '--filesystem=xdg-run/dvplayer:create',
    '--filesystem=xdg-run/pipewire-0:ro',
    '--own-name=io.github.shreyasajj.StremioTV.Control',
    '--share=ipc',
    '--share=network',
    '--socket=fallback-x11',
    '--socket=pulseaudio',
    '--socket=wayland',
    '--talk-name=org.bigscreen.ExclusiveDisplay',
    '--talk-name=org.freedesktop.ScreenSaver',
  ]);
});
