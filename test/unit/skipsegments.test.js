// Skip segments (ui/js/skipsegments.js): which episode to ask about, chapters,
// timestamp answers and the checks every segment passes. Pure, offline.
const test = require('node:test');
const assert = require('node:assert/strict');
const load = () => import('../../ui/js/skipsegments.js');

test('episodeRef: IMDb series episodes only', async () => {
  const { episodeRef } = await load();
  assert.deepEqual(episodeRef({ type: 'series' }, 'tt0944947:1:2'), { imdb: 'tt0944947', season: 1, episode: 2 });
  for (const [type, id] of [['movie', 'tt0944947'], ['series', 'kitsu:12:3'], ['series', 'mock:series1:1:2'], ['series', null], ['movie', 'tt1:1:2']]) {
    assert.equal(episodeRef({ type }, id), null);
  }
});

test('chapters: titles are matched on whole words and run to the next chapter', async () => {
  const { segmentsFromChapters } = await load();
  const chapters = [
    { title: 'Recap', time: 0 }, { title: 'Opening', time: 40 }, { title: 'Part 1', time: 130 },
    { title: 'Operation Dawn', time: 600 }, { title: 'Edge of town', time: 900 }, { title: 'End Credits', time: 1700 },
  ];
  assert.deepEqual(segmentsFromChapters(chapters, 1800), [
    { kind: 'recap', start: 0, end: 40 }, { kind: 'intro', start: 40, end: 130 }, { kind: 'credits', start: 1700, end: 1800 },
  ]);
  assert.deepEqual(segmentsFromChapters([{ title: 'OP', time: 10 }, { title: 'A', time: 100 }, { title: 'ED', time: 1300 }], 1400).map((s) => s.kind), ['intro', 'credits']);
  for (const bad of [null, 'x', [], [{ title: 5, time: 'a' }], [{ title: 'Intro' }]]) assert.deepEqual(segmentsFromChapters(bad, 1800), []);
});

test('IntroDB answers: milliseconds, outro is credits, nulls and junk are dropped', async () => {
  const { segmentsFromIntroDb } = await load();
  const json = { intro: { start_ms: 6000, end_ms: 105000 }, recap: null, outro: { start_ms: 3252000, end_ms: 3320000 } };
  assert.deepEqual(segmentsFromIntroDb(json, 3400), [{ kind: 'intro', start: 6, end: 105 }, { kind: 'credits', start: 3252, end: 3320 }]);
  assert.deepEqual(segmentsFromIntroDb({ intro: { start_ms: 6000, end_ms: 9000 } }, 3400), []);   // under 5 s
  assert.deepEqual(segmentsFromIntroDb({ intro: { start_ms: 'a', end_ms: 9 } }, 3400), []);
  assert.deepEqual(segmentsFromIntroDb({ outro: { start_ms: 4000000, end_ms: 4100000 } }, 3400), []); // past the end
  for (const bad of [null, '<html>', 7, []]) assert.deepEqual(segmentsFromIntroDb(bad, 3400), []);
});

test('Jellyfin answers: ticks', async () => {
  const { segmentsFromJellyfin } = await load();
  const json = { Items: [{ Type: 'Intro', StartTicks: 60000000, EndTicks: 1050000000 }, { Type: 'Commercial', StartTicks: 0, EndTicks: 900000000 }, { Type: 'Outro', StartTicks: 17000000000, EndTicks: 19000000000 }] };
  assert.deepEqual(segmentsFromJellyfin(json, 1800), [{ kind: 'intro', start: 6, end: 105 }, { kind: 'credits', start: 1700, end: 1800 }]);
  assert.deepEqual(segmentsFromJellyfin({}, 1800), []);
});

test('validSegment without a known duration passes unclamped', async () => {
  const { validSegment } = await load();
  assert.deepEqual(validSegment({ kind: 'intro', start: 6, end: 105 }, NaN), { kind: 'intro', start: 6, end: 105 });
  assert.equal(validSegment({ kind: 'intro', start: -1, end: 105 }, NaN), null);
});

test('merge: the first source wins per kind; active segment and labels', async () => {
  const { mergeSegments, activeSegment, skipLabel } = await load();
  const file = [{ kind: 'intro', start: 40, end: 130 }];
  const online = [{ kind: 'intro', start: 6, end: 105 }, { kind: 'credits', start: 1700, end: 1790 }];
  const all = mergeSegments(file, online);
  assert.deepEqual(all, [file[0], online[1]]);
  assert.equal(activeSegment(all, 39), null);
  assert.equal(activeSegment(all, 40), file[0]);
  assert.equal(activeSegment(all, 129.5), null);   // under a second left
  assert.equal(skipLabel(all[0], true), 'Skip intro');
  assert.equal(skipLabel(all[1], false), 'Skip credits');
  assert.equal(skipLabel(all[1], true), 'Next episode');
  assert.equal(skipLabel({ kind: 'recap' }, false), 'Skip recap');
});

test('chapters: a title that only contains a keyword is not a segment', async () => {
  const { segmentsFromChapters } = await load();
  const chapters = [{ title: 'The Ending of an Era', time: 0 }, { title: 'Intro to Physics', time: 300 }, { title: 'Credits roll on the heist', time: 900 }];
  assert.deepEqual(segmentsFromChapters(chapters, 1800), []);
  assert.deepEqual(segmentsFromChapters([{ title: ' Opening  Credits ', time: 20 }, { title: 'Act I', time: 95 }], NaN), [{ kind: 'intro', start: 20, end: 95 }]);
  // The last chapter of a file whose length is not known yet has no end.
  assert.deepEqual(segmentsFromChapters([{ title: 'Credits', time: 20 }], NaN), []);
});
