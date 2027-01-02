// The player's pure helpers: SRT to WebVTT (player.js), track and audio
// output labels and the audio settings mpv gets (mpv-video.js), and the
// one-line playback verdict of the stats panel (stats.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { installLocalStorage } = require('../lib/unit-env.js');

installLocalStorage();

test('SRT becomes WebVTT; WebVTT is kept', async () => {
  const { srtToVtt } = await import('../../ui/js/player.js');
  assert.equal(srtToVtt('﻿1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\n\r\n'),
    'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nHello');
  assert.equal(srtToVtt('  WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n'), 'WEBVTT\n\n00:01.000 --> 00:02.000\nHi');
});

test('track labels: title and language, else the track number', async () => {
  const { trackLabel, audioTrackDetails } = await import('../../ui/js/mpv-video.js');
  assert.equal(trackLabel({ id: 1, title: 'Commentary', lang: 'ENG' }), 'Commentary — English');
  assert.equal(trackLabel({ id: 2, lang: 'xx' }), 'XX');
  assert.equal(trackLabel({ id: 3 }), 'Track 3');
  assert.equal(audioTrackDetails({ codec: 'eac3', 'demux-channel-count': 6, default: true }), 'EAC3 · 5.1 · default');
  assert.equal(audioTrackDetails({ 'demux-channel-count': 3 }), '3 ch');
  assert.equal(audioTrackDetails({}), '');
});

test('audio output settings go to mpv; pause bursts are detected', async () => {
  const { applyAudioOutput, pauseBurstsSupported, nativeMpvAvailable, PASSTHROUGH_PRESETS } = await import('../../ui/js/mpv-video.js');
  const set = [];
  const mpv = { set: (k, v) => set.push([k, v]), get: async (k) => (k === 'option-info/audio-spdif-pause-bursts' ? { name: k } : null) };
  applyAudioOutput(mpv, { audioDevice: 'alsa/hdmi', audioPassthrough: PASSTHROUGH_PRESETS[1].value, passthroughPause: 'bursts' });
  applyAudioOutput(mpv, {});
  assert.deepEqual(set, [
    ['audio-device', 'alsa/hdmi'], ['audio-spdif', 'ac3,eac3,dts'], ['audio-spdif-pause-bursts', true],
    ['audio-device', 'auto'], ['audio-spdif', ''], ['audio-spdif-pause-bursts', false],
  ]);
  assert.equal(await pauseBurstsSupported(mpv), true);
  assert.equal(await pauseBurstsSupported({ get: async () => undefined }), false);
  globalThis.window = {};
  try {
    assert.equal(nativeMpvAvailable(), false);
    window.shell = { mpv: {} };
    assert.equal(nativeMpvAvailable(), true);
  } finally { delete globalThis.window; }
});

test('the HDR setting goes to the shell; one without HDR output is left alone', async () => {
  const { applyHdrMode, HDR_MODES } = await import('../../ui/js/mpv-video.js');
  assert.deepEqual(HDR_MODES.map((m) => m.value), ['auto', 'off']);
  const told = [];
  globalThis.window = { shell: { setHdrMode: (m) => told.push(m) } };
  try {
    applyHdrMode({ hdrMode: 'off' });
    window.shell = {};
    applyHdrMode({ hdrMode: 'auto' });
    assert.deepEqual(told, ['off']);
  } finally { delete globalThis.window; }
});

test('the Dolby Vision setting goes to a shell that has a player for it', async () => {
  const { applyDolbyVisionMode, dolbyVisionOffered, DOLBY_VISION_MODES } = await import('../../ui/js/mpv-video.js');
  assert.deepEqual(DOLBY_VISION_MODES.map((m) => m.label), ['Automatic', 'Off']);
  const told = [];
  globalThis.window = {};
  try {
    assert.equal(dolbyVisionOffered(), false);
    window.shell = {};
    assert.equal(dolbyVisionOffered(), false);
    applyDolbyVisionMode({ dolbyVision: 'auto' });
    window.shell = { setDolbyVisionMode: (m) => told.push(m), dolbyVisionOffered: () => false };
    assert.equal(dolbyVisionOffered(), false);
    window.shell.dolbyVisionOffered = () => true;
    assert.equal(dolbyVisionOffered(), true);
    applyDolbyVisionMode({ dolbyVision: 'off' });
    assert.deepEqual(told, ['off']);
  } finally { delete globalThis.window; }
});

test('the Dolby Vision sound delay goes to a shell that has a player for it', async () => {
  const { applyDolbyVisionDelay, DOLBY_VISION_DELAYS } = await import('../../ui/js/mpv-video.js');
  assert.equal(DOLBY_VISION_DELAYS.length, 31);
  assert.deepEqual([DOLBY_VISION_DELAYS[0], DOLBY_VISION_DELAYS[12], DOLBY_VISION_DELAYS.at(-1)],
    [{ label: '0 ms', value: 0 }, { label: '120 ms', value: 120 }, { label: '300 ms', value: 300 }]);
  const told = [];
  globalThis.window = { shell: {} };
  try {
    applyDolbyVisionDelay({ dolbyVisionDelay: 50 });
    window.shell = { setDolbyVisionDelay: (ms) => told.push(ms) };
    applyDolbyVisionDelay({ dolbyVisionDelay: 120 });
    assert.deepEqual(told, [120]);
  } finally { delete globalThis.window; }
});

test('why Dolby Vision does not play is one short line, whatever the reason', async () => {
  const { dolbyVisionNotice } = await import('../../ui/js/mpv-video.js');
  assert.match(dolbyVisionNotice('external-fallback', 'subtitle-file'), /subtitle/);
  for (const code of ['Yielded', 'Locked']) assert.match(dolbyVisionNotice('external-waiting', code), /stays paused/);
  // Yielded too: a film started meanwhile plays in the window.
  for (const code of ['Busy', 'Yielded', 'open-failed', 'no connection']) {
    assert.equal(dolbyVisionNotice('external-fallback', code), 'Dolby Vision is not available right now. Playing without it.');
  }
});

test('the range label says what the stream has and how it is shown', async () => {
  const { rangeLabel } = await import('../../ui/js/mpv-video.js');
  const surface = { depth: 10, transfer: 'pq', primaries: 'bt.2020', maxLuminance: 1000, maxCll: 900 };
  assert.equal(rangeLabel({ range: 'HDR10', path: 'hdr-surface', surface }, 'pq'), ' HDR10 as HDR (10-bit PQ bt.2020 1000 nits, CLL 900)');
  assert.equal(rangeLabel({ range: 'HLG', path: 'hdr-surface' }, 'hlg'), ' HLG as HDR ()');
  assert.equal(rangeLabel({ range: 'DV P5', path: 'embedded', fallback: 'not supported' }, 'pq'), ' DV P5 as SDR (not supported)');
  assert.equal(rangeLabel({ range: 'HDR10', path: 'embedded', fallback: '' }, 'pq'), ' HDR10 as SDR');
  assert.equal(rangeLabel({ range: 'SDR', path: 'embedded' }, 'bt.1886'), '');
  // A shell that does not say.
  assert.equal(rangeLabel(undefined, 'pq'), ' HDR');
  assert.equal(rangeLabel(undefined, undefined), '');
});

test('the audio output summary tells passthrough from decoded audio', async () => {
  const { audioOutputSummary } = await import('../../ui/js/mpv-video.js');
  assert.match(audioOutputSummary({}), /no audio device opened/);
  assert.match(audioOutputSummary({ audioOut: {} }), /no audio device opened/);
  assert.equal(audioOutputSummary({ audioOut: { format: 'spdif-eac3' }, currentAo: 'alsa' }), 'Output: EAC3 bitstream passthrough via alsa');
  assert.equal(audioOutputSummary({ audioOut: { format: 'spdif-ac3' }, audioReleased: true }),
    'Output: AC3 bitstream passthrough (closed while paused, so it can\'t loop)');
  assert.equal(audioOutputSummary({ audioOut: { format: 'spdif-dts' }, pauseBursts: true }), 'Output: DTS bitstream passthrough · pause signal when paused');
  assert.equal(audioOutputSummary({ audioOut: { format: 'floatp', 'hr-channels': '5.1' }, currentAo: 'pipewire' }), 'Output: decoded PCM 5.1 via pipewire');
  assert.equal(audioOutputSummary({ audioOut: { format: 's16' } }), 'Output: decoded PCM ');
});

test('the stats verdict names the bottleneck', async () => {
  const { diagnose } = await import('../../ui/js/stats.js');
  assert.deepEqual(diagnose({ decoderDrops: 2, hw: true, hwName: 'vaapi', res: '4K' }),
    { level: 'bad', text: 'Decoder: the GPU decoder (vaapi) is dropping frames — it can\'t keep up with 4K' });
  assert.equal(diagnose({ decoderDrops: 1, codec: 'hevc', res: '1080p', cpu: 97.4 }).text,
    'Decoder: software decoding hevc 1080p on the CPU can\'t keep up (CPU 97%) — no hardware decoder is in use');
  assert.equal(diagnose({ decoderDrops: 1, codec: 'av1', res: '720p', cpu: null }).text,
    'Decoder: software decoding av1 720p on the CPU can\'t keep up — no hardware decoder is in use');
  assert.deepEqual(diagnose({ cpu: 90 }), { level: 'warn', text: 'Machine: CPU at 90% with software decoding — close to its limit' });
  assert.equal(diagnose({ voDrops: 3, hw: true }).level, 'bad');
  assert.deepEqual(diagnose({ buffering: true, netBps: 0 }), { level: 'bad', text: 'Network: no data arriving — the server or connection has stalled' });
  assert.equal(diagnose({ bufferS: 1, netBps: 2e6, needBps: 8e6 }).text,
    'Network: downloading at 2.0 Mbps, the stream needs 8.0 Mbps — the connection or server is too slow');
  assert.equal(diagnose({ buffering: true, netBps: 500e3, needBps: 100e3 }).text, 'Network: refilling the buffer at 500 Kbps');
  assert.equal(diagnose({ buffering: true }).text, 'Network: refilling the buffer');
  assert.deepEqual(diagnose({ bufferS: 1.25, netBps: 9e6, needBps: 1e6 }), { level: 'warn', text: 'Network: buffer is low (1.3 s)' });
  assert.deepEqual(diagnose({ bufferS: 1, eof: true }), { level: 'ok', text: 'Playing smoothly · 1 s buffered' });
  assert.deepEqual(diagnose({ bufferS: 1, cacheFull: true }), { level: 'ok', text: 'Playing smoothly · 1 s buffered · buffer full' });
  assert.deepEqual(diagnose({ bufferS: 30, netBps: 4e6, needBps: 2e6 }), { level: 'ok', text: 'Playing smoothly · 30 s buffered · network 2.0× the bitrate' });
  assert.deepEqual(diagnose({}), { level: 'ok', text: 'Playing smoothly' });
  assert.equal(diagnose({ hw: true, cpu: 99, voDrops: 1, bufferS: 1 }).text,
    'Rendering: frames are dropped after decoding — the GPU/display can\'t keep up\nNetwork: buffer is low (1.0 s)');
});
