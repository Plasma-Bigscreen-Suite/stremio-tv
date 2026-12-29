// Cast & more helpers (ui/js/castinfo.js): meta normalisation, options, the
// add-on `castinfo` payload and timed cues. Pure, offline.
const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../../ui/js/castinfo.js');

test('strings, urls and names are bounded and folded', async () => {
  const { clean, fold, safeUrl, posInt, compact } = await load();
  assert.equal(clean('  hi  '), 'hi');
  assert.equal(clean('   '), undefined);
  assert.equal(clean(5), undefined);
  assert.equal(clean('abcdef', 3), 'abc');
  assert.equal(fold('  José   ÁLVAREZ '), 'jose alvarez');
  assert.equal(safeUrl(' https://a.example/x.jpg '), 'https://a.example/x.jpg');
  assert.equal(safeUrl('http://a.example/'), 'http://a.example/');
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/plain,x', 'not a url', '', null, 7, 'https://a.example/' + 'x'.repeat(2000)]) {
    assert.equal(safeUrl(bad), null, String(bad).slice(0, 30));
  }
  assert.equal(posInt('42'), 42);
  assert.equal(posInt(7), 7);
  for (const bad of [0, -1, 1.5, 'x', null, '1.5']) assert.equal(posInt(bad), undefined);
  assert.deepEqual(compact({ a: 1, b: undefined, c: null }), { a: 1, c: null });
});

test('cinemeta-style meta: strings, links, directors and writers', async () => {
  const { castFromMeta } = await load();
  const info = castFromMeta({
    type: 'movie',
    cast: ['Ada Example', '  ', 'Ben Sample', 'ada  example', 5, null],
    links: [
      { name: 'Cleo Demo', category: 'CAST', url: 'stremio:///search?search=Cleo' },
      { name: 'Dan Fiction', category: 'actor' },
      { name: 'Eve Made-Up', category: 'Actors' },
      { name: 'Comedy', category: 'Genres' },
      { name: 'Flo Director', category: 'Directors' },
      { name: 'Gus Writer', category: 'writers' },
      null,
    ],
    director: ['Flo Director', 'Hal Helm'],
    writer: 'Gus Writer',
  });
  assert.equal(info.label, 'Cast');
  assert.deepEqual(info.people.map((p) => p.name), ['Ada Example', 'Ben Sample', 'Cleo Demo', 'Dan Fiction', 'Eve Made-Up']);
  assert.deepEqual(info.people[0], { key: 'name:ada example', name: 'Ada Example' });
  assert.deepEqual(info.crew, [
    { key: 'name:flo director', name: 'Flo Director', job: 'Director' },
    { key: 'name:hal helm', name: 'Hal Helm', job: 'Director' },
    { key: 'name:gus writer', name: 'Gus Writer', job: 'Writer' },
  ]);
});

test('rich objects keep ids, roles and validated photos; empty fields are omitted', async () => {
  const { castFromMeta } = await load();
  const info = castFromMeta({
    type: 'movie',
    credits_cast: [
      { id: 'nm0000001', name: 'Ada Example', character: 'Captain Nobody', photo: 'https://img.example/a.jpg', bio: 'Born nowhere.',
        credits: [
          { id: 'tt1', type: 'movie', title: 'Fake Film', year: 2001, poster: 'https://img.example/p.jpg' },
          { title: 'Untyped', year: '2019-05', kind: 'Series', poster: 'javascript:x' },
          { title: 'Fake Film', id: 'tt1' },
          { name: 'Named Show', type: 'series' },
          { title: '' },
          'junk',
        ] },
      { id: 77, name: 'Ben Sample', role: 'Cook', profile_path: 'not-a-url' },
      { name: 'Cleo Demo', tmdb_id: '123', image: 'http://img.example/c.png' },
      { id: 'abc', name: 'Dan Fiction' },
      { name: '' },
      [],
    ],
  });
  assert.deepEqual(info.people[0], {
    key: 'imdb:nm0000001', name: 'Ada Example', character: 'Captain Nobody', photo: 'https://img.example/a.jpg', bio: 'Born nowhere.',
    credits: [
      { key: 'id:tt1', title: 'Fake Film', year: '2001', kind: 'Film', poster: 'https://img.example/p.jpg', type: 'movie', id: 'tt1' },
      { key: 'title:untyped:2019', title: 'Untyped', year: '2019', kind: 'Series' },
      { key: 'title:named show:', title: 'Named Show', kind: 'Series', type: 'series' },
    ],
  });
  assert.deepEqual(info.people[1], { key: 'id:77', name: 'Ben Sample', character: 'Cook' });
  assert.deepEqual(info.people[2], { key: 'tmdb:123', name: 'Cleo Demo', photo: 'http://img.example/c.png', tmdbId: 123 });
  assert.equal(info.people[3].key, 'id:abc');
  for (const p of info.people) for (const v of Object.values(p)) assert.notEqual(v, undefined);
});

test('de-duplication keeps billing order and merges an id into a bare name', async () => {
  const { castFromMeta } = await load();
  const info = castFromMeta({
    type: 'movie',
    cast: ['Ada Example', { id: 'nm1', name: 'Ben Sample' }, { id: 'nm2', name: 'Ben Sample' }],
    credits_cast: [{ id: 'nm9', name: 'ADA EXAMPLE', character: 'Boss' }, { id: 'nm1', name: 'Other Spelling', photo: 'https://i.example/b.jpg' }],
  });
  // credits_cast is read first, so it leads the billing
  assert.deepEqual(info.people.map((p) => [p.key, p.name]), [
    ['imdb:nm9', 'ADA EXAMPLE'], ['imdb:nm1', 'Other Spelling'], ['imdb:nm2', 'Ben Sample'],
  ]);
  const late = castFromMeta({ cast: ['Ada Example'], credits_cast: [{ name: 'Ada Example', character: 'Boss' }] });
  assert.deepEqual(late.people, [{ key: 'name:ada example', name: 'Ada Example', character: 'Boss' }]);
});

test('the cast is capped', async () => {
  const { castFromMeta } = await load();
  const cast = Array.from({ length: 80 }, (_, i) => `Person ${i}`);
  assert.equal(castFromMeta({ cast }).people.length, 60);
  const crew = Array.from({ length: 80 }, (_, i) => `Crew ${i}`);
  assert.equal(castFromMeta({ director: crew }).crew.length, 40);
});

test('labels: movie, series, episode with its own cast', async () => {
  const { castFromMeta } = await load();
  const meta = {
    type: 'series',
    cast: ['Series Star'],
    videos: [
      { id: 'tt9:1:1', season: 1, episode: 1, cast: ['Guest One', { name: 'Series Star', character: 'Lead' }], director: 'Episode Director', crew: [{ name: 'Ed Editor', job: 'Editor' }, { name: 'No Job' }] },
      { id: 'tt9:1:2', season: 1, episode: 2 },
      null,
    ],
    director: ['Series Director'],
    credits_crew: [{ id: 'nm5', name: 'Cam Eraman', job: 'Director of Photography' }, 'plain string'],
  };
  const ep = castFromMeta(meta, 'tt9:1:1');
  assert.equal(ep.label, 'Episode cast');
  assert.deepEqual(ep.people.map((p) => p.name), ['Guest One', 'Series Star']);
  assert.equal(ep.people[1].character, 'Lead');
  assert.deepEqual(ep.crew.map((c) => `${c.name}:${c.job}`), [
    'Episode Director:Director', 'Series Director:Director', 'Ed Editor:Editor', 'Cam Eraman:Director of Photography',
  ]);
  assert.equal(castFromMeta(meta, 'tt9:1:2').label, 'Series cast');
  assert.equal(castFromMeta(meta, 'tt9:1:3').label, 'Series cast');
  assert.equal(castFromMeta(meta).label, 'Series cast');
  assert.equal(castFromMeta({ type: 'movie', cast: ['A'] }, 'tt9:1:1').label, 'Cast');
});

test('crew order is directors, then writers, then the rest, without repeats', async () => {
  const { castFromMeta } = await load();
  const { crew } = castFromMeta({
    credits_crew: [{ name: 'Mo Music', job: 'Original Music Composer' }, { name: 'Wes Writer', job: 'Screenplay' }, { name: 'Dee Rector', job: 'Director' }],
    director: 'Dee Rector',
    writer: ['Wes Writer'],
  });
  assert.deepEqual(crew.map((c) => `${c.name}:${c.job}`), ['Dee Rector:Director', 'Wes Writer:Writer', 'Wes Writer:Screenplay', 'Mo Music:Original Music Composer']);
});

test('malformed input never throws', async () => {
  const { castFromMeta, castExtras, activeCue, earlierCues, mergeCast } = await load();
  for (const bad of [undefined, null, 5, 'x', [], { cast: 5, videos: 'x', links: 3, director: 7 }, { cast: [[], {}, { name: 5 }], videos: [5] }]) {
    const info = castFromMeta(bad, 5);
    assert.deepEqual(info.people, []);
    assert.deepEqual(info.crew, []);
    assert.deepEqual(castExtras(bad), { trivia: [], music: { timed: false, tracks: [] } });
  }
  assert.equal(activeCue(undefined, 5), null);
  assert.deepEqual(earlierCues(null, 5), []);
  assert.deepEqual(mergeCast(undefined, undefined), { label: 'Cast', people: [], crew: [] });
});

test('merging enrichment keeps billing, fills known people and adds the rest after them', async () => {
  const { mergeCast, castFromMeta } = await load();
  const base = castFromMeta({ type: 'movie', cast: ['Ada Example', 'Ben Sample'], director: 'Dee Rector' });
  const merged = mergeCast(base, {
    label: 'Cast',
    people: [
      { key: 'tmdb:2', name: 'Ben Sample', tmdbId: 2, photo: 'https://i.example/b.jpg', character: 'Cook' },
      { key: 'tmdb:9', name: 'Stranger Danger', tmdbId: 9 },
      { key: 'tmdb:1', name: 'ada example', character: 'Boss', bio: 'Bio.' },
    ],
    crew: [{ key: 'tmdb:5', name: 'Dee Rector', job: 'Director' }, { key: 'tmdb:6', name: 'Dee Rector', job: 'Director' }, { key: 'name:dee rector', name: 'Dee Rector', job: 'Director' }],
  });
  assert.deepEqual(merged.people.map((p) => [p.key, p.name, p.character]), [['tmdb:1', 'Ada Example', 'Boss'], ['tmdb:2', 'Ben Sample', 'Cook'], ['tmdb:9', 'Stranger Danger', undefined]]);
  const twice = mergeCast({ label: 'Cast', people: [{ key: 'nm:1', name: 'Ada Example' }], crew: [] }, { people: [{ key: 'tmdb:1', name: 'ada example' }] });
  assert.deepEqual(twice.people.map((p) => p.key), ['nm:1'], 'a name already listed under another id is not listed twice');
  assert.equal(merged.people[1].photo, 'https://i.example/b.jpg');
  assert.equal(merged.people[0].bio, 'Bio.');
  assert.deepEqual(merged.crew.map((c) => c.key), ['name:dee rector'], 'a credit known by name is not listed again under an id');
  const namesakes = mergeCast({ label: 'Cast', people: [], crew: [] }, { crew: [{ key: 'tmdb:5', name: 'Dee Rector', job: 'Director' }, { key: 'tmdb:6', name: 'Dee Rector', job: 'Director' }] });
  assert.deepEqual(namesakes.crew.map((c) => c.key), ['tmdb:5', 'tmdb:6'], 'two ids are two people');
  assert.equal(merged.label, 'Cast');
  assert.deepEqual(base.people[0], { key: 'name:ada example', name: 'Ada Example' }, 'the base is not mutated');
});

test('merging: an empty base takes the extra; episode cast leads a series base', async () => {
  const { mergeCast } = await load();
  const extra = { label: 'Episode cast', people: [{ key: 'id:g', name: 'Guest' }, { key: 'name:star', name: 'Star' }], crew: [] };
  const series = { label: 'Series cast', people: [{ key: 'imdb:nm1', name: 'Star', character: 'Lead' }, { key: 'name:other', name: 'Other' }], crew: [] };
  const r = mergeCast(series, extra);
  assert.equal(r.label, 'Episode cast');
  assert.deepEqual(r.people.map((p) => [p.name, p.character]), [['Guest', undefined], ['Star', 'Lead']]);
  const empty = mergeCast({ label: 'Cast', people: [], crew: [] }, { people: [{ key: 'id:a', name: 'A' }] });
  assert.deepEqual(empty, { label: 'Cast', people: [{ key: 'id:a', name: 'A' }], crew: [] });
  const again = mergeCast({ label: 'Episode cast', people: [{ key: 'id:a', name: 'A' }], crew: [] }, extra);
  assert.deepEqual(again.people, [{ key: 'id:a', name: 'A' }]);
  assert.equal(again.label, 'Episode cast');
});

test('options come from the settings', async () => {
  const { castOptions } = await load();
  const on = { castEnabled: true, castAuto: 'both', castSeconds: 5, castSide: 'left', castMovies: true, castSeries: true, castTrivia: true, castMusic: true, castCrew: true, castTmdbKey: '' };
  assert.deepEqual(castOptions(on, 'movie'), { onStart: true, onPause: true, ms: 5000, side: 'left', tabs: ['cast', 'trivia', 'music', 'crew'], tmdbKey: '', proxy: null });
  assert.equal(castOptions({ ...on, castEnabled: false }, 'movie'), null);
  assert.equal(castOptions({ ...on, castMovies: false }, 'movie'), null);
  assert.equal(castOptions({ ...on, castSeries: false }, 'series'), null);
  assert.ok(castOptions({ ...on, castMovies: false }, 'series'));
  for (const type of ['channel', 'tv', undefined]) assert.equal(castOptions(on, type), null);
  const auto = (castAuto) => { const o = castOptions({ ...on, castAuto }, 'movie'); return [o.onStart, o.onPause]; };
  assert.deepEqual(auto('start'), [true, false]);
  assert.deepEqual(auto('pause'), [false, true]);
  assert.deepEqual(auto('manual'), [false, false]);
  assert.deepEqual(auto('both'), [true, true]);
  assert.deepEqual(auto('weird'), [true, true]);
  const ms = (castSeconds) => castOptions({ ...on, castSeconds }, 'movie').ms;
  assert.deepEqual([3, 5, 8, '8'].map(ms), [3000, 5000, 8000, 8000]);
  assert.deepEqual([4, 0, 'x', null, undefined].map(ms), [5000, 5000, 5000, 5000, 5000]);
  assert.equal(castOptions({ ...on, castSide: 'right' }, 'movie').side, 'right');
  assert.equal(castOptions({ ...on, castSide: 'up' }, 'movie').side, 'left');
  assert.deepEqual(castOptions({ ...on, castTrivia: false, castCrew: false }, 'movie').tabs, ['cast', 'music']);
  assert.deepEqual(castOptions({ ...on, castMusic: false }, 'movie').tabs, ['cast', 'trivia', 'crew']);
  assert.equal(castOptions({ ...on, castTmdbKey: '  k  ' }, 'movie').tmdbKey, 'k');
  assert.deepEqual(castOptions({ ...on, castProxy: 'mediaflow', castProxyUrl: 'mf.example', castProxyPassword: 'p' }, 'movie').proxy,
    { kind: 'mediaflow', ready: true, base: 'https://mf.example', user: '', password: 'p' });
  assert.deepEqual(castOptions({}, 'movie').tabs, ['cast', 'trivia', 'music', 'crew'], 'missing settings mean defaults');
  assert.ok(castOptions(null, 'series'));
});

const payload = (over = {}) => ({
  castinfo: {
    id: 'tt1:1:4', scope: 'episode',
    cast: [{ id: 'nm1', name: 'Ada Example', character: 'Cmdr Nobody', photo: 'https://i.example/a.jpg' }, { name: '' }],
    crew: [{ id: 'nm2', name: 'Dee Rector', job: 'Director' }, { name: 'No Job' }, { name: 'Writer W', job: 'Writer' }, { name: 'Ed Editor', job: 'Editor' }, { name: 'Ed Editor', job: 'editor' }],
    trivia: [
      { title: 'Made up', text: '  The set was a car park.  ', source: 'Fiction Weekly', sourceUrl: 'https://news.example/1', spoiler: true },
      { text: 'No flags.', sourceUrl: 'javascript:x', spoiler: 'true' },
      { text: '   ' },
      { title: 'No text' },
      'junk',
    ],
    music: {
      edition: { name: 'Theatrical', runtime: 6924 },
      tracks: [
        { title: 'Theme', artist: 'The Examples', album: 'Fake OST', artwork: 'https://i.example/t.jpg', start: 2209, end: 2437.5 },
        { title: 'Bad cue', start: 10, end: 5 },
        { title: 'Negative', start: -1, end: 5 },
        { title: 'Text cue', start: '1', end: '9' },
        { title: 'Infinite', start: 0, end: Infinity },
        { title: 'Untimed' },
        { artist: 'No title', start: 1, end: 2 },
      ],
    },
    ...over,
  },
});
const ctx = { type: 'series', id: 'tt1', videoId: 'tt1:1:4', duration: 6925.5 };

test('add-on payload: validated, bounded, verified cues', async () => {
  const { castExtras } = await load();
  const x = castExtras(payload(), ctx);
  assert.equal(x.cast.label, 'Episode cast');
  assert.deepEqual(x.cast.people, [{ key: 'imdb:nm1', name: 'Ada Example', character: 'Cmdr Nobody', photo: 'https://i.example/a.jpg' }]);
  assert.deepEqual(x.cast.crew.map((c) => `${c.name}:${c.job}`), ['Dee Rector:Director', 'Writer W:Writer', 'Ed Editor:Editor']);
  assert.deepEqual(x.trivia, [
    { key: 'trivia:0', title: 'Made up', text: 'The set was a car park.', source: 'Fiction Weekly', sourceUrl: 'https://news.example/1', spoiler: true },
    { key: 'trivia:1', text: 'No flags.', spoiler: false },
  ]);
  assert.equal(x.music.timed, true);
  assert.deepEqual(x.music.tracks[0], { key: 'music:0', title: 'Theme', artist: 'The Examples', album: 'Fake OST', artwork: 'https://i.example/t.jpg', start: 2209, end: 2437.5 });
  assert.deepEqual(x.music.tracks.map((t) => [t.title, t.start]), [
    ['Theme', 2209], ['Bad cue', undefined], ['Negative', undefined], ['Text cue', undefined], ['Infinite', undefined], ['Untimed', undefined],
  ]);
  assert.equal(Object.hasOwn(x.music.tracks[1], 'start'), false);
});

test('add-on payload: wrong id or edition keeps the tracks but drops their times', async () => {
  const { castExtras } = await load();
  const check = (x) => {
    assert.equal(x.music.timed, false);
    assert.equal(x.music.tracks.length, 6);
    assert.ok(x.music.tracks.every((t) => !('start' in t) && !('end' in t)));
  };
  check(castExtras(payload({ id: 'tt1:1:5' }), ctx));
  check(castExtras(payload(), { ...ctx, duration: 6930 }));
  check(castExtras(payload(), { ...ctx, duration: 6921 - 0.5 }));
  check(castExtras(payload(), { ...ctx, duration: undefined }));
  check(castExtras(payload({ music: { tracks: payload().castinfo.music.tracks } }), ctx));
  check(castExtras(payload({ music: { edition: { runtime: '6924' }, tracks: payload().castinfo.music.tracks } }), ctx));
  assert.equal(castExtras(payload({ id: 'tt1:1:5' }), ctx).cast.label, 'Series cast');
  // exactly 3 seconds off still counts
  assert.equal(castExtras(payload(), { ...ctx, duration: 6927 }).music.timed, true);
  assert.equal(castExtras(payload(), { ...ctx, duration: 6921 }).music.timed, true);
  // movie: id is the meta id, label is Cast; with no times at all nothing is "timed"
  const movie = castExtras({ castinfo: { id: 'tt7', cast: ['Ada Example'].map((name) => ({ name })), music: { edition: { runtime: 100 }, tracks: [{ title: 'No times' }] } } }, { type: 'movie', id: 'tt7', duration: 100 });
  assert.equal(movie.cast.label, 'Cast');
  assert.equal(movie.music.timed, false);
  assert.equal(movie.music.tracks.length, 1);
});

test('add-on payload: lists are bounded and missing parts are empty', async () => {
  const { castExtras } = await load();
  const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const x = castExtras({ castinfo: {
    id: 'tt1',
    cast: many(90, (i) => ({ id: `nm${i}`, name: `P ${i}` })),
    trivia: many(60, (i) => ({ text: `Fact ${i} ${'x'.repeat(2000)}` })),
    music: { tracks: many(130, (i) => ({ title: `T${i}` })) },
  } }, { type: 'movie', id: 'tt1' });
  assert.equal(x.cast.people.length, 60);
  assert.equal(x.trivia.length, 40);
  assert.equal(x.trivia[0].text.length, 1200);
  assert.equal(x.music.tracks.length, 100);
  const bare = castExtras({ castinfo: { id: 'tt1' } }, { type: 'movie', id: 'tt1' });
  assert.deepEqual(bare, { trivia: [], music: { timed: false, tracks: [] } });
  for (const bad of [null, {}, { castinfo: null }, { castinfo: [] }, 'x']) {
    assert.deepEqual(castExtras(bad, ctx), { trivia: [], music: { timed: false, tracks: [] } });
  }
  assert.deepEqual(castExtras({ castinfo: { id: 'tt1' } }), { trivia: [], music: { timed: false, tracks: [] } });
});

test('cues: start is in, end is out, earlier cues newest first', async () => {
  const { activeCue, earlierCues } = await load();
  const tracks = [
    { key: 'a', title: 'A', start: 0, end: 10 },
    { key: 'b', title: 'B', start: 10, end: 20 },
    { key: 'c', title: 'Overlap', start: 15, end: 30 },
    { key: 'u', title: 'Untimed' },
  ];
  assert.equal(activeCue(tracks, 0).key, 'a');
  assert.equal(activeCue(tracks, 9.99).key, 'a');
  assert.equal(activeCue(tracks, 10).key, 'b');
  assert.equal(activeCue(tracks, 15).key, 'b', 'first match in list order');
  assert.equal(activeCue(tracks, 20).key, 'c');
  assert.equal(activeCue(tracks, 30), null);
  assert.equal(activeCue(tracks, -1), null);
  assert.deepEqual(earlierCues(tracks, 10).map((t) => t.key), ['a']);
  assert.deepEqual(earlierCues(tracks, 20).map((t) => t.key), ['b', 'a']);
  assert.deepEqual(earlierCues(tracks, 100).map((t) => t.key), ['c', 'b', 'a']);
  assert.deepEqual(earlierCues(tracks, 9), []);
  assert.deepEqual(earlierCues([null, tracks[0]], 10).map((t) => t.key), ['a']);
});

test('an episode\'s own cast is not padded with the series\' regulars', async () => {
  const { castFromMeta } = await load();
  const meta = {
    type: 'series', cast: ['Regular One', 'Regular Two'],
    videos: [{ id: 'tt7:1:1', cast: ['Guest Only'] }, { id: 'tt7:1:2' }],
  };
  const own = castFromMeta(meta, 'tt7:1:1');
  assert.equal(own.label, 'Episode cast');
  assert.deepEqual(own.people.map((p) => p.name), ['Guest Only']);
  const fallback = castFromMeta(meta, 'tt7:1:2');
  assert.equal(fallback.label, 'Series cast');
  assert.deepEqual(fallback.people.map((p) => p.name), ['Regular One', 'Regular Two']);
});

test('add-on payload: a cast or crew that is not a list is nobody', async () => {
  const { castExtras } = await load();
  const extras = castExtras({ castinfo: { id: 'tt1', cast: 'nobody', crew: 'no one', trivia: { a: 1 }, music: [] } }, { type: 'movie', id: 'tt1' });
  assert.equal(extras.cast, undefined);
  assert.deepEqual(extras.trivia, []);
});
