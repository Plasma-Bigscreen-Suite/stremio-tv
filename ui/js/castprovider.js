// Cast & more: optional enrichment. The only module of the feature that uses the
// network, and only for add-ons that declare the `castinfo` resource and for TMDB when
// the user has set a key. Nothing here ever sees a stream URL. Every failure is quiet.
// With a proxy set (castproxy.js), every TMDB request and photo goes through it; a proxy
// that is picked but incomplete means TMDB is not asked at all, never asked directly.

import { addonsFor, getJSON, getResource } from './addons.js';
import { imdbId } from './art.js';
import { castExtras, clean, compact, fold, mergeCast, posInt, safeUrl } from './castinfo.js';
import { proxyTag, throughProxy } from './castproxy.js';

export const TMDB_ATTRIBUTION = 'This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.';

const TMDB_API = 'https://api.themoviedb.org/3';
const TMDB_IMAGES = 'https://image.tmdb.org/t/p/';
const REQUEST_TIMEOUT = 8000;
const CACHE_SIZE = 24;
const MAX_CREDITS = 12;
const MAX_TMDB_PEOPLE = 40;
const MAX_TMDB_CREW = 20;
const CREW_JOBS = /^(Director|Writer|Screenplay|Story|Novel|Original Music Composer|Director of Photography)$/;
const NOISE_GENRES = [10763, 10767]; // news and talk shows: appearances as oneself

const cache = new Map();

function remember(key, value) {
  cache.set(key, value);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
  return value;
}

const emptyExtras = () => ({ trivia: [], music: { timed: false, tracks: [] } });

// Plain fetch on purpose: add-ons and TMDB both answer CORS requests, and the shell's
// proxyFetch (used for subtitles) is text-only GET without headers, so it could not carry
// a bearer token.
const defaultFetchJson = (url, { signal, headers } = {}) => getJSON(url, { signal, headers, timeout: REQUEST_TIMEOUT });

// ---- TMDB ------------------------------------------------------------------

// A v3 key is 32 hex characters and goes in the query; anything else is treated as a
// v4 read access token and sent as a bearer token.
function tmdbRequest(path, key, params = {}) {
  const query = new URLSearchParams(params);
  const v3 = /^[0-9a-f]{32}$/i.test(key);
  if (v3) query.set('api_key', key);
  const qs = query.toString();
  return {
    url: `${TMDB_API}${path}${qs ? `?${qs}` : ''}`,
    headers: v3 ? undefined : { Authorization: `Bearer ${key}` },
  };
}

const tmdbGet = (path, ctx, params) => {
  const { url, headers } = throughProxy(ctx.proxy, tmdbRequest(path, ctx.tmdbKey, params));
  return ctx.fetchJson(url, { signal: ctx.signal, headers });
};

const usable = (proxy) => !proxy || proxy.ready === true;
const viaProxy = (url, proxy) => (url && proxy ? throughProxy(proxy, { url }).url : url);
const withPhoto = (proxy) => (p) => (p.photo ? { ...p, photo: viaProxy(p.photo, proxy) } : p);
const proxiedCast = (cast, proxy) => (cast && proxy ? { ...cast, people: cast.people.map(withPhoto(proxy)), crew: cast.crew.map(withPhoto(proxy)) } : cast);

const tmdbImage = (path, size) => (typeof path === 'string' && /^\/[\w.-]+$/.test(path) ? `${TMDB_IMAGES}${size}${path}` : undefined);

function tmdbPerson(raw, character) {
  const id = posInt(raw?.id);
  const name = clean(raw?.name);
  if (!id || !name) return null;
  return compact({ key: `tmdb:${id}`, tmdbId: id, name, character: clean(character), photo: tmdbImage(raw.profile_path, 'w185') });
}

function tmdbCastList(list, characterOf) {
  const out = [];
  const sorted = (Array.isArray(list) ? list : []).filter((p) => p && typeof p === 'object')
    .sort((a, b) => (a.order ?? 1e6) - (b.order ?? 1e6));
  for (const raw of sorted) {
    const p = tmdbPerson(raw, characterOf(raw));
    if (p && !out.some((o) => o.key === p.key) && out.length < MAX_TMDB_PEOPLE) out.push(p);
  }
  return out;
}

function tmdbCrewList(list, jobsOf) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    for (const job of jobsOf(raw)) {
      const p = tmdbPerson(raw);
      if (p && typeof job === 'string' && CREW_JOBS.test(job) && out.length < MAX_TMDB_CREW) {
        out.push({ key: p.key, name: p.name, job, ...(p.photo ? { photo: p.photo } : {}) });
      }
    }
  }
  return out;
}

const characterOf = (p) => p.character;
const rolesCharacter = (p) => p.roles?.[0]?.character;
const jobOf = (p) => [p.job];
const jobsOf = (p) => (Array.isArray(p.jobs) ? p.jobs.map((j) => j?.job) : []);

function seasonEpisode(meta, videoId) {
  const video = (Array.isArray(meta.videos) ? meta.videos : []).find((v) => v && v.id === videoId);
  const season = posInt(video?.season) ?? posInt(/^tt\d+:(\d+):\d+$/.exec(videoId ?? '')?.[1]);
  const episode = posInt(video?.episode ?? video?.number) ?? posInt(/^tt\d+:\d+:(\d+)$/.exec(videoId ?? '')?.[1]);
  return season && episode ? { season, episode } : null;
}

async function findTmdbId(meta, ctx, resultsKey) {
  const imdb = imdbId(meta);
  const found = await tmdbGet(`/find/${encodeURIComponent(imdb)}`, ctx, { external_source: 'imdb_id' });
  return posInt(found?.[resultsKey]?.[0]?.id);
}

async function tmdbMovie(meta, ctx) {
  const id = posInt(meta.moviedb_id) ?? await findTmdbId(meta, ctx, 'movie_results');
  if (!id) return null;
  const credits = await tmdbGet(`/movie/${id}/credits`, ctx);
  return proxiedCast({ label: 'Cast', people: tmdbCastList(credits?.cast, characterOf), crew: tmdbCrewList(credits?.crew, jobOf) }, ctx.proxy);
}

async function tmdbSeries(meta, ctx) {
  const id = await findTmdbId(meta, ctx, 'tv_results');
  if (!id) return null;
  const ep = seasonEpisode(meta, ctx.videoId);
  if (ep) {
    const credits = await tmdbGet(`/tv/${id}/season/${ep.season}/episode/${ep.episode}/credits`, ctx);
    const people = tmdbCastList([...(credits?.cast ?? []), ...(credits?.guest_stars ?? [])].filter(Boolean), characterOf);
    if (people.length) return proxiedCast({ label: 'Episode cast', people, crew: tmdbCrewList(credits.crew, jobOf) }, ctx.proxy);
  }
  const credits = await tmdbGet(`/tv/${id}/aggregate_credits`, ctx);
  return proxiedCast({ label: 'Series cast', people: tmdbCastList(credits?.cast, rolesCharacter), crew: tmdbCrewList(credits?.crew, jobsOf) }, ctx.proxy);
}

// ---- add-ons ---------------------------------------------------------------

async function addonExtras(addon, ctx) {
  const payload = await getResource(addon, 'castinfo', ctx.type, ctx.id, { signal: ctx.signal, timeout: REQUEST_TIMEOUT });
  return castExtras(payload, ctx);
}

// First add-on that has a list wins; a verified timed list beats an untimed one.
function mergeExtras(list) {
  const out = emptyExtras();
  for (const x of list) {
    if (x.cast) out.cast = mergeCast(out.cast, x.cast);
    for (const t of x.trivia) {
      if (out.trivia.length < 40 && !out.trivia.some((o) => fold(o.text) === fold(t.text))) out.trivia.push(t);
    }
    if (x.music.tracks.length && (!out.music.tracks.length || (x.music.timed && !out.music.timed))) out.music = x.music;
  }
  return out;
}

const quiet = (what) => (e) => {
  // Only the host of any address: the rest can carry the user's API key or a proxy password.
  console.debug(`cast: ${what} failed`, String(e?.message ?? e).replace(/(https?:\/\/[^/\s?#]+)\S*/g, '$1').replace(/\?\S*/g, ''));
  return null;
};

export async function loadCastExtras({ meta, videoId, duration, tmdbKey, proxy, tabs, signal, fetchJson } = {}) {
  const type = meta?.type;
  if (type !== 'movie' && type !== 'series') return emptyExtras();
  const id = type === 'series' && videoId ? videoId : meta.id;
  const key = clean(tmdbKey, 200);
  const wanted = Array.isArray(tabs) ? tabs : ['cast', 'trivia', 'music', 'crew'];
  const addons = addonsFor('castinfo', type, id);
  const useTmdb = !!key && !!imdbId(meta) && usable(proxy);
  if (!addons.length && !useTmdb) return emptyExtras();

  const cacheKey = [type, id, Math.round(duration || 0), key ?? '', proxyTag(proxy), wanted.join(), addons.map((a) => a.transportUrl).join()].join('|');
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  const ctx = { type, id, videoId: videoId ?? id, duration, tmdbKey: key, proxy, signal, fetchJson: fetchJson ?? defaultFetchJson };
  // A provider that failed is asked again next time; only whole answers are kept.
  let failed = false;
  const miss = (what) => (e) => { failed = true; return quiet(what)(e); };
  const [fromAddons, fromTmdb] = await Promise.all([
    Promise.all(addons.map((a) => addonExtras(a, ctx).catch(miss('add-on')))),
    useTmdb ? (type === 'movie' ? tmdbMovie(meta, ctx) : tmdbSeries(meta, ctx)).catch(miss('TMDB')) : null,
  ]);
  if (signal?.aborted) return emptyExtras();

  const out = mergeExtras(fromAddons.filter(Boolean));
  if (fromTmdb) out.cast = out.cast ? mergeCast(out.cast, fromTmdb) : fromTmdb;
  if (out.cast && !wanted.includes('crew')) out.cast.crew = [];
  if (!wanted.includes('trivia')) out.trivia = [];
  if (!wanted.includes('music')) out.music = { timed: false, tracks: [] };
  return failed ? out : remember(cacheKey, out);
}

// ---- profiles --------------------------------------------------------------

const yearOf = (raw) => /^\d{4}/.exec(String(raw ?? ''))?.[0];

function tmdbCredit(raw) {
  const type = raw?.media_type === 'movie' ? 'movie' : raw?.media_type === 'tv' ? 'series' : null;
  const id = posInt(raw?.id);
  const title = clean(raw?.title ?? raw?.name);
  const noise = (raw?.genre_ids ?? []).some((g) => NOISE_GENRES.includes(g)) || /^self\b/i.test(raw?.character ?? '');
  if (!type || !id || !title || noise) return null;
  return compact({
    key: `tmdb:${type}:${id}`,
    title,
    year: yearOf(raw.release_date ?? raw.first_air_date),
    kind: type === 'movie' ? 'Film' : 'Series',
    poster: tmdbImage(raw.poster_path, 'w185'),
    type,
    popularity: typeof raw.popularity === 'number' ? raw.popularity : 0,
  });
}

function isCurrent(c, meta) {
  const sameTitle = fold(c.title) === fold(meta?.name ?? '') && (!yearOf(meta?.year ?? meta?.releaseInfo) || yearOf(meta?.year ?? meta?.releaseInfo) === c.year);
  return c.key === `tmdb:${c.type}:${posInt(meta?.moviedb_id)}` || c.id === meta?.id || sameTitle;
}

function profileCredits(list, meta) {
  const seen = new Set();
  return (Array.isArray(list) ? list : [])
    .map(tmdbCredit)
    .filter((c) => c && !isCurrent(c, meta) && !seen.has(c.key) && seen.add(c.key))
    .sort((a, b) => b.popularity - a.popularity)
    .slice(0, MAX_CREDITS)
    .map((c) => { delete c.popularity; return c; });
}

export const hasProfile = (person, { tmdbKey, proxy } = {}) =>
  !!(person && (person.bio || person.credits?.length || (clean(tmdbKey, 200) && posInt(person.tmdbId) && usable(proxy))));

export async function loadProfile(person, { meta, tmdbKey, proxy, signal, fetchJson } = {}) {
  if (person?.bio || person?.credits?.length) {
    const credits = (person.credits ?? []).filter((c) => !isCurrent(c, meta)).slice(0, MAX_CREDITS);
    return compact({ bio: person.bio, credits, photo: safeUrl(person.photo) ?? undefined });
  }
  const key = clean(tmdbKey, 200);
  if (!hasProfile(person, { tmdbKey: key, proxy })) return null;
  const cacheKey = `person|${person.tmdbId}|${meta?.id ?? ''}|${key}|${proxyTag(proxy)}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const ctx = { tmdbKey: key, proxy, signal, fetchJson: fetchJson ?? defaultFetchJson };
  const data = await tmdbGet(`/person/${person.tmdbId}`, ctx, { append_to_response: 'combined_credits' }).catch(quiet('profile'));
  if (!data || signal?.aborted) return null;
  return remember(cacheKey, compact({
    bio: clean(data.biography, 2000),
    credits: profileCredits(data.combined_credits?.cast, meta).map((c) => (c.poster ? { ...c, poster: viaProxy(c.poster, proxy) } : c)),
    photo: viaProxy(tmdbImage(data.profile_path, 'w342'), proxy),
  }));
}
