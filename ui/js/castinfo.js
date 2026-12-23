// Cast & more: pure helpers. Turns what a meta object (or an add-on's `castinfo`
// resource) says into the small, validated shapes the player draws. No DOM, no
// network, no storage: garbage in gives empty lists, never an exception.

import { castProxy } from './castproxy.js';

const MAX_PEOPLE = 60;
const MAX_CREW = 40;
const MAX_TRIVIA = 40;
const MAX_TRACKS = 100;
const MAX_CREDITS = 30;
const NAME_MAX = 120;
const TEXT_MAX = 1200;
const BIO_MAX = 2000;
const URL_MAX = 2000;
const EDITION_TOLERANCE = 3; // seconds between the edition runtime and the playing file

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const toList = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

// Trimmed, length-bounded string, or undefined when empty or not a string.
export function clean(value, max = NAME_MAX) {
  if (typeof value !== 'string') return undefined;
  const s = value.trim();
  return s ? s.slice(0, max) : undefined;
}

// Case, diacritic and whitespace folded name, for matching and de-duplication.
export function fold(name) {
  return String(name).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function safeUrl(url) {
  const s = clean(url, URL_MAX + 1);
  if (!s || s.length > URL_MAX) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
}

export const posInt = (v) => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

// Drops undefined fields so no output object carries an empty value.
export const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

function idKey(raw) {
  const tmdbId = posInt(raw.tmdb_id ?? raw.tmdbId);
  const id = typeof raw.id === 'number' ? String(raw.id) : clean(raw.id, 80);
  if (tmdbId) return { key: `tmdb:${tmdbId}`, tmdbId };
  if (id && /^nm\d+$/.test(id)) return { key: `imdb:${id}` };
  if (id) return { key: `id:${id}` };
  return {};
}

function creditFrom(raw) {
  if (!isObject(raw)) return null;
  const title = clean(raw.title ?? raw.name);
  if (!title) return null;
  const type = raw.type === 'movie' || raw.type === 'series' ? raw.type : undefined;
  const kind = type === 'movie' ? 'Film' : type === 'series' ? 'Series' : raw.kind === 'Film' || raw.kind === 'Series' ? raw.kind : undefined;
  const year = /^\d{4}/.exec(String(raw.year ?? ''))?.[0];
  const id = typeof raw.id === 'number' ? String(raw.id) : clean(raw.id, 80);
  return compact({
    key: id ? `id:${id}` : `title:${fold(title)}:${year ?? ''}`,
    title, year, kind, poster: safeUrl(raw.poster) ?? undefined, type, id,
  });
}

function creditsFrom(list) {
  const out = [];
  for (const raw of toList(list).slice(0, MAX_CREDITS)) {
    const c = creditFrom(raw);
    if (c && !out.some((o) => o.key === c.key)) out.push(c);
  }
  return out;
}

// A cast entry: a plain name, or an object with whatever a meta add-on sends.
function personFrom(raw) {
  const o = typeof raw === 'string' ? { name: raw } : raw;
  if (!isObject(o)) return null;
  const name = clean(o.name);
  if (!name) return null;
  const { key, tmdbId } = idKey(o);
  const credits = creditsFrom(o.credits);
  return compact({
    key: key ?? `name:${fold(name)}`,
    name,
    character: clean(o.character ?? o.role),
    photo: safeUrl(o.photo ?? o.profile_path ?? o.image) ?? undefined,
    tmdbId,
    bio: clean(o.bio, BIO_MAX),
    credits: credits.length ? credits : undefined,
  });
}

const sameBilling = (a, b) =>
  a.key === b.key
  || (fold(a.name) === fold(b.name) && (a.key.startsWith('name:') || b.key.startsWith('name:')));

// Fills what `target` lacks from `source` (same person); an id beats a name key.
function fill(target, source) {
  for (const f of ['character', 'photo', 'tmdbId', 'bio', 'credits']) {
    if (target[f] === undefined && source[f] !== undefined) target[f] = source[f];
  }
  if (target.key.startsWith('name:')) target.key = source.key;
}

function addPerson(list, p) {
  const found = list.find((o) => sameBilling(o, p));
  if (found) fill(found, p);
  else if (list.length < MAX_PEOPLE) list.push({ ...p });
}

function peopleFrom(...sources) {
  const out = [];
  for (const src of sources) {
    for (const raw of toList(src)) {
      const p = personFrom(raw);
      if (p) addPerson(out, p);
    }
  }
  return out;
}

function crewFrom(raw, defaultJob) {
  const o = typeof raw === 'string' ? { name: raw } : raw;
  if (!isObject(o)) return null;
  const name = clean(o.name);
  const job = clean(o.job ?? defaultJob);
  if (!name || !job) return null;
  const { key } = idKey(o);
  return compact({ key: key ?? `name:${fold(name)}`, name, job, photo: safeUrl(o.photo ?? o.profile_path ?? o.image) ?? undefined });
}

const jobRank = (job) => (/^(co-)?directors?$/i.test(job) ? 0 : /writer|screenplay|story/i.test(job) ? 1 : 2);

function addCrew(list, c) {
  // A credit known only by name is the same credit as one with that name
  // and job from a source that knew an id; the first one listed stays. Two
  // different ids are two people, namesakes or not.
  const byName = (o) => (o.key.startsWith('name:') || c.key.startsWith('name:')) && fold(o.name) === fold(c.name);
  const same = (o) => (o.key === c.key || byName(o)) && o.job.toLowerCase() === c.job.toLowerCase();
  if (list.length < MAX_CREW && !list.some(same)) list.push(c);
}

// Directors first, then writers, then the rest; each group keeps its source order.
const rankCrew = (list) => list
  .map((c, i) => [c, i])
  .sort((a, b) => jobRank(a[0].job) - jobRank(b[0].job) || a[1] - b[1])
  .map(([c]) => c);

function linkNames(meta, categories) {
  return toList(meta.links)
    .filter((l) => isObject(l) && categories.includes(String(l.category).toLowerCase()))
    .map((l) => l.name);
}

const CAST_LINKS = ['actor', 'actors', 'cast'];
const DIRECTOR_LINKS = ['director', 'directors'];
const WRITER_LINKS = ['writer', 'writers'];

function crewList(meta, video) {
  const out = [];
  const sources = [
    [video.director, 'Director'], [video.writer, 'Writer'], [video.crew],
    [meta.director, 'Director'], [linkNames(meta, DIRECTOR_LINKS), 'Director'],
    [meta.writer, 'Writer'], [linkNames(meta, WRITER_LINKS), 'Writer'], [meta.credits_crew],
  ];
  for (const [src, job] of sources) {
    for (const raw of toList(src)) {
      const c = crewFrom(raw, job);
      if (c) addCrew(out, c);
    }
  }
  return rankCrew(out);
}

export function castFromMeta(meta, videoId) {
  const m = isObject(meta) ? meta : {};
  const video = toList(m.videos).find((v) => isObject(v) && typeof videoId === 'string' && v.id === videoId) ?? {};
  const own = peopleFrom(video.cast, video.credits_cast);
  // An episode's own credits stand alone: the series' regulars are not added
  // to a list that says who is in this episode.
  const people = own.length ? own : peopleFrom(m.credits_cast, m.cast, linkNames(m, CAST_LINKS));
  const label = m.type === 'series' ? (own.length ? 'Episode cast' : 'Series cast') : 'Cast';
  return { label, people, crew: crewList(m, video) };
}

// Enrichment (same shapes, possibly partial) into a base CastInfo; returns a new object.
// The base billing order stays. Extra people only fill fields of people the base already
// has, unless the base has nobody, or the extra is episode-level and the base is not (then
// the episode's own people lead and the base fills their gaps).
export function mergeCast(base, extra) {
  const b = base ?? { label: 'Cast', people: [], crew: [] };
  const x = extra ?? {};
  const xPeople = toList(x.people);
  const episodeLead = x.label === 'Episode cast' && b.label !== 'Episode cast';
  const lead = episodeLead || !b.people.length ? xPeople : b.people;
  const rest = lead === xPeople ? b.people : xPeople;
  const people = [];
  for (const p of lead) addPerson(people, p);
  // The other source fills in what it knows of the same people. Those it
  // bills beyond them follow, except after an episode's own cast (a series
  // regular is not in every episode) and except a name already listed under
  // another id: whether that is one person is not ours to guess, and listing
  // them twice would claim it is two.
  const grows = !episodeLead && b.label !== 'Episode cast';
  for (const p of rest) {
    const found = people.find((o) => sameBilling(o, p));
    if (found) fill(found, p);
    else if (grows && !people.some((o) => fold(o.name) === fold(p.name))) addPerson(people, p);
  }
  const crew = [];
  for (const c of [...toList(b.crew), ...toList(x.crew)]) addCrew(crew, c);
  return { label: lead === xPeople && xPeople.length ? x.label ?? b.label : b.label, people, crew: rankCrew(crew) };
}

// ---- options -------------------------------------------------------------

export function castOptions(settings, type) {
  const s = isObject(settings) ? settings : {};
  const typeOn = type === 'movie' ? s.castMovies : type === 'series' ? s.castSeries : false;
  if (s.castEnabled === false || typeOn === false || (type !== 'movie' && type !== 'series')) return null;
  const auto = ['both', 'start', 'pause', 'manual'].includes(s.castAuto) ? s.castAuto : 'both';
  const seconds = Number(s.castSeconds);
  return {
    onStart: auto === 'start' || auto === 'both',
    onPause: auto === 'pause' || auto === 'both',
    ms: ([3, 5, 8].includes(seconds) ? seconds : 5) * 1000,
    side: s.castSide === 'right' ? 'right' : 'left',
    tabs: ['cast', s.castTrivia !== false && 'trivia', s.castMusic !== false && 'music', s.castCrew !== false && 'crew'].filter(Boolean),
    tmdbKey: clean(s.castTmdbKey, 200) ?? '',
    proxy: castProxy(s),
  };
}

// ---- the add-on `castinfo` resource ----------------------------------------

const emptyExtras = () => ({ trivia: [], music: { timed: false, tracks: [] } });

function triviaFrom(list) {
  const out = [];
  for (const raw of toList(list)) {
    const text = isObject(raw) ? clean(raw.text, TEXT_MAX) : undefined;
    if (!text || out.length >= MAX_TRIVIA) continue;
    out.push(compact({
      key: `trivia:${out.length}`,
      title: clean(raw.title),
      text,
      source: clean(raw.source),
      sourceUrl: safeUrl(raw.sourceUrl) ?? undefined,
      spoiler: raw.spoiler === true,
    }));
  }
  return out;
}

const validCue = (start, end) =>
  Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start < end;

function tracksFrom(list, verified) {
  const out = [];
  for (const raw of toList(list)) {
    const title = isObject(raw) ? clean(raw.title) : undefined;
    if (!title || out.length >= MAX_TRACKS) continue;
    const cue = verified && validCue(raw.start, raw.end) ? { start: raw.start, end: raw.end } : {};
    out.push(compact({
      key: `music:${out.length}`,
      title,
      artist: clean(raw.artist),
      album: clean(raw.album),
      artwork: safeUrl(raw.artwork) ?? undefined,
      ...cue,
    }));
  }
  return out;
}

export function castExtras(payload, { type, id, videoId, duration } = {}) {
  const p = isObject(payload) ? payload.castinfo : undefined;
  if (!isObject(p)) return emptyExtras();
  const exact = typeof p.id === 'string' && p.id === (videoId ?? id);
  // Lists or nothing: the payload is specified, unlike what metas send.
  const list = (v) => (Array.isArray(v) ? v : []);
  const people = peopleFrom(list(p.cast));
  const crew = [];
  for (const raw of list(p.crew)) {
    const c = crewFrom(raw);
    if (c) addCrew(crew, c);
  }
  const label = type === 'series' ? (exact && p.scope === 'episode' ? 'Episode cast' : 'Series cast') : 'Cast';
  const music = isObject(p.music) ? p.music : {};
  const runtime = isObject(music.edition) ? music.edition.runtime : undefined;
  const verified = exact && typeof runtime === 'number' && typeof duration === 'number'
    && Math.abs(runtime - duration) <= EDITION_TOLERANCE;
  const tracks = tracksFrom(music.tracks, verified);
  const extras = {
    trivia: triviaFrom(p.trivia),
    music: { timed: tracks.some((t) => t.start !== undefined), tracks },
  };
  if (people.length || crew.length) extras.cast = { label, people, crew: rankCrew(crew) };
  return extras;
}

// ---- timed music ---------------------------------------------------------

export function activeCue(tracks, t) {
  return toList(tracks).find((c) => typeof c?.start === 'number' && c.start <= t && t < c.end) ?? null;
}

export function earlierCues(tracks, t) {
  return toList(tracks)
    .filter((c) => typeof c?.end === 'number' && c.end <= t)
    .sort((a, b) => b.end - a.end);
}
