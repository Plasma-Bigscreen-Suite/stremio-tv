// MPRIS checks for the native end-to-end test: the real binary on the test's private bus.
// Called once from native-test.js, with the player closed.
const { execFile, spawn } = require('child_process');
const { randomUUID } = require('crypto');

const DEST = 'org.mpris.MediaPlayer2.io.github.shreyasajj.StremioTV';
const PATH = '/org/mpris/MediaPlayer2';
const ROOT = 'org.mpris.MediaPlayer2';
const PLAYER = 'org.mpris.MediaPlayer2.Player';
const PROPS = 'org.freedesktop.DBus.Properties';
const TRACK = /^\/io\/github\/shreyasajj\/StremioTV\/Track\/[0-9a-f]{40}$/;

const dbusSend = (args) => new Promise((resolve) => execFile('dbus-send',
  ['--session', '--print-reply', '--reply-timeout=5000', ...args],
  (error, stdout, stderr) => resolve({ ok: !error, out: String(stdout), err: String(stderr) })));
const send = (member, ...args) => dbusSend([`--dest=${DEST}`, PATH, member, ...args]);

// dbus-send prints typed values: string "x", int64 5, int32 2, double 1.5, boolean true,
// object path "/x". Containers come back as their type name only.
const VALUE = /(object path|[a-z0-9]+) ("(?:[^"\\]|\\.)*"|\S+)/;
function typed(type, raw) {
  if (type === 'string' || type === 'object path') return raw.slice(1, -1);
  if (type === 'boolean') return raw === 'true';
  if (/^(u?int(16|32|64)|double|byte)$/.test(type)) return Number(raw);
  return type; // array, struct ...
}
// Every "dict entry( string KEY variant TYPE VALUE" of a reply, nested ones included
// (Metadata's keys are prefixed, so they cannot collide with property names).
function entries(out) {
  const found = {};
  const re = new RegExp(`dict entry\\(\\s*string "([^"]*)"\\s*variant\\s+${VALUE.source}`, 'g');
  for (let m; (m = re.exec(out));) found[m[1]] = { type: m[2], value: typed(m[2], m[3]) };
  return found;
}
const getAll = async (iface) => entries((await send(`${PROPS}.GetAll`, `string:${iface}`)).out);
async function get(name, iface = PLAYER) {
  const m = new RegExp(`variant\\s+${VALUE.source}`).exec((await send(`${PROPS}.Get`, `string:${iface}`, `string:${name}`)).out);
  return m ? typed(m[1], m[2]) : undefined;
}
const metadata = async () => entries((await send(`${PROPS}.Get`, `string:${PLAYER}`, 'string:Metadata')).out);
const call = (method, ...args) => send(`${PLAYER}.${method}`, ...args);

// Signals from the player object, in arrival order: {member, body, props, seeked}.
function monitor() {
  const proc = spawn('dbus-monitor', ['--session', `type='signal',path='${PATH}'`], { stdio: ['ignore', 'pipe', 'ignore'] });
  let text = '';
  proc.stdout.on('data', (d) => { text += d; });
  const signals = () => text.split(/^signal /m).slice(1).map((block) => ({
    member: /member=(\w+)/.exec(block)?.[1],
    body: block,
    props: entries(block),
    seeked: Number(/^\s*int64 (-?\d+)/m.exec(block)?.[1]),
  })).filter((s) => s.member === 'PropertiesChanged' || s.member === 'Seeked');
  return { signals, count: () => signals().length, stop: () => proc.kill() };
}

// The control hook, as nativeBridgeChecks uses it.
const execute = (req) => new Promise((resolve, reject) => {
  execFile('dbus-send', ['--session', '--print-reply', '--reply-timeout=25000',
    '--dest=io.github.shreyasajj.StremioTV.Control', '/io/github/shreyasajj/StremioTV/Control',
    'io.github.shreyasajj.StremioTV.Control.Execute', 'string:' + JSON.stringify(req)],
    (error, output) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1))); }
      catch { reject(new Error('Invalid D-Bus response: ' + output)); }
    });
});
const hook = (command, fields = {}) => execute({ id: randomUUID(), command, ...fields });

async function mprisChecks(ctx) {
  const { page, check, waitFor } = ctx;
  const publish = (state) => page.evaluate((s) => window.shell.bridge.publish(s), state);
  const settle = () => page.waitForTimeout(300);
  const show = (v) => JSON.stringify(v).slice(0, 300);

  // ---- Presence ----
  const owner = await dbusSend(['--dest=org.freedesktop.DBus', '/org/freedesktop/DBus',
    'org.freedesktop.DBus.NameHasOwner', `string:${DEST}`]);
  check('mpris: name is owned', /boolean true/.test(owner.out), owner.out.trim().split('\n').pop());
  const xml = (await send('org.freedesktop.DBus.Introspectable.Introspect')).out;
  check('mpris: introspection lists both interfaces', ['interface name="org.mpris.MediaPlayer2"',
    'interface name="org.mpris.MediaPlayer2.Player"', 'method name="SetPosition"', 'signal name="Seeked"',
    'property name="Metadata" type="a{sv}"'].every((s) => xml.includes(s)));
  const root = await getAll(ROOT);
  check('mpris: root properties', root.Identity?.value === 'Stremio TV'
    && root.DesktopEntry?.value === 'io.github.shreyasajj.StremioTV' && root.CanRaise?.value === true
    && root.CanQuit?.value === false && root.HasTrackList?.value === false
    && root.SupportedUriSchemes?.type === 'array' && root.SupportedMimeTypes?.type === 'array', show(root));

  // ---- Idle ----
  const idle = await getAll(PLAYER);
  const is = (props, expected) => Object.entries(expected).every(([k, v]) => props[k]?.value === v);
  check('mpris: idle is Stopped with nothing to control', is(idle, {
    PlaybackStatus: 'Stopped', Rate: 1, MinimumRate: 1, MaximumRate: 1, Volume: 1, CanControl: true,
    CanPlay: false, CanPause: false, CanSeek: false, CanGoNext: false, CanGoPrevious: false,
  }) && idle.Position?.type === 'int64' && idle.Position.value === 0
    && Object.keys(await metadata()).length === 0, show(idle));
  const setRate = await send(`${PROPS}.Set`, `string:${PLAYER}`, 'string:Rate', 'variant:double:2');
  const setVolume = await send(`${PROPS}.Set`, `string:${PLAYER}`, 'string:Volume', 'variant:double:0.5');
  check('mpris: Rate and Volume are read-only', !setRate.ok && !setVolume.ok && (await get('Rate')) === 1
    && (await get('Volume')) === 1, setRate.err.trim());

  // ---- The mapping, through the real web channel ----
  const mon = monitor();
  await page.waitForTimeout(300);
  const film = { state: 'paused', title: 'A Film', type: 'movie', poster: 'https://example.org/p.jpg',
    content_id: 'tt1', position: 61.5, duration: 5400.25 };
  await publish(film);
  const paused = await waitFor(async () => ((await get('PlaybackStatus')) === 'Paused' ? getAll(PLAYER) : null), { timeout: 5000 });
  const filmMeta = await metadata();
  check('mpris: a paused film', !!paused && is(paused, { CanPlay: true, CanPause: true, CanSeek: true })
    && filmMeta['xesam:title']?.value === 'A Film'
    && filmMeta['mpris:length']?.type === 'int64' && filmMeta['mpris:length'].value === 5400250000
    && filmMeta['mpris:artUrl']?.value === 'https://example.org/p.jpg'
    && filmMeta['mpris:trackid']?.type === 'object path' && TRACK.test(filmMeta['mpris:trackid'].value)
    && !filmMeta['xesam:album'], show(filmMeta));
  check('mpris: position falls back to the snapshot while libmpv is idle', (await get('Position')) === 61500000,
    String(await get('Position')));
  const announced = (status) => mon.signals().filter((s) => s.member === 'PropertiesChanged'
    && s.props.PlaybackStatus?.value === status && s.body.includes('string "org.mpris.MediaPlayer2.Player"'));
  await waitFor(() => announced('Paused').length, { timeout: 5000 });
  const pausedSignals = announced('Paused');
  check('mpris: the change is announced once', pausedSignals.length === 1
    && pausedSignals[0].props.CanSeek?.value === true, `${pausedSignals.length} signals`);
  const n = mon.count();
  await publish(film);
  await publish({ ...film, position: 99 });
  await settle();
  check('mpris: an identical state announces nothing', mon.count() === n, `${mon.count() - n} more signals`);

  await publish({ state: 'playing', title: 'Live', content_id: 'tt2' });
  await waitFor(async () => (await get('PlaybackStatus')) === 'Playing', { timeout: 5000 });
  const live = await metadata();
  check('mpris: an unknown duration cannot be sought', !live['mpris:length'] && !live['mpris:artUrl']
    && (await get('CanSeek')) === false && TRACK.test(live['mpris:trackid']?.value || '')
    && live['mpris:trackid'].value !== filmMeta['mpris:trackid']?.value, show(live));

  const episode = { state: 'playing', title: 'Show', type: 'series', episode: 'S01E03 — Pilot',
    content_id: 'tt3', video_id: 'tt3:1:3', duration: 1200 };
  await publish(episode);
  const ep = await waitFor(async () => {
    const m = await metadata();
    return m['xesam:album']?.value === 'Show' ? m : null;
  }, { timeout: 5000 });
  await publish({ ...episode, video_id: 'tt3:1:4' });
  const next = await waitFor(async () => {
    const m = await metadata();
    return m['mpris:trackid'] && m['mpris:trackid'].value !== ep?.['mpris:trackid']?.value ? m : null;
  }, { timeout: 5000 });
  check('mpris: an episode shows its label and its series', ep?.['xesam:title']?.value === 'S01E03 — Pilot'
    && !!next && next['xesam:title']?.value === 'S01E03 — Pilot', show(ep));

  await publish({ state: 'buffering', title: 'X' });
  await waitFor(async () => (await get('PlaybackStatus')) === 'Stopped', { timeout: 5000 });
  check('mpris: anything else is Stopped', (await get('PlaybackStatus')) === 'Stopped'
    && Object.keys(await metadata()).length === 0 && (await get('Position')) === 0
    && (await get('CanPlay')) === false);
  await publish({ state: 'idle' });
  await settle();
  mon.stop();

  const state = (await hook('get_state')).result;
  check('mpris: the control hook is unchanged', state?.ready === true && state.media?.state === 'idle', show(state));
}

module.exports = { mprisChecks };
