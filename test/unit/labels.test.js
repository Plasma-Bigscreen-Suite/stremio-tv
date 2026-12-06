// Small pure helpers: episode labels, the next episode, whether Resume plays
// the saved stream (streams.js), time formatting (ui.js) and icon markup
// (icons.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { installLocalStorage } = require('../lib/unit-env.js');

installLocalStorage();

test('video labels name the episode, else the video', async () => {
  const { videoLabel } = await import('../../ui/js/streams.js');
  assert.equal(videoLabel(null), null);
  assert.equal(videoLabel({ season: 1, episode: 2, title: 'Pilot' }), 'S01E02 — Pilot');
  assert.equal(videoLabel({ season: 10, number: 3, name: 'Third' }), 'S10E03 — Third');
  assert.equal(videoLabel({ season: 0, episode: 0 }), 'S00E00');
  assert.equal(videoLabel({ season: 1, title: 'Special' }), 'Special');
  assert.equal(videoLabel({ name: 'Named' }), 'Named');
  assert.equal(videoLabel({ id: 'mock:1' }), 'mock:1');
});

test('the next video follows in the listed order, skipping announced seasons', async () => {
  const { nextVideoOf } = await import('../../ui/js/streams.js');
  const meta = { videos: [
    { id: 'a', season: 1, released: '2020-01-01' },
    { id: 'b', season: 1, released: '2020-01-08' },
    { id: 'c', season: 2 },
  ] };
  assert.equal(nextVideoOf(meta, { id: 'a' }).id, 'b');
  assert.equal(nextVideoOf(meta, { id: 'b' }), null, 'season 2 is only announced');
  assert.equal(nextVideoOf(meta, { id: 'x' }), null);
  assert.equal(nextVideoOf({}, { id: 'a' }), null);
  assert.equal(nextVideoOf(meta, null), null);
});

test('Resume plays the saved stream unless the title was finished', async () => {
  const { resumesSavedStream } = await import('../../ui/js/streams.js');
  assert.equal(resumesSavedStream({ source: { url: 'u' }, time: 50, duration: 100 }), true);
  assert.equal(resumesSavedStream({ source: { url: 'u' }, time: 96, duration: 100 }), false);
  assert.equal(resumesSavedStream({ source: { url: 'u' }, time: 96 }), true, 'an unknown duration is never finished');
  assert.equal(resumesSavedStream({ time: 5 }), false);
  assert.equal(resumesSavedStream(null), false);
});

test('times read as m:ss or h:mm:ss', async () => {
  const { formatTime } = await import('../../ui/js/ui.js');
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(65.9), '1:05');
  assert.equal(formatTime(3600 + 61), '1:01:01');
  assert.equal(formatTime(-5), '0:00');
  assert.equal(formatTime(NaN), '0:00');
  assert.equal(formatTime(Infinity), '0:00');
});

test('icon markup carries the class and the named path', async () => {
  const { iconSvg } = await import('../../ui/js/icons.js');
  assert.match(iconSvg('star'), /^<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path [^>]*d="m12 3\.2/);
  assert.match(iconSvg('star', 'big'), /^<svg class="ico big" /);
  assert.equal(iconSvg('no-such-icon'), '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"></svg>');
});
