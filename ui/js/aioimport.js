// Cast & more: fill in the TMDB key and the proxy from the viewer's AIOStreams account.
// An AIOStreams add-on address names the account; the account's settings (read with its
// password, asked for once and not kept) hold the TMDB key and the proxy AIOStreams uses.
// The account API does not answer cross-origin requests, so in the app the request goes
// through the shell.

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ADDON_URL = new RegExp(`^(https?://[^/?#]+(?:/[^?#]*?)?)/stremio/(${UUID})/[^/?#]+/manifest\\.json$`, 'i');
const text = (v) => (typeof v === 'string' ? v.trim() : '');

// The first installed add-on that is an AIOStreams configuration: where it lives and
// whose it is. null when there is none.
export function aioAccount(addons) {
  for (const a of Array.isArray(addons) ? addons : []) {
    const m = ADDON_URL.exec(text(a?.transportUrl));
    if (m) return { base: m[1], uuid: m[2], name: text(a.manifest?.name) || 'AIOStreams' };
  }
  return null;
}

// What an account's settings offer Cast & more: a patch for the app's settings, and
// what it holds. Anything missing or unusable is left out, so it is left as it was.
export function castSettingsFrom(userData, base) {
  const d = userData && typeof userData === 'object' ? userData : {};
  const patch = {};
  const tmdb = text(d.tmdbApiKey) || text(d.tmdbAccessToken);
  if (tmdb) patch.castTmdbKey = tmdb;

  let proxy = null;
  const p = d.proxy && typeof d.proxy === 'object' && d.proxy.enabled === true ? d.proxy : null;
  const credentials = text(p?.credentials);
  if (p?.id === 'builtin') {
    const at = credentials.indexOf(':');
    if (at > 0 && at < credentials.length - 1) {
      proxy = 'aiostreams';
      Object.assign(patch, { castProxy: proxy, castProxyUrl: base, castProxyUser: credentials.slice(0, at), castProxyPassword: credentials.slice(at + 1) });
    }
  } else if (p?.id === 'mediaflow') {
    const url = text(p.publicUrl) || text(p.url);
    if (url && credentials) {
      proxy = 'mediaflow';
      Object.assign(patch, { castProxy: proxy, castProxyUrl: url, castProxyPassword: credentials });
    }
  }
  return { patch, key: !!tmdb, proxy };
}

function failure(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function basicAuth(user, password) {
  let bin = '';
  for (const b of new TextEncoder().encode(`${user}:${password}`)) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

// The shell's fetch is not bound by CORS; a plain fetch stands in outside the app.
async function defaultFetchText(url, { headers }) {
  if (typeof window !== 'undefined' && window.shell?.proxyFetch) return window.shell.proxyFetch(url, { headers });
  const res = await fetch(url, { headers });
  return { ok: res.ok, status: res.status, body: await res.text() };
}

// Asks the account for its settings. Rejects with `code`: 'password' (not accepted),
// 'unreachable' (no answer) or 'answer' (not what an AIOStreams account sends).
export async function importCastSettings({ base, uuid, password, fetchText = defaultFetchText, timeoutMs = 15000 } = {}) {
  if (!text(base) || !text(uuid)) throw failure('answer', 'no AIOStreams account');
  if (!password) throw failure('password', 'no password');
  let res;
  let timer;
  try {
    // The shell's fetch has no time limit of its own.
    res = await Promise.race([
      fetchText(`${base}/api/v1/user`, { headers: { Authorization: basicAuth(uuid, password) } }),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, null); }),
    ]);
  } catch {
    clearTimeout(timer);
    throw failure('unreachable', 'AIOStreams did not answer');
  }
  clearTimeout(timer);
  if (!res || !res.status) throw failure('unreachable', 'AIOStreams did not answer');
  if (res.status === 400 || res.status === 401 || res.status === 403) throw failure('password', 'AIOStreams did not accept the password');
  let userData = null;
  try {
    userData = res.ok ? JSON.parse(res.body)?.data?.userData : null;
  } catch { /* not JSON: reported below */ }
  if (!userData || typeof userData !== 'object') throw failure('answer', `unexpected answer from AIOStreams (HTTP ${res.status})`);
  return castSettingsFrom(userData, base);
}
