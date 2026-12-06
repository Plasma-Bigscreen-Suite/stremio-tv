// MPRIS checks for the native end-to-end test: the real binary on the test's private bus.
// Called once from test/integration/native.test.js, with the player closed.
const { execFile, spawn } = require('child_process');
const path = require('path');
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
  await check('mpris: name is owned', /boolean true/.test(owner.out), owner.out.trim().split('\n').pop());
  const xml = (await send('org.freedesktop.DBus.Introspectable.Introspect')).out;
  await check('mpris: introspection lists both interfaces', ['interface name="org.mpris.MediaPlayer2"',
    'interface name="org.mpris.MediaPlayer2.Player"', 'method name="SetPosition"', 'signal name="Seeked"',
    'property name="Metadata" type="a{sv}"'].every((s) => xml.includes(s)));
  const root = await getAll(ROOT);
  await check('mpris: root properties', root.Identity?.value === 'Stremio TV'
    && root.DesktopEntry?.value === 'io.github.shreyasajj.StremioTV' && root.CanRaise?.value === true
    && root.CanQuit?.value === false && root.HasTrackList?.value === false
    && root.SupportedUriSchemes?.type === 'array' && root.SupportedMimeTypes?.type === 'array', show(root));

  // ---- Idle ----
  const idle = await getAll(PLAYER);
  const is = (props, expected) => Object.entries(expected).every(([k, v]) => props[k]?.value === v);
  await check('mpris: idle is Stopped with nothing to control', is(idle, {
    PlaybackStatus: 'Stopped', Rate: 1, MinimumRate: 1, MaximumRate: 1, Volume: 1, CanControl: true,
    CanPlay: false, CanPause: false, CanSeek: false, CanGoNext: false, CanGoPrevious: false,
  }) && idle.Position?.type === 'int64' && idle.Position.value === 0
    && Object.keys(await metadata()).length === 0, show(idle));
  const setRate = await send(`${PROPS}.Set`, `string:${PLAYER}`, 'string:Rate', 'variant:double:2');
  const setVolume = await send(`${PROPS}.Set`, `string:${PLAYER}`, 'string:Volume', 'variant:double:0.5');
  await check('mpris: Rate and Volume are read-only', !setRate.ok && !setVolume.ok && (await get('Rate')) === 1
    && (await get('Volume')) === 1, setRate.err.trim());

  // ---- The mapping, through the real web channel ----
  const mon = monitor();
  await page.waitForTimeout(300);
  const film = { state: 'paused', title: 'A Film', type: 'movie', poster: 'https://example.org/p.jpg',
    content_id: 'tt1', position: 61.5, duration: 5400.25 };
  await publish(film);
  const paused = await waitFor(async () => ((await get('PlaybackStatus')) === 'Paused' ? getAll(PLAYER) : null), { timeout: 5000 });
  const filmMeta = await metadata();
  await check('mpris: a paused film', !!paused && is(paused, { CanPlay: true, CanPause: true, CanSeek: true })
    && filmMeta['xesam:title']?.value === 'A Film'
    && filmMeta['mpris:length']?.type === 'int64' && filmMeta['mpris:length'].value === 5400250000
    && filmMeta['mpris:artUrl']?.value === 'https://example.org/p.jpg'
    && filmMeta['mpris:trackid']?.type === 'object path' && TRACK.test(filmMeta['mpris:trackid'].value)
    && !filmMeta['xesam:album'], show(filmMeta));
  await check('mpris: position falls back to the snapshot while libmpv is idle', (await get('Position')) === 61500000,
    String(await get('Position')));
  const announced = (status) => mon.signals().filter((s) => s.member === 'PropertiesChanged'
    && s.props.PlaybackStatus?.value === status && s.body.includes('string "org.mpris.MediaPlayer2.Player"'));
  await waitFor(() => announced('Paused').length, { timeout: 5000 });
  const pausedSignals = announced('Paused');
  await check('mpris: the change is announced once', pausedSignals.length === 1
    && pausedSignals[0].props.CanSeek?.value === true, `${pausedSignals.length} signals`);
  const n = mon.count();
  await publish(film);
  await publish({ ...film, position: 99 });
  await settle();
  await check('mpris: an identical state announces nothing', mon.count() === n, `${mon.count() - n} more signals`);

  await publish({ state: 'playing', title: 'Live', content_id: 'tt2' });
  await waitFor(async () => (await get('PlaybackStatus')) === 'Playing', { timeout: 5000 });
  const live = await metadata();
  await check('mpris: an unknown duration cannot be sought', !live['mpris:length'] && !live['mpris:artUrl']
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
  await check('mpris: an episode shows its label and its series', ep?.['xesam:title']?.value === 'S01E03 — Pilot'
    && !!next && next['xesam:title']?.value === 'S01E03 — Pilot', show(ep));

  // Season and episode numbers: whole numbers only, season 0 kept, never for a film.
  const numbers = async (state) => {
    await publish(state);
    return waitFor(async () => {
      const m = await metadata();
      return m['mpris:trackid'] && (m['xesam:title']?.value === state.episode || m['xesam:title']?.value === state.title) ? m : null;
    }, { timeout: 5000 });
  };
  const special = await numbers({ ...episode, episode: 'S00E03 — Special', season: 0, episode_number: 3 });
  const odd = await numbers({ ...episode, episode: 'S1.5 — Odd', season: 1.5, episode_number: 1e9 });
  const numberedFilm = await numbers({ ...film, state: 'playing', title: 'Numbered Film', season: 1, episode_number: 1 });
  await check('mpris: season and episode numbers', special?.['xesam:discNumber']?.type === 'int32'
    && special['xesam:discNumber'].value === 0 && special['xesam:trackNumber']?.value === 3
    && !!odd && !odd['xesam:discNumber'] && !odd['xesam:trackNumber']
    && !!numberedFilm && !numberedFilm['xesam:discNumber'] && !numberedFilm['xesam:trackNumber'],
  show({ special, odd, numberedFilm }));

  await publish({ state: 'buffering', title: 'X' });
  await waitFor(async () => (await get('PlaybackStatus')) === 'Stopped', { timeout: 5000 });
  await check('mpris: anything else is Stopped', (await get('PlaybackStatus')) === 'Stopped'
    && Object.keys(await metadata()).length === 0 && (await get('Position')) === 0
    && (await get('CanPlay')) === false);
  await publish({ state: 'idle' });
  await settle();
  mon.stop();

  const state = (await hook('get_state')).result;
  await check('mpris: the control hook is unchanged', state?.ready === true && state.media?.state === 'idle', show(state));

  await playbackChecks(ctx);
}

// The television check (native/dev/tv-overlay-check.sh) with a stand-in overlay.
const overlayCheck = (env) => new Promise((resolve) => execFile('sh', ['native/dev/tv-overlay-check.sh'], {
  cwd: path.join(__dirname, '..', '..'), timeout: 30000,
  env: { ...process.env, OVERLAY_CMD: 'sleep 30', BEFORE: '1', DURING: '2', AFTER: '1', ...env },
}, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: String(stdout) + String(stderr) })));

// Real playback of the 30-second sample. Everything position-sensitive runs while paused, and
// the block rewinds before it lets the sample run, so the player never reaches the end.
async function playbackChecks(ctx) {
  const { page, key, mpvGet, check, waitFor } = ctx;
  const show = (v) => JSON.stringify(v).slice(0, 300);
  const hidden = () => page.evaluate(() => document.getElementById('player-root').classList.contains('hidden'));
  const status = (want) => waitFor(async () => (await get('PlaybackStatus')) === want, { timeout: 10000 });
  const near = (a, b, tolerance) => typeof a === 'number' && Math.abs(a - b) < tolerance;

  // ---- Nothing to control ----
  const idleReplies = await Promise.all([call('Play'), call('Pause'), call('PlayPause'), call('Stop'), call('Next'),
    call('Previous'), call('Seek', 'int64:5000000'),
    call('SetPosition', 'objpath:/org/mpris/MediaPlayer2/TrackList/NoTrack', 'int64:0'),
    call('OpenUri', 'string:https://example.org/x.mkv')]);
  await page.waitForTimeout(500);
  await check('mpris: idle controls do nothing', idleReplies.every((r) => r.ok) && (await get('PlaybackStatus')) === 'Stopped'
    && (await mpvGet('idle-active')) === true && await hidden(), idleReplies.map((r) => r.err.trim()).join(' ').slice(0, 200));
  const raised = await send('org.mpris.MediaPlayer2.Raise');
  const quit = await send('org.mpris.MediaPlayer2.Quit');
  await page.waitForTimeout(500);
  await check('mpris: Raise and Quit leave the application running', raised.ok && quit.ok && !ctx.appExited());

  // ---- An episode, started by the remote ----
  const mon = monitor();
  await page.waitForTimeout(300);
  const opened = await hook('open', { content_type: 'episode', content_id: { series_id: 'mock:series1', video_id: 'mock:series1:2:2' } });
  await check('mpris: the episode opens', opened.ok, show(opened));
  await key('Enter');
  await page.waitForSelector('.modal .list-item', { timeout: 10000 });
  await key('Enter');
  const started = await waitFor(async () => (await get('PlaybackStatus')) === 'Playing', { timeout: 20000 });
  const announced = (want) => mon.signals().some((s) => s.member === 'PropertiesChanged' && s.props.PlaybackStatus?.value === want);
  await check('mpris: playing is announced', !!started && !!await waitFor(() => announced('Playing'), { timeout: 10000 }));
  const meta = await waitFor(async () => {
    const m = await metadata();
    return m['mpris:length'] ? m : null;
  }, { timeout: 10000 });
  await check('mpris: episode metadata', meta?.['xesam:title']?.value === 'S02E02 — Episode 2'
    && meta['xesam:album']?.value === 'Mock Series' && meta['mpris:length'].type === 'int64'
    && meta['mpris:length'].value > 29000000 && meta['mpris:length'].value < 31000000
    && meta['mpris:trackid']?.type === 'object path' && (await get('CanSeek')) === true
    && meta['xesam:discNumber']?.type === 'int32' && meta['xesam:discNumber'].value === 2
    && meta['xesam:trackNumber']?.type === 'int32' && meta['xesam:trackNumber'].value === 2, show(meta));
  const hookState = (await hook('get_state')).result?.media;
  await check('mpris: the hook and MPRIS agree', hookState?.state === 'playing'
    && hookState.season === 2 && hookState.episode_number === 2, show(hookState));

  // ---- Live position (the published snapshot only moves every 15 s) ----
  // A slow runner can report Playing before libmpv's clock moves: wait for it, then poll until
  // Position has clearly advanced, no faster than the wall clock, and agrees with libmpv.
  await waitFor(async () => (await mpvGet('time-pos')) > 0.5, { timeout: 20000 });
  const p1 = await get('Position');
  const t1 = Date.now();
  let p2 = p1, timePos = null;
  const live = await waitFor(async () => {
    p2 = await get('Position');
    timePos = await mpvGet('time-pos');
    return p2 - p1 > 700000 && p2 - p1 < (Date.now() - t1 + 1000) * 1000 && near(p2 / 1e6, timePos, 1);
  }, { timeout: 15000 });
  await check('mpris: position is live', !!live, `${p1} -> ${p2} after ${Date.now() - t1} ms, time-pos ${timePos}`);

  // ---- Pause ----
  await call('Pause');
  const pausedMpv = await waitFor(() => mpvGet('pause'), { timeout: 10000 });
  const pausedStatus = await status('Paused');
  const q1 = await get('Position');
  await page.waitForTimeout(700);
  const q2 = await get('Position');
  await check('mpris: Pause', !!pausedMpv && !!pausedStatus && !!await waitFor(() => announced('Paused'), { timeout: 10000 })
    && q1 === q2, `positions ${q1} ${q2}`);

  // ---- Seeks while paused ----
  const track = (await metadata())['mpris:trackid']?.value;
  const seekedSignals = () => mon.signals().filter((s) => s.member === 'Seeked');
  await call('SetPosition', `objpath:${track}`, 'int64:3000000');
  const atThree = await waitFor(async () => near(await mpvGet('time-pos'), 3, 1), { timeout: 10000 });
  const seekedThree = await waitFor(() => seekedSignals().find((s) => near(s.seeked, 3000000, 1000000)), { timeout: 10000 });
  await check('mpris: SetPosition', !!atThree && !!seekedThree && near(await get('Position'), 3000000, 1000000),
    `time-pos ${await mpvGet('time-pos')}, Seeked ${seekedSignals().map((s) => s.seeked).join(',')}`);
  await call('Seek', 'int64:5000000');
  const atEight = await waitFor(async () => near(await mpvGet('time-pos'), 8, 1), { timeout: 10000 });
  const seekedEight = await waitFor(() => seekedSignals().find((s) => near(s.seeked, 8000000, 1000000)), { timeout: 10000 });
  await check('mpris: Seek forward', !!atEight && !!seekedEight,
    `time-pos ${await mpvGet('time-pos')}, Seeked ${seekedSignals().map((s) => s.seeked).join(',')}`);
  await call('Seek', 'int64:-60000000');
  await check('mpris: Seek before the start clamps to zero',
    !!await waitFor(async () => (await mpvGet('time-pos')) < 1, { timeout: 10000 }), String(await mpvGet('time-pos')));
  await waitFor(() => seekedSignals().find((s) => s.seeked < 1000000), { timeout: 10000 });
  const seekedBefore = seekedSignals().length;
  await call('SetPosition', 'objpath:/io/github/shreyasajj/StremioTV/Track/0', 'int64:3000000');
  await call('SetPosition', `objpath:${track}`, 'int64:-1');
  await call('SetPosition', `objpath:${track}`, 'int64:999000000');
  await page.waitForTimeout(500);
  await check('mpris: stale, negative and too-far positions are ignored', (await mpvGet('time-pos')) < 1
    && seekedSignals().length === seekedBefore, `time-pos ${await mpvGet('time-pos')}, Seeked ${seekedSignals().length - seekedBefore} more`);
  const refused = await overlayCheck({});
  await check('mpris: the overlay check refuses a paused player', refused.code === 2 && refused.out.includes('not playing'),
    refused.out.trim());

  // ---- Play and PlayPause ----
  await call('Play');
  await check('mpris: Play', !!await waitFor(async () => (await mpvGet('pause')) === false, { timeout: 10000 })
    && !!await status('Playing'));
  // The script needs the clock running from its first sample.
  const resumedAt = await mpvGet('time-pos');
  await waitFor(async () => (await mpvGet('time-pos')) > resumedAt + 0.3, { timeout: 15000 });
  const passed = await overlayCheck({});
  const rows = passed.out.split('\n').filter((l) => /^(before|during|after) /.test(l));
  await check('mpris: the overlay check passes during playback', passed.code === 0 && rows.length === 4
    && rows.every((l) => l.includes(' Playing ')) && passed.out.includes('RESULT: PASS'), passed.out.trim().replace(/\n/g, ' | '));
  const gone = await overlayCheck({ OVERLAY_CMD: 'true', DURING: '1' });
  await check('mpris: the overlay check is inconclusive without an overlay', gone.code === 3
    && gone.out.includes('RESULT: INCONCLUSIVE'), gone.out.trim().replace(/\n/g, ' | '));
  await call('PlayPause');
  const toPaused = await status('Paused');
  await call('PlayPause');
  await check('mpris: PlayPause toggles', !!toPaused && !!await status('Playing'));

  // ---- Rate follows libmpv's speed ----
  await page.evaluate(() => window.shell.mpv.set('speed', 2));
  const fast = await waitFor(async () => (await get('Rate')) === 2, { timeout: 10000 });
  const rateSignal = await waitFor(() => mon.signals().some((s) => s.props.Rate?.value === 2), { timeout: 10000 });
  await page.evaluate(() => window.shell.mpv.set('speed', 1));
  await check('mpris: Rate follows the speed', !!fast && !!rateSignal
    && !!await waitFor(async () => (await get('Rate')) === 1, { timeout: 10000 }));

  // ---- Focus loss: the application's own pause, seen from outside ----
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  const blurred = await status('Paused');
  await call('Play');
  await check('mpris: losing focus shows as Paused', !!blurred && !!await status('Playing')
    && !!await waitFor(async () => (await mpvGet('pause')) === false, { timeout: 10000 }));

  // ---- Stop ----
  await call('Stop');
  const closed = await waitFor(hidden, { timeout: 10000 });
  const stopped = await status('Stopped');
  await check('mpris: Stop', !!closed && !!stopped && Object.keys(await metadata()).length === 0 && (await get('Position')) === 0
    && !!await waitFor(() => announced('Stopped'), { timeout: 10000 }));
  mon.stop();
}

module.exports = { mprisChecks };
