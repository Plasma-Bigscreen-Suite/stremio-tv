// When the player lets go of the audio output (mpv-video.js), against a small stand-in for
// libmpv: requests are carried out in order, property changes are reported a little later, and
// an output is open while a file is loaded with an audio track selected.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeMpv({ ao, format }) {
  const listeners = { property: () => {}, loaded: () => {}, end: () => {} };
  const report = (name, value) => setImmediate(() => listeners.property(name, value));
  const mpv = {
    set: (name, value) => {
      mpv.sets.push(`${name}=${value}`);
      if (name === 'pause') report('pause', value);
      if (name === 'aid') { mpv.aid = value; if (mpv.loaded) follow(); }
    },
    get: async (name) => (name === 'current-ao' ? mpv.open : null),
    command: () => {},
    onProperty: (cb) => { listeners.property = cb; return () => { listeners.property = () => {}; }; },
    onFileLoaded: (cb) => { listeners.loaded = cb; return () => {}; },
    onEndFile: (cb) => { listeners.end = cb; return () => {}; },
    report, end: (reason) => listeners.end(reason, ''),
    sets: [], aid: 'auto', open: null, loaded: false, stuck: false, track: true,
    load: () => { mpv.loaded = true; follow(); setImmediate(() => listeners.loaded()); },
  };
  function follow() {
    const wanted = mpv.track && mpv.aid !== 'no';
    if (mpv.stuck && !wanted) return;
    mpv.open = wanted ? ao : null;
    report('track-list', mpv.track ? [{ id: 3, type: 'audio', selected: wanted }] : []);
    report('current-ao', mpv.open);
    report('audio-out-params', wanted ? { format } : null);
  }
  return mpv;
}

async function player(output, { bursts = false, load = true } = {}) {
  const { MpvVideo } = await import('../../ui/js/mpv-video.js');
  const mpv = fakeMpv(output);
  window.shell = { mpv };
  const video = new MpvVideo();
  video.pauseBursts = bursts;
  video.src = 'http://a.example/film.mkv';
  video.play();
  if (load) { mpv.load(); await later(10); }
  return { mpv, video };
}

beforeEach(() => {
  globalThis.window = {};
  globalThis.document = {
    createElement: () => ({}), documentElement: { classList: { add() {}, remove() {} } },
  };
});
afterEach(() => { delete globalThis.window; delete globalThis.document; });

// A plain pause lets go only where the bitstream would loop: passthrough through a sound
// server, without pause bursts. Asked for the device, every one of them is closed.
const OUTPUTS = [
  { ao: 'alsa', format: 's16', plain: 'open' },
  { ao: 'alsa', format: 'spdif-eac3', plain: 'open' },
  { ao: 'alsa', format: 'spdif-truehd', bursts: true, plain: 'open' },
  { ao: 'pipewire', format: 'floatp', plain: 'open' },
  { ao: 'pipewire', format: 'spdif-eac3', plain: 'closed' },
  { ao: 'pipewire', format: 'spdif-eac3', bursts: true, plain: 'open' },
  { ao: 'pulse', format: 's16', plain: 'open' },
  { ao: 'pulse', format: 'spdif-ac3', plain: 'closed' },
];
for (const { ao, format, bursts, plain } of OUTPUTS) {
  const name = `${ao} ${format}${bursts ? ' with pause bursts' : ''}`;
  test(`${name}: a plain pause leaves it ${plain}`, async () => {
    const { mpv, video } = await player({ ao, format }, { bursts });
    assert.equal(mpv.open, ao);
    video.pause();
    await later(10);
    assert.equal(mpv.open, plain === 'open' ? ao : null);
    video.play();
    await later(10);
    assert.equal(mpv.open, ao);
  });
  for (const paused of [false, true]) {
    test(`${name}: release_audio closes it${paused ? ' when already paused' : ''}, play reopens it`, async () => {
      const { mpv, video } = await player({ ao, format }, { bursts });
      if (paused) { video.pause(); await later(10); }
      assert.deepEqual(await video.releaseAudio(), { audio_open: false });
      assert.equal(video.paused, true);
      assert.equal(mpv.open, null);
      await later(10);
      assert.equal(mpv.open, null);
      video.play();
      await later(10);
      assert.equal(mpv.open, ao);
      assert.equal(mpv.aid, '3');
      assert.equal(video.paused, false);
      // The next plain pause is a plain pause again.
      video.pause();
      await later(10);
      assert.equal(mpv.open, plain === 'open' ? ao : null);
    });
  }
}

test('released for the background and by command: one release, held until play', async () => {
  const { mpv, video } = await player({ ao: 'alsa', format: 'spdif-eac3' });
  video.pause();
  video.releaseAudioForBackground();
  await later(10);
  assert.equal(mpv.open, null);
  assert.deepEqual(await video.releaseAudio(), { audio_open: false });
  video.releaseAudioForBackground();
  await later(10);
  assert.equal(mpv.sets.filter((s) => s === 'aid=no').length, 1);
  video.selectAudio(4);
  assert.equal(mpv.open, null, 'choosing a track opens nothing');
  video.play();
  assert.equal(mpv.aid, '4');
});

test('a late report of an earlier play does not undo a release', async () => {
  const { mpv, video } = await player({ ao: 'alsa', format: 's16' });
  await video.releaseAudio();
  video.play();
  const answer = video.releaseAudio();
  assert.equal(mpv.aid, 'no', 'let go again at once, before mpv reports the track selected');
  assert.deepEqual(await answer, { audio_open: false });
  await later(20);
  assert.equal(mpv.open, null);
  assert.equal(video.paused, true);
});

test('asked while the file loads: waits for it and keeps the output closed', async () => {
  const { mpv, video } = await player({ ao: 'alsa', format: 'spdif-ac3' }, { load: false });
  const answer = video.releaseAudio();
  await later(80);
  mpv.load();
  assert.deepEqual(await answer, { audio_open: false });
  assert.equal(mpv.open, null);
  assert.equal(mpv.aid, 'no');
});

test('a file without sound has nothing to close', async () => {
  const { mpv, video } = await player({ ao: 'alsa', format: 's16' }, { load: false });
  mpv.track = false;
  mpv.load();
  await later(10);
  assert.deepEqual(await video.releaseAudio(), { audio_open: false });
  assert.ok(!mpv.sets.includes('aid=no'));
});

test('says so when the output does not close, playback resumes or the player goes away', async () => {
  const stuck = await player({ ao: 'alsa', format: 's16' });
  stuck.mpv.stuck = true;
  assert.deepEqual(await stuck.video.releaseAudio(120), { audio_open: true });

  const resumed = await player({ ao: 'alsa', format: 's16' });
  resumed.mpv.stuck = true;
  const answer = resumed.video.releaseAudio();
  resumed.video.play();
  assert.deepEqual(await answer, { audio_open: true });

  const closed = await player({ ao: 'alsa', format: 's16' });
  closed.mpv.stuck = true;
  const gone = closed.video.releaseAudio();
  closed.video.destroy();
  assert.equal(await gone, false);
});

// ---- the film has the display to itself (Dolby Vision through the external player) ----

test('paused and resumed with the remote: the sound comes back like after play()', async () => {
  const { mpv, video } = await player({ ao: 'alsa', format: 's16' });
  mpv.report('exclusive-display', true);
  await later(10);
  assert.equal(video.ownsDisplay, true);
  assert.deepEqual(await video.releaseAudio(), { audio_open: false });
  await later(10);
  mpv.report('pause', false);
  await later(10);
  assert.equal(video.paused, false);
  assert.equal(mpv.open, 'alsa');
  mpv.report('pause', true);
  await later(10);
  assert.equal(video.paused, true);
  assert.equal(mpv.open, 'alsa', 'a plain pause leaves the output open');
  mpv.report('exclusive-display', false);
  await later(10);
  assert.equal(video.ownsDisplay, false);
});

test('looks into the next film, and leaves the display to it', async () => {
  const { mpv, video } = await player({ ao: 'alsa', format: 's16' });
  const asked = [];
  const commands = [];
  window.shell.prepareNext = (url) => asked.push(url);
  mpv.command = (...args) => commands.push(args[0]);
  mpv.report('external-next', { url: 'http://a.example/0.mkv', dolbyVision: true });
  for (const [url, dolbyVision] of [['http://a.example/2.mkv', true], ['http://a.example/3.mkv', false]]) {
    const answer = video.prepareNext(url);
    mpv.report('external-next', { url: 'http://a.example/other.mkv', dolbyVision: !dolbyVision });
    mpv.report('external-next', { url, dolbyVision });
    assert.equal(await answer, dolbyVision);
  }
  assert.deepEqual(asked, ['http://a.example/2.mkv', 'http://a.example/3.mkv']);
  const sets = mpv.sets.length;
  video.destroy({ keepDisplay: true });
  assert.deepEqual(commands, []);
  assert.equal(mpv.sets.length, sets);
});

test('the end of the film before does not end the one that follows it', async () => {
  const { mpv, video } = await player({ ao: 'alsa', format: 's16' }, { load: false });
  let ended = 0;
  video.addEventListener('ended', () => ended++);
  mpv.end('eof');
  assert.equal(ended, 0);
  mpv.load();
  await later(10);
  mpv.end('eof');
  assert.equal(ended, 1);
});

test('says when the display changes hands, why, and that the viewer left', async () => {
  const { mpv, video } = await player({ ao: 'alsa', format: 's16' });
  const heard = [];
  for (const type of ['displaychange', 'notice', 'closed', 'ended', 'error']) {
    video.addEventListener(type, (e) => heard.push(e.detail ? `${type}: ${e.detail}` : type));
  }
  mpv.report('exclusive-display', true);
  mpv.report('external-fallback', 'Busy');
  mpv.report('external-waiting', 'Yielded');
  await later(10);
  mpv.end('stop');
  mpv.end('closed');
  assert.deepEqual(heard, ['displaychange', 'notice: Dolby Vision is not available right now. Playing without it.',
    'notice: The TV screen is in use. The film stays paused.', 'closed']);
});
