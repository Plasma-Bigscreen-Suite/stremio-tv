// Home Assistant glue (ui/js/homeassistant.js): settings shape, command
// parsing and routing, status wording; the shell is a recording stand-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const { installLocalStorage } = require('../lib/unit-env.js');

const store = installLocalStorage();
let instance = 0;
const fresh = () => { store.clear(); delete globalThis.window; return import(`../../ui/js/homeassistant.js?${++instance}`); };

function fakeShell({ bridge = true } = {}) {
  const calls = [];
  let onCommand = null;
  globalThis.window = {
    shell: {
      homeAssistant: {
        configure: (s) => calls.push(['configure', s]),
        publish: (s) => calls.push(['publish', s]),
        onCommand: (cb) => { onCommand = cb; },
      },
      bridge: bridge ? { publish: (s) => calls.push(['bridge', s]) } : null,
    },
  };
  return { calls, command: (raw) => onCommand(raw) };
}

test('commands: the four words and a signed seek, anything else is refused', async () => {
  const { parseCommand } = await fresh();
  for (const word of ['play', 'pause', 'toggle', 'stop']) assert.deepEqual(parseCommand(word), { action: word });
  assert.deepEqual(parseCommand('  PAUSE \n'), { action: 'pause' });
  assert.deepEqual(parseCommand('seek:+30'), { action: 'seek', by: 30 });
  assert.deepEqual(parseCommand('seek:-10'), { action: 'seek', by: -10 });
  for (const bad of ['seek:30', 'seek:+123456', 'seek:+1.5', 'rewind', '', null, undefined, 'play; stop']) {
    assert.equal(parseCommand(bad), null, String(bad));
  }
});

test('the box name becomes a safe topic segment', async () => {
  const { sanitizeBox } = await fresh();
  assert.equal(sanitizeBox(' Living Room! '), 'living_room');
  assert.equal(sanitizeBox('__den__'), 'den');
  assert.equal(sanitizeBox('a/b#c+d'), 'a_b_c_d');
  assert.equal(sanitizeBox(''), 'living_room');
  assert.equal(sanitizeBox('///'), 'living_room');
  assert.equal(sanitizeBox('x'.repeat(100)).length, 64);
});

test('settings are handed to the shell in its shape', async () => {
  const { brokerSettings } = await fresh();
  assert.deepEqual(brokerSettings({ haEnabled: 1, haHost: ' 10.0.0.2 ', haPort: '8883', haUsername: 'u', haPassword: 'p', haBox: 'Den' }),
    { enabled: true, host: '10.0.0.2', port: 8883, username: 'u', password: 'p', box: 'den' });
  // stored settings, with defaults: off, no broker, the standard port
  assert.deepEqual(brokerSettings(), { enabled: false, host: '', port: 1883, username: '', password: '', box: 'living_room' });
  assert.equal(brokerSettings({ haPort: 'abc' }).port, 1883);
});

test('without a native shell nothing is configured or published', async () => {
  const ha = await fresh();
  globalThis.window = {};
  assert.equal(ha.haAvailable(), false);
  ha.applyHomeAssistant();
  ha.publishState(ha.IDLE_STATE);
  ha.initHomeAssistant();
  assert.equal(ha.runPlayerCommand({ action: 'play' }), false);
});

test('boot configures the link, reports idle and routes commands to the player', async () => {
  const ha = await fresh();
  const shell = fakeShell();
  store.setItem('stv.settings', JSON.stringify({ haEnabled: true, haHost: 'broker' }));
  ha.initHomeAssistant();
  assert.equal(ha.haAvailable(), true);
  assert.deepEqual(shell.calls[0], ['configure', { enabled: true, host: 'broker', port: 1883, username: '', password: '', box: 'living_room' }]);
  assert.deepEqual(shell.calls[1], ['bridge', ha.IDLE_STATE]);
  assert.deepEqual(shell.calls[2], ['publish', ha.IDLE_STATE]);

  // no player open: commands are dropped
  shell.command('pause');
  const seen = [];
  ha.setCommandHandler((cmd) => { seen.push(cmd); return cmd.action !== 'stop'; });
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try { shell.command('volume up'); } finally { console.warn = warn; }
  assert.equal(warnings.length, 1);
  shell.command('seek:+30');
  shell.command('toggle');
  assert.deepEqual(seen, [{ action: 'seek', by: 30 }, { action: 'toggle' }]);
  // the bridge's commands say whether the player took them
  assert.equal(ha.runPlayerCommand({ action: 'play' }), true);
  assert.equal(ha.runPlayerCommand({ action: 'stop' }), false);
  ha.setCommandHandler(() => {});
  assert.equal(ha.runPlayerCommand({ action: 'pause' }), true, 'nothing to say means done');
  ha.setCommandHandler(null);
  assert.equal(ha.runPlayerCommand({ action: 'play' }), false);
});

test('the bridge gets extra fields that Home Assistant does not', async () => {
  const ha = await fresh();
  const shell = fakeShell();
  ha.publishState({ state: 'playing', title: 'T' }, { content_id: 'tt1' });
  assert.deepEqual(shell.calls, [
    ['bridge', { state: 'playing', title: 'T', content_id: 'tt1' }],
    ['publish', { state: 'playing', title: 'T' }],
  ]);
  const withoutBridge = fakeShell({ bridge: false });
  ha.publishState({ state: 'idle' });
  assert.deepEqual(withoutBridge.calls, [['publish', { state: 'idle' }]]);
});

test('the status line says where the link stands', async () => {
  const { statusText } = await fresh();
  const on = { haEnabled: true, haHost: 'broker', haPort: 8883 };
  assert.equal(statusText(null, { haEnabled: false }), 'Off');
  assert.equal(statusText(null, { haEnabled: true, haHost: '' }), 'On, but no broker yet: set it up below');
  assert.equal(statusText({ state: 'connected' }, on), 'Connected to broker:8883');
  assert.equal(statusText({ state: 'error', error: 'Wrong password' }, on), 'Wrong password');
  assert.equal(statusText({ state: 'error' }, on), 'Could not connect');
  assert.equal(statusText({ state: 'off' }, on), 'Starting…');
  assert.equal(statusText({ state: 'connecting' }, { ...on, haPort: '' }), 'Connecting to broker:1883…');
  assert.equal(statusText(undefined), 'Off'); // stored settings: off by default
});
