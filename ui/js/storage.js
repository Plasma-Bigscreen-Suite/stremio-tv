// Persistence via localStorage: installed addons, settings, and per profile
// watch progress (per title and per episode), ratings and search history.
//
// Profiles: add-ons and settings are shared; what was watched, rated and
// searched belongs to the active profile. The first profile ("main") keeps
// the keys the app has always used, so existing data is simply its data;
// other profiles live under stv.p.<id>.*. The guest profile keeps nothing:
// its writes are dropped.

const KEYS = {
  addons: 'stv.addons',
  settings: 'stv.settings',
  library: 'stv.library',
  auth: 'stv.auth',
  searchHistory: 'stv.searchHistory',
  profiles: 'stv.profiles',
  activeProfile: 'stv.activeProfile',
  connection: 'stv.connection',
};
const MAIN_PROFILE = 'main';
const GUEST_PROFILE = 'guest';
const PROFILE_DATA = ['library', 'ratings', 'searchHistory', 'watched'];
const WATCHED_MAX_TITLES = 500;
const WATCHED_MIN_SECONDS = 10; // the same floor Continue Watching uses
export const WATCHED_FRACTION = 0.9; // this far in, an episode counts as watched
export const MIN_BAR = 0.04;         // a bar that was earned stays visible
const SEARCH_HISTORY_MAX = 20;
const CONNECTION_MAX_AGE_MS = 30 * 86400000; // connections change; forget after a month

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

// ---- profiles ----
// [{ id, name, pin }] — pin is a salted hash of the arrow-key PIN, or absent.
let activeProfile = null; // id; the guest profile is never stored as active

function profileList() {
  const list = read(KEYS.profiles, null);
  return Array.isArray(list) && list.length ? list : [{ id: MAIN_PROFILE, name: 'Main' }];
}

function activeProfileId() {
  if (activeProfile === null) {
    const stored = localStorage.getItem(KEYS.activeProfile);
    activeProfile = profileList().some((p) => p.id === stored) ? stored : profileList()[0].id;
  }
  return activeProfile;
}

function profileKey(base, id = activeProfileId()) {
  return id === MAIN_PROFILE ? `stv.${base}` : `stv.p.${id}.${base}`;
}

// Read/write a value that belongs to the active profile.
function pread(base, fallback) {
  return activeProfileId() === GUEST_PROFILE ? fallback : read(profileKey(base), fallback);
}
function pwrite(base, value) {
  if (activeProfileId() !== GUEST_PROFILE) write(profileKey(base), value);
}

export const Profiles = {
  GUEST: GUEST_PROFILE,
  list: profileList,
  active() {
    const id = activeProfileId();
    return id === GUEST_PROFILE ? { id, name: 'Guest', guest: true } : profileList().find((p) => p.id === id);
  },
  isGuest: () => activeProfileId() === GUEST_PROFILE,
  // The profile the app starts in, or null when someone has to choose (more
  // than one profile, or a locked one).
  startup() {
    const list = profileList();
    return list.length === 1 && !list[0].pin ? list[0] : null;
  },
  setActive(id) {
    if (id !== GUEST_PROFILE && !profileList().some((p) => p.id === id)) return;
    activeProfile = id;
    if (id !== GUEST_PROFILE) localStorage.setItem(KEYS.activeProfile, id);
  },
  add(name) {
    const profile = { id: 'p' + Date.now().toString(36), name: name.trim().slice(0, 24) };
    write(KEYS.profiles, [...profileList(), profile]);
    return profile;
  },
  update(id, patch) {
    write(KEYS.profiles, profileList().map((p) => {
      if (p.id !== id) return p;
      const next = { ...p, ...patch };
      if (!next.pin) delete next.pin;
      return next;
    }));
  },
  // Removes the profile and everything it watched, rated and searched. The
  // main profile holds the original data and stays.
  remove(id) {
    if (id === MAIN_PROFILE) return false;
    write(KEYS.profiles, profileList().filter((p) => p.id !== id));
    PROFILE_DATA.forEach((base) => localStorage.removeItem(profileKey(base, id)));
    if (activeProfile === id) { activeProfile = null; localStorage.removeItem(KEYS.activeProfile); }
    return true;
  },
};

export const DEFAULT_SETTINGS = {
  streamingServer: '',     // e.g. http://127.0.0.1:11470 — enables torrent (infoHash) streams
  subtitleSize: 100,       // percent
  subtitleLang: 'eng',
  trailerPreviews: 'sound', // resting on a title plays its trailer: sound | muted | off
  // Rows on Home, in order: built-in rows and addon catalogs (see home-rows.js).
  // Empty means nobody has chosen yet, so Home keeps its default order.
  homeRows: [],
  // Native (libmpv) shell only:
  audioDevice: 'auto',     // mpv audio-device, e.g. alsa/hdmi:CARD=PCH,DEV=0
  audioPassthrough: '',    // mpv audio-spdif codec list; '' = decode to PCM
  passthroughPause: 'close', // while paused: close the output | 'bursts' (Dolby/DTS pause signal, patched mpv)
  dolbyVision: 'auto',     // Dolby Vision titles: auto (through the box's external player, where it has one) | off (as HDR)
  dolbyVisionDelay: 0,     // ms the sound waits for the picture in that player, 0 to 300
  hdrMode: 'auto',         // HDR titles: auto (as HDR where TV and desktop can) | off (converted to SDR)
  // Home Assistant over MQTT (native shell only); off until turned on.
  haEnabled: false,
  haHost: '',              // broker address, e.g. 192.168.1.10
  haPort: 1883,
  haUsername: '',
  haPassword: '',
  haBox: 'living_room',    // topic name: stremio_tv/<box>/...
  // Cast & more in the player.
  castEnabled: true,
  castAuto: 'both',        // when the preview shows by itself: both | start | pause | manual
  castSeconds: 5,          // how long the preview stays: 3 | 5 | 8
  castSide: 'left',        // preview side: left | right (the expanded panel is always left)
  castMovies: true,
  castSeries: true,
  castTrivia: true,
  castMusic: true,
  castCrew: true,
  castTmdbKey: '',         // optional TMDB API key; '' = add-on data only
  castProxy: 'off',        // TMDB requests go: off (directly) | mediaflow | aiostreams
  castProxyUrl: '',        // the proxy's address
  castProxyUser: '',       // AIOStreams proxy only
  castProxyPassword: '',
  // Skip button for intros, recaps and end credits.
  skipEnabled: true,
  skipSource: 'introdb',   // beyond the file's own chapters: introdb | chapters (nothing online)
};

const usableDuration = (d) => typeof d === 'number' && Number.isFinite(d) && d > 0;
const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// How full an episode's bar is: null (no bar), or MIN_BAR..1. `rec` is one
// record of the watched store; anything else counts as never played.
export function watchedBar(rec) {
  if (!isRecord(rec) || !usableDuration(rec.duration)) return null;
  if (typeof rec.time !== 'number' || rec.time < WATCHED_MIN_SECONDS) return null;
  if (rec.done || rec.time >= rec.duration * WATCHED_FRACTION) return 1;
  return Math.max(MIN_BAR, rec.time / rec.duration);
}

function readWatched() {
  const all = pread('watched', {});
  return isRecord(all) ? all : {};
}

export const Storage = {
  // ---- addons: [{ transportUrl, manifest }] ----
  getAddons: () => read(KEYS.addons, []),
  setAddons: (addons) => write(KEYS.addons, addons),

  // ---- settings ----
  getSettings: () => ({ ...DEFAULT_SETTINGS, ...read(KEYS.settings, {}) }),
  setSettings(patch) {
    write(KEYS.settings, { ...this.getSettings(), ...patch });
  },

  // ---- stremio account session saved by 0.6.1 and earlier: { authKey,
  // email }. Read once to end it, then removed; never written any more. ----
  takeLegacyAuth() {
    const auth = read(KEYS.auth, null);
    localStorage.removeItem(KEYS.auth);
    return auth;
  },

  // ---- search history: newest first, no duplicates (case-insensitive) ----
  getSearchHistory: () => pread('searchHistory', []),
  addSearchHistory(query) {
    const q = (query || '').trim();
    if (q.length < 2) return;
    const rest = this.getSearchHistory().filter((h) => h.toLowerCase() !== q.toLowerCase());
    pwrite('searchHistory', [q, ...rest].slice(0, SEARCH_HISTORY_MAX));
  },
  clearSearchHistory: () => pwrite('searchHistory', []),

  // ---- connection: the fastest download seen on this box, { bps, at } ----
  // What the connection can do, as far as playback has shown: a stream that
  // arrives much slower than this is slow at its source.
  connectionRate() {
    const c = read(KEYS.connection, null);
    return c && c.bps > 0 && Date.now() - c.at < CONNECTION_MAX_AGE_MS ? c.bps : 0;
  },
  noteConnectionRate(bps) {
    if (bps > this.connectionRate()) write(KEYS.connection, { bps, at: Date.now() });
  },

  // ---- library / watch progress ----
  // entries keyed `${type}:${id}`:
  // { type, id, name, poster, videoId, videoLabel, time, duration, updatedAt,
  //   genres, source: { url, title, bingeGroup } — the stream it was played from }
  getLibrary: () => pread('library', {}),
  getLibraryEntry(type, id) {
    return this.getLibrary()[`${type}:${id}`] || null;
  },
  saveProgress(entry) {
    const lib = this.getLibrary();
    lib[`${entry.type}:${entry.id}`] = { ...entry, updatedAt: Date.now() };
    pwrite('library', lib);
  },
  removeLibraryEntry(type, id) {
    const lib = this.getLibrary();
    delete lib[`${type}:${id}`];
    pwrite('library', lib);
    this.removeWatched(type, id);
  },

  // ---- watched: how far each episode was played ----
  // keyed `${type}:${id}`, then by video id: { time, duration, at, done }.
  // The library entry above only knows the episode played last; this keeps
  // them all, for the bars in a season list. `done` is set once an episode
  // was watched to the end (or into its credits) and stays set.
  getWatched(type, id) {
    const title = readWatched()[`${type}:${id}`];
    return isRecord(title) ? title : {};
  },
  saveWatched({ type, id, videoId, time, duration, creditsStart }) {
    if (!videoId || !usableDuration(duration) || !(time >= WATCHED_MIN_SECONDS)) return;
    const all = readWatched();
    const key = `${type}:${id}`;
    const title = isRecord(all[key]) ? all[key] : {};
    const done = !!title[videoId]?.done || time >= duration * WATCHED_FRACTION
      || (typeof creditsStart === 'number' && time >= creditsStart);
    title[videoId] = { time, duration, at: Date.now(), ...(done ? { done: true } : {}) };
    all[key] = title;
    const keys = Object.keys(all);
    if (keys.length > WATCHED_MAX_TITLES) {
      // Drop the title that was watched longest ago (the first stored, on a tie).
      const newest = (k) => Math.max(0, ...Object.values(isRecord(all[k]) ? all[k] : {}).map((r) => r?.at || 0));
      let oldest = keys[0];
      for (const k of keys) if (k !== key && (oldest === key || newest(k) < newest(oldest))) oldest = k;
      delete all[oldest];
    }
    pwrite('watched', all);
  },
  removeWatched(type, id) {
    const all = readWatched();
    if (!(`${type}:${id}` in all)) return;
    delete all[`${type}:${id}`];
    pwrite('watched', all);
  },

  // ---- ratings: keyed `${type}:${id}` ----
  // { type, id, name, poster, genres, value: 1 (liked) | -1 (disliked), ratedAt }
  getRatings: () => pread('ratings', {}),
  getRating(type, id) {
    return this.getRatings()[`${type}:${id}`]?.value || 0;
  },
  // value 0 clears the rating.
  setRating(meta, value) {
    const ratings = this.getRatings();
    const key = `${meta.type}:${meta.id}`;
    if (!value) delete ratings[key];
    else {
      ratings[key] = {
        type: meta.type, id: meta.id, name: meta.name, poster: meta.poster,
        genres: Array.isArray(meta.genres) ? meta.genres : [], value, ratedAt: Date.now(),
      };
    }
    pwrite('ratings', ratings);
  },
  continueWatching() {
    return Object.values(this.getLibrary())
      .filter((e) => e.time > 10 && (!e.duration || e.time < e.duration * 0.95 || e.nextVideoId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  },
};
