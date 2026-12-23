// Skip segments from the online source picked in Settings. The only module
// of the feature that uses the network: it sends an episode's IMDb id, season
// and episode number, never a stream or add-on URL. Every failure is quiet.

import { episodeRef, segmentsFromIntroDb } from './skipsegments.js';

export const INTRODB_API = 'https://api.introdb.app';
const REQUEST_TIMEOUT = 8000;
const CACHE_SIZE = 24;

// source|videoId -> the parsed answer (checked against the duration on the way out).
const cache = new Map();

export function clearSkipCache() {
  cache.clear();
}

// IntroDB only answers its own site across origins, so the request goes
// through the shell, as subtitles do; a plain browser has only fetch.
async function defaultFetchText(url, { signal } = {}) {
  if (window.shell?.proxyFetch) {
    const res = await window.shell.proxyFetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.body;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function introDbAnswer(ref, ctx) {
  const query = new URLSearchParams({ imdb_id: ref.imdb, season: ref.season, episode: ref.episode });
  const json = JSON.parse(await ctx.fetchText(`${INTRODB_API}/segments?${query}`, { signal: ctx.signal }));
  if (!json || typeof json !== 'object') throw new Error('not an IntroDB answer');
  return (duration) => segmentsFromIntroDb(json, duration);
}

const SOURCES = { introdb: introDbAnswer };

const nothing = () => [];

// What the chosen service knows about this episode, as a function of the
// video's length: answer(duration) gives the segments that fit it, so it can
// be asked again when the length becomes known or changes. The function
// gives [] when the service knows nothing, is not asked, or cannot be
// reached. Never rejects.
export async function loadOnlineAnswer({ meta, videoId, settings, signal, fetchText = defaultFetchText }) {
  const source = settings?.skipEnabled ? SOURCES[settings.skipSource] : null;
  const ref = source ? episodeRef(meta, videoId) : null;
  if (!ref || signal?.aborted) return nothing;
  const key = `${settings.skipSource}|${videoId}`;
  try {
    let answer = cache.get(key);
    if (!answer) {
      answer = await source(ref, { signal, fetchText });
      cache.set(key, answer);
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
    }
    return signal?.aborted ? nothing : answer;
  } catch {
    return nothing;
  }
}

// The same, for one known length.
export async function loadOnlineSegments({ duration, ...request }) {
  return (await loadOnlineAnswer(request))(duration);
}
