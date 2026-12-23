# Watched Bars and Skip Button Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every played episode keeps its own progress bar in the season list, and a Skip button jumps past intros, recaps and credits.

**Architecture:** A new per-profile `watched` store sits beside the existing `library` record and is written by the player's existing save loop. Skip segments come from a pure module (`skipsegments.js`) fed by file chapters (mpv `chapter-list`) and by one online source (`skipprovider.js`: IntroDB directly, or the user's AIOStreams); a small controller (`skipbutton.js`) owns the button inside the player.

**Tech Stack:** Plain ES modules in `ui/js`, Qt 6 C++ in `native/`, `node:test` unit tests, Playwright (headless Chromium) component tests, the dev-container integration level.

**Spec:** `docs/watched-bars-and-skip-design.md`. Read it first; this plan argues from it.

## Global Constraints

- Conventional commit messages (`feat:`, `fix:`, `test:`, `docs:`). No attribution or "generated with" lines, and no mention of any AI tool in commits, code, comments or docs.
- No version numbers committed. No blanket coverage exclusions; the coverage gate only goes up.
- Never send a stream URL, an add-on URL or a sign-in to a timestamp service. IntroDB receives only `imdb_id`, `season`, `episode`.
- With `skipEnabled` off, or `skipSource: 'chapters'`, no network request is made for segments.
- Every lookup failure is quiet: no toast, no delay to playback.
- Watched threshold `0.9`; minimum bar `0.04`; nothing recorded under `10` s; Skip button holds focus for `8000` ms; a segment shorter than `5` s is dropped.
- Unit tests: `node --test test/unit/<file>` for one file, `node test/run-level.js unit` for the level.
- Component tests need `CHROMIUM_PATH` (look under `~/Library/Caches/ms-playwright/` for `chrome-headless-shell`), share port 7010 so only one run at a time, and one file runs with `node --test test/component/<file>`. The integration level runs in CI (the dev-container image is not kept locally).

## Review Focus

1. **Duration unknown or zero** (still loading, live stream): no bar is drawn, nothing is written to `watched`, no Skip button. Test in Task 1 (`watchedBar`) and Task 3 (`validSegment`).
2. **Stored `stv.watched` is damaged or from another shape** (a string, an array, a record without numbers): read as empty, never throws on the title page. Test in Task 1.
3. **Ids that are not IMDb episodes** (`kitsu:…`, `mock:series1:1:2`, a movie `tt…` with no season): no IntroDB request at all. Test in Task 3 (`episodeRef`) and Task 4.
4. **The timestamp service answers slowly, with an error, or with HTML**: playback starts as usual, no button, no toast, and the failure is not cached. Test in Task 4 and Task 6.
5. **Resuming or scrubbing into the middle of a segment, and out again**: the button appears when the position is inside and goes when it is outside, and skipping lands at the segment's end, not past the video's end. Test in Task 6.

## File Map

| File | Responsibility |
| --- | --- |
| `ui/js/storage.js` (modify) | `watched` store, `watchedBar`, skip settings defaults |
| `ui/js/skipsegments.js` (create) | Pure: episode reference, chapter matching, answer parsing, validation, merging |
| `ui/js/skipprovider.js` (create) | Network and cache for the online source |
| `ui/js/skipbutton.js` (create) | The button, its focus window and its control-row twin |
| `ui/js/screens/skip.js` (create) | Settings → Skip intro and credits |
| `ui/js/player.js`, `ui/js/screens/detail.js`, `ui/js/screens/settings.js`, `ui/js/main.js`, `ui/js/mpv-video.js`, `ui/css/*` (modify) | Wiring |
| `native/mpvcontroller.cpp` (modify) | Observe `chapter-list` |
| `test/lib/fake-native-shell.js`, `test/lib/mock-addon.js` (modify) | Chapters and a chaptered sample for tests |

---

### Task 1: The `watched` store and skip settings

**Files:**
- Modify: `ui/js/storage.js`
- Test: `test/unit/storage.test.js`

**Interfaces:**
- Produces:
  - `export const WATCHED_FRACTION = 0.9`, `export const MIN_BAR = 0.04`
  - `export function watchedBar(rec) -> number | null`: `rec` is `{ time, duration, done? }` or anything else. `null` when `rec` is not such an object, `duration` is not a positive finite number, or `time < 10`; `1` when `rec.done` or `time >= duration * 0.9`; otherwise `Math.max(0.04, time / duration)`.
  - `Storage.getWatched(type, id) -> { [videoId]: { time, duration, at, done? } }` (always an object)
  - `Storage.saveWatched({ type, id, videoId, time, duration, creditsStart })`: no-op without `videoId`, with a non-positive or non-finite `duration`, or with `time < 10`. Sets `done: true` when `time >= duration * 0.9` or `creditsStart` is a number and `time >= creditsStart`; a record that is already `done` stays `done`. Keeps at most `500` titles, dropping the one whose newest `at` is oldest.
  - `Storage.removeWatched(type, id)`; `Storage.removeLibraryEntry` also calls it.
  - `DEFAULT_SETTINGS` gains `skipEnabled: true`, `skipSource: 'introdb'` (`'introdb' | 'aiostreams' | 'chapters'`), `skipAioUrl: ''`, `skipAioUser: ''`, `skipAioPassword: ''`.
  - `'watched'` is added to `PROFILE_DATA`.

- [ ] **Step 1: Write the failing tests** in `test/unit/storage.test.js`, using the file's `fresh()` helper:

```js
test('watchedBar: none, partial with a floor, and full', async () => {
  const { watchedBar } = await fresh();
  assert.equal(watchedBar(null), null);
  assert.equal(watchedBar('x'), null);
  assert.equal(watchedBar({ time: 500, duration: 0 }), null);
  assert.equal(watchedBar({ time: 500, duration: NaN }), null);
  assert.equal(watchedBar({ time: 9, duration: 1000 }), null);
  assert.equal(watchedBar({ time: 20, duration: 1000 }), 0.04);
  assert.equal(watchedBar({ time: 500, duration: 1000 }), 0.5);
  assert.equal(watchedBar({ time: 900, duration: 1000 }), 1);
  assert.equal(watchedBar({ time: 30, duration: 1000, done: true }), 1);
});

test('each episode keeps its own record, and full stays full', async () => {
  const { Storage } = await fresh();
  const base = { type: 'series', id: 'tt1', duration: 1000 };
  Storage.saveWatched({ ...base, videoId: 'tt1:1:1', time: 950 });
  Storage.saveWatched({ ...base, videoId: 'tt1:1:2', time: 300 });
  Storage.saveWatched({ ...base, videoId: 'tt1:1:1', time: 40 });   // replayed from the start
  Storage.saveWatched({ ...base, videoId: 'tt1:1:3', time: 5 });    // under 10 s
  Storage.saveWatched({ ...base, videoId: null, time: 500 });       // a movie
  Storage.saveWatched({ ...base, videoId: 'tt1:1:4', time: 500, duration: NaN });
  const w = Storage.getWatched('series', 'tt1');
  assert.deepEqual(Object.keys(w).sort(), ['tt1:1:1', 'tt1:1:2']);
  assert.equal(w['tt1:1:1'].done, true);
  assert.equal(w['tt1:1:2'].time, 300);
});

test('reaching the credits counts as watched', async () => {
  const { Storage } = await fresh();
  Storage.saveWatched({ type: 'series', id: 'tt1', videoId: 'v', time: 800, duration: 1000, creditsStart: 790 });
  assert.equal(Storage.getWatched('series', 'tt1').v.done, true);
});

test('a damaged watched value reads as empty', async () => {
  const { Storage } = await fresh();
  store.setItem('stv.watched', '"nope"');
  assert.deepEqual(Storage.getWatched('series', 'tt1'), {});
  store.setItem('stv.watched', JSON.stringify({ 'series:tt1': [1, 2] }));
  assert.deepEqual(Storage.getWatched('series', 'tt1'), {});
});

test('watched belongs to the profile and goes with it', async () => {
  const { Storage, Profiles } = await fresh();
  const rec = { type: 'series', id: 'tt1', videoId: 'v', time: 500, duration: 1000 };
  Storage.saveWatched(rec);
  const kid = Profiles.add('Kid');
  Profiles.setActive(kid.id);
  assert.deepEqual(Storage.getWatched('series', 'tt1'), {});
  Storage.saveWatched(rec);
  Profiles.remove(kid.id);
  assert.equal(store.getItem(`stv.p.${kid.id}.watched`), null);
  Profiles.setActive(Profiles.GUEST);
  Storage.saveWatched({ ...rec, id: 'tt2' });
  assert.deepEqual(Storage.getWatched('series', 'tt2'), {});
});

test('removing a title\'s progress removes its watched record; only 500 titles are kept', async () => {
  const { Storage } = await fresh();
  for (let i = 0; i < 501; i++) Storage.saveWatched({ type: 'series', id: `t${i}`, videoId: 'v', time: 500, duration: 1000 });
  assert.deepEqual(Storage.getWatched('series', 't0'), {});
  assert.ok(Storage.getWatched('series', 't500').v);
  Storage.removeLibraryEntry('series', 't500');
  assert.deepEqual(Storage.getWatched('series', 't500'), {});
});
```

Also extend the existing defaults test to assert `skipEnabled === true` and `skipSource === 'introdb'`.

- [ ] **Step 2: Run** `node --test test/unit/storage.test.js`. Expected: the new tests FAIL (`watchedBar` is not a function).
- [ ] **Step 3: Implement** the interfaces above in `ui/js/storage.js`. The 500-title test saves in order, so give ties on `at` a stable order (drop the first-inserted).
- [ ] **Step 4: Run** `node --test test/unit/storage.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: keep watch progress per episode`.

---

### Task 2: Write `watched` from the player, show bars in the season list

**Files:**
- Modify: `ui/js/player.js` (`saveProgress`, about line 474), `ui/js/screens/detail.js` (`episodeCard`, about line 153)
- Test: `test/component/screens.test.js` (season list), `test/component/player.test.js` (writing)

**Interfaces:**
- Consumes: `Storage.saveWatched`, `Storage.getWatched`, `watchedBar` (Task 1).
- Produces: `saveProgress` also calls `Storage.saveWatched({ type, id, videoId, time, duration, creditsStart: s.skip?.creditsStart() })`. `s.skip` does not exist until Task 6; the optional call is intentional.

- [ ] **Step 1: Write the failing component tests.**
  - In `screens.test.js`: seed `stv.watched` for the mock series with episode 1 `{ time: 1700, duration: 1800 }`, episode 2 `{ time: 450, duration: 1800 }` and nothing for episode 3; open the title page; check episode 1's `.progress-strip > div` has `width: 100%`, episode 2's has `width: 25%`, and episode 3 has no `.progress-strip`.
  - In `player.test.js`: open the player on a mock episode through the fake native shell, seek to 600, close; check `JSON.parse(localStorage['stv.watched'])['series:<id>'][<videoId>].time` is about 600, and that the `stv.library` record is still written.
- [ ] **Step 2: Run** both files. Expected: the new checks FAIL.
- [ ] **Step 3: Implement.** In `episodeCard`, replace the single-entry check with `const bar = watchedBar(watched[v.id]); if (bar !== null) thumb.append(progressBar(bar));`, reading `Storage.getWatched(meta.type, meta.id)` once per render. An episode that only the old library entry knows (played before this change) keeps its bar: fall back to `entry` when `watched` has nothing for `entry.videoId`.
- [ ] **Step 4: Run** both files. Expected: PASS.
- [ ] **Step 5: Commit** `fix: show a progress bar on every episode that was played`.

---

### Task 3: `skipsegments.js`, the pure part

**Files:**
- Create: `ui/js/skipsegments.js`
- Test: `test/unit/skipsegments.test.js`

**Interfaces:**
- Produces (a Segment is `{ kind: 'intro' | 'recap' | 'credits', start, end }`, seconds):
  - `episodeRef(meta, videoId) -> { imdb, season, episode } | null`: non-null only when `meta.type === 'series'` and `videoId` matches `/^(tt\d+):(\d+):(\d+)$/`.
  - `validSegment(seg, duration) -> Segment | null`: `null` unless `start` and `end` are finite, `start >= 0` and `end - start >= 5`. With a positive finite `duration`: `null` when `start >= duration`, and `end` is clamped to `duration`. With no usable `duration` the segment passes unclamped.
  - `segmentsFromChapters(chapters, duration) -> Segment[]`: `chapters` is mpv's `[{ title, time }]`; each matching chapter runs to the next chapter's `time`, or to `duration` for the last.
  - `segmentsFromIntroDb(json, duration) -> Segment[]`: `intro`, `recap`, `outro` (→ `credits`), each `{ start_ms, end_ms }` or `null`.
  - `segmentsFromJellyfin(json, duration) -> Segment[]`: `json.Items[]` with `Type` `Intro` / `Recap` / `Outro` (→ `credits`), `StartTicks` and `EndTicks` in 100 ns ticks.
  - `mergeSegments(...lists) -> Segment[]`: for each kind the first list that has it wins; sorted by `start`.
  - `activeSegment(segments, time) -> Segment | null`: the segment with `start <= time < end - 1`.
  - `skipLabel(seg, hasNext) -> string`: `'Skip intro'`, `'Skip recap'`, `'Skip credits'`, or `'Next episode'` for credits when `hasNext`.

- [ ] **Step 1: Write the failing tests** in `test/unit/skipsegments.test.js`:

```js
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
```

- [ ] **Step 2: Run** `node --test test/unit/skipsegments.test.js`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `ui/js/skipsegments.js`. Chapter patterns, whole words, case-insensitive, from the spec:
  intro `intro|opening|op|title sequence|theme`; recap `recap|previously`; credits `credits|ending|ed|outro|end credits`.
- [ ] **Step 4: Run** the file. Expected: PASS.
- [ ] **Step 5: Commit** `feat: read skip segments from chapters and timestamp answers`.

---

### Task 4: `skipprovider.js`, IntroDB

**Files:**
- Create: `ui/js/skipprovider.js`
- Test: `test/unit/skipprovider.test.js`

**Interfaces:**
- Consumes: `episodeRef`, `segmentsFromIntroDb` (Task 3).
- Produces:
  - `export const INTRODB_API = 'https://api.introdb.app'`
  - `loadOnlineSegments({ meta, videoId, duration, settings, signal, fetchText }) -> Promise<Segment[]>`. Never rejects. Returns `[]` without asking when `settings.skipEnabled` is false, `settings.skipSource === 'chapters'`, or `episodeRef` is `null`. For `'introdb'` it asks `${INTRODB_API}/segments?imdb_id=<imdb>&season=<n>&episode=<n>`. `'aiostreams'` returns `[]` until Task 8.
  - `fetchText(url, { signal }) -> Promise<string>`; the default uses `window.shell.proxyFetch(url)` when the shell has it (`{ ok, status, body }`, as `loadSubtitleAsVtt` in `ui/js/player.js` does) and `fetch` otherwise, with an 8000 ms timeout. IntroDB does not allow cross-origin requests from the app, so the shell path is the real one; `fetch` serves the browser tests.
  - Parsed answers are cached in memory by `source|videoId`, at most 24; a thrown or non-JSON answer is not cached.
  - `clearSkipCache()` for tests.

- [ ] **Step 1: Write the failing tests** in `test/unit/skipprovider.test.js` with an injected `fetchText` that records URLs:
  - asks exactly `https://api.introdb.app/segments?imdb_id=tt0944947&season=1&episode=2` for `tt0944947:1:2` and returns the two segments of the Task 3 IntroDB fixture;
  - a second call for the same episode makes no second request;
  - makes no request for `skipEnabled: false`, for `skipSource: 'chapters'`, for a movie, and for `kitsu:12:3`;
  - resolves `[]` when `fetchText` rejects and when it returns `'<html>'`, and asks again on the next call;
  - the requested URL contains nothing but the host, `imdb_id`, `season` and `episode` even when `meta` carries other fields.
- [ ] **Step 2: Run** `node --test test/unit/skipprovider.test.js`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `ui/js/skipprovider.js`.
- [ ] **Step 4: Run** the file. Expected: PASS.
- [ ] **Step 5: Commit** `feat: look up skip segments on IntroDB`.

---

### Task 5: Chapters from libmpv

**Files:**
- Modify: `native/mpvcontroller.cpp` (`kObserved`, line 10), `ui/js/mpv-video.js` (`_onProperty`, the `src` setter), `test/lib/fake-native-shell.js`
- Test: `test/component/native-flow.test.js`, `test/integration/native.test.js`
- Create: `test/lib/sample-chapters.webm`, served by `test/lib/mock-addon.js` beside `sample.webm`

**Interfaces:**
- Produces: `MpvVideo.chapters` (`[{ title, time }]`, `[]` after every `src` change) and a `chapterschange` event when mpv reports `chapter-list`. The fake shell emits `chapter-list` on load from `window.__fakeMpv.chapters` (default `[]`).

- [ ] **Step 1: Write the failing tests.**
  - Component (`native-flow.test.js`): set `window.__fakeMpv.chapters = [{ title: 'Intro', time: 5 }, { title: 'Part 1', time: 60 }]` before playback; check the session video's `chapters` equals it after load, and is `[]` again after the player opens another file with no chapters.
  - Integration (`native.test.js`): load `${mockAddon.BASE}/sample-chapters.webm` and check `chapter-list` arrives over the bridge with a chapter titled `Intro`.
- [ ] **Step 2: Make the sample.** `ffmpeg -i test/lib/sample.webm -i chapters.ffmeta -map_metadata 1 -map_chapters 1 -c copy test/lib/sample-chapters.webm`, with chapters `Intro` at 0 to 10 s, `Part 1` at 10 to 22 s, `Credits` at 22 to 30 s. Confirm with `ffprobe -show_chapters`.
- [ ] **Step 3: Run** the component file. Expected: the new check FAILS.
- [ ] **Step 4: Implement.** Add `"chapter-list"` to `kObserved`; handle it in `_onProperty`; reset in the `src` setter; emit it from the fake shell.
- [ ] **Step 5: Run** the component file. Expected: PASS. The integration check runs in CI.
- [ ] **Step 6: Commit** `feat: report the file's chapters to the player`.

---

### Task 6: The Skip button in the player

**Files:**
- Create: `ui/js/skipbutton.js`
- Modify: `ui/js/player.js` (control row about line 125, `loadedmetadata` and `timeupdate` handlers, `makeKeyHandler`, `closePlayer`), `ui/css` (the stylesheet that holds `.player-btn`)
- Test: `test/component/player.test.js`

**Interfaces:**
- Consumes: `segmentsFromChapters`, `mergeSegments`, `activeSegment`, `skipLabel` (Task 3); `loadOnlineSegments` (Task 4); `video.chapters` and `chapterschange` (Task 5).
- Produces: `createSkip({ root, video, ctx, settings, rowButton, onNext }) -> skip`, where `rowButton` is the hidden control-row button made with the player's own `button()` helper, and `skip` has:
  - `load()`: called on `loadedmetadata`; starts the online lookup in the background.
  - `tick()`: called on `timeupdate`, `seeked` and `chapterschange`; shows or hides the button for the current position.
  - `holdsOk` (boolean): true during the first 8000 ms a segment's button is shown while the player mode is `hidden`.
  - `activate()`: seeks to `Math.min(seg.end, video.duration - 1)`, or calls `onNext()` for credits with a next episode.
  - `dismiss()`: hides the button for the current segment until the position leaves it.
  - `creditsStart() -> number | undefined`.
  - `destroy()`.
- Player wiring: `createSkip` is only called when `settings.skipEnabled`. In `makeKeyHandler`, in `hidden` mode and before the existing Enter and Back lines: `if (s.skip?.holdsOk && Nav.isEnterKey(k)) { s.skip.activate(); return true; }` and `if (s.skip?.holdsOk && Nav.isBackKey(k)) { s.skip.dismiss(); return true; }`. After the 8 s, Back leaves the player as it does today (a call made here, not in the spec). The floating button is not shown while the mode is `controls`, the Cast & more panel is open or a modal is open; the row button is shown for as long as a segment is active.
- DOM: floating button `button.skip-button` inside `#player-root` with class `holds-ok` during the focus window; row button `.player-btn[data-skip]`.

- [ ] **Step 1: Write the failing component tests** in `player.test.js`, opening the player through the fake native shell with `meta: { id: 'tt0944947', type: 'series', name: 'X' }`, `videoId: 'tt0944947:1:2'`, and `page.route('https://api.introdb.app/**')` answering `{ intro: { start_ms: 6000, end_ms: 105000 }, recap: null, outro: { start_ms: 1700000, end_ms: 1790000 } }` (the fake file is 1800 s):
  1. no `.skip-button` visible at 2 s; visible with text `Skip intro` and class `holds-ok` once the position passes 6 s;
  2. Enter seeks to 105 (`window.__mpvLog` has `['command', 'seek', '105', 'absolute']` or the facade's equivalent), playback is not paused, and the button is gone;
  3. seek back to 20: the button returns; after 8.5 s it has no `holds-ok` and Enter pauses;
  4. seek to 20 again, Back: the button hides and the player is still open; a second Back closes the player;
  5. ArrowUp at 20 s: controls open, the floating button is hidden, `.player-btn[data-skip]` is visible and clicking it seeks to 105;
  6. with `nextVideo` and `onNext`, at 1710 s the button reads `Next episode` and Enter hands on the next episode; without them it reads `Skip credits` and seeks to 1790;
  7. with `window.__fakeMpv.chapters = [{ title: 'Intro', time: 30 }, { title: 'Part 1', time: 90 }]` the intro button shows at 30 to 90 (the file wins over IntroDB's 6 to 105) while credits still come from IntroDB;
  8. resumed at `resumeTime: 50` with the IntroDB intro: the button shows on start;
  9. IntroDB route answers 500, then separately delays 5 s: playback starts within the usual time, no `.skip-button`, no `.toast`;
  10. `skipEnabled: false` in `stv.settings`: no request reaches the route and no button exists;
  11. closing the player after passing 1700 s leaves `done: true` in `stv.watched` for that episode.
- [ ] **Step 2: Run** `node --test test/component/player.test.js`. Expected: the new checks FAIL.
- [ ] **Step 3: Implement** `ui/js/skipbutton.js` and the wiring. Style the button bottom right above the seek line, sized for ten-foot reading, with the app's focus ring while `holds-ok`.
- [ ] **Step 4: Run** the file. Expected: PASS.
- [ ] **Step 5: Commit** `feat: skip intros, recaps and credits from the player`.

---

### Task 7: Settings → Skip intro and credits

**Files:**
- Create: `ui/js/screens/skip.js`
- Modify: `ui/js/screens/settings.js` (beside the Cast & more row, line 91), `ui/js/main.js` (`SCREENS`)
- Test: `test/component/settings-skip.test.js` (model it on `test/component/settings-cast.test.js`; pick a free `UI_PORT`)

**Interfaces:**
- Consumes: the Task 1 settings keys.
- Produces: route `skip`; `export function skipSummary(settings) -> string` (`'Off'`, `'On · IntroDB'`, `'On · AIOStreams'`, `'On · file chapters only'`); the Settings row has `data-setting="skip"`; rows inside carry `data-skip="enabled" | "source" | "aio-url" | "aio-user" | "aio-password"`.
- Copy: title `Skip intro and credits`. Intro line: `Shows a Skip button during intros, recaps and end credits. Chapters in the video file are used first. To find the rest, the title's IMDb id with its season and episode number is sent to the service you pick; nothing else is.` Source options: `IntroDB`, `My AIOStreams`, `File chapters only`. The password row shows `Set` or `Not set`, never the value.
- The three AIOStreams rows exist only while the source is `aiostreams`; text is entered with `oskPrompt`, as `castmore.js` does for the TMDB key. The address is stored without a trailing slash and without a trailing `/jellyfin`.

- [ ] **Step 1: Write the failing test:** reach the row from Settings with remote keys and see its summary `On · IntroDB`; toggle off and on (stored `skipEnabled`); pick each source and check the stored value and the summary; the AIOStreams rows appear only for that source; type an address with a trailing `/jellyfin/` and check it is stored trimmed; set a password and check the row reads `Set` and the page text does not contain it; values survive a reload; Back returns to Settings.
- [ ] **Step 2: Run** it. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat: settings for the Skip button`.

---

### Task 8: AIOStreams as a source

This task starts with a test against the user's real instance. It needs a sign-in the user puts in `~/.config/stremio-tv-dev/aiostreams.json` (`{ "url", "user", "password" }`) on the development machine. Never print the password, never copy the file into the repository, and stop and ask if the file is missing.

**Files:**
- Modify: `ui/js/skipprovider.js`, `docs/watched-bars-and-skip-design.md` (replace "Open: AIOStreams" with what was found)
- Test: `test/unit/skipprovider.test.js`

**Interfaces:**
- Consumes: `segmentsFromJellyfin`, `episodeRef` (Task 3).
- Produces: with `skipSource: 'aiostreams'` and all three `skipAio*` settings set, `loadOnlineSegments` returns the instance's segments; with any of them empty it returns `[]` without a request. Uses `fetchJson(url, { method, headers, body, signal })` injected like `fetchText` (default: `fetch`; the instance answers cross-origin requests and allows `Authorization` and `X-Emby-Token`). The access token is kept in memory only, and one `401` clears it and signs in again once.

- [ ] **Step 1: Find out how the instance answers.** With a throwaway script outside the repository, against `<url>/jellyfin`:
  1. `POST /Users/AuthenticateByName` with `{ "Username", "Pw" }` and header `Authorization: MediaBrowser Client="Stremio TV", Device="TV", DeviceId="stremio-tv", Version="1"`; expect `AccessToken`.
  2. Find the episode for `tt0944947` season 1 episode 2: try `GET /Items?AnyProviderIdEquals=imdb.tt0944947&Recursive=true`, then `GET /Items?SearchTerm=…&IncludeItemTypes=Series`, then `GET /Shows/{seriesId}/Episodes?season=1`.
  3. `GET /MediaSegments/{episodeId}`; compare with IntroDB's answer for the same episode (intro 6 to 105 s).
  Write down the working requests, the id scheme and the answer's shape in the design doc.
- [ ] **Step 2: Decide.** If an episode can be reached from `{ imdb, season, episode }` in at most three requests, continue. If not, remove `My AIOStreams` and its three rows from `ui/js/screens/skip.js` and its test, remove the three `skipAio*` defaults, record why in the design doc, commit `docs: record why AIOStreams is not a skip source`, and end the task.
- [ ] **Step 3: Write the failing unit tests** with an injected `fetchJson` replaying the recorded answers (ids and tokens replaced by made-up ones): the requests go only to the configured address; the token travels in the header found in Step 1 and never in a URL; segments match; a `401` signs in again once and a second `401` returns `[]`; a missing setting makes no request; the password appears in the sign-in body only.
- [ ] **Step 4: Run.** Expected: FAIL.
- [ ] **Step 5: Implement** the `'aiostreams'` branch.
- [ ] **Step 6: Run.** Expected: PASS. Then repeat Step 1's lookup through the app's own code path with the real sign-in for one episode and confirm the button shows.
- [ ] **Step 7: Commit** `feat: use AIOStreams' skip markers as a source`.

---

### Task 9: Documentation and the full run

**Files:**
- Modify: `README.md` (features list and the player section)

- [ ] **Step 1:** Add two short entries to `README.md`: watched bars per episode, and the Skip button with its three sources and what each sends where.
- [ ] **Step 2: Run** `npm run lint`, `node test/run-level.js unit`, `node test/run-level.js component`. Expected: all pass, and the combined coverage is not below the gate in `.github/workflows/ci.yml`. If it is, add tests for the uncovered lines; do not add exclusions.
- [ ] **Step 3: Commit** `docs: describe watched bars and the Skip button`.
- [ ] **Step 4:** Open the pull request against `claude/stremio-plasma-bigscreen-02xf7c`; the integration level (Task 5's chapter check) runs there.
