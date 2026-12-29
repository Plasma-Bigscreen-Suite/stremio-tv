// Cast & more: an optional proxy for the requests the app makes to TMDB, so that TMDB
// sees the proxy's address and not the viewer's. Pure: settings in, addresses out.
// Two kinds are known: a MediaFlow proxy (its /proxy/stream route) and the proxy
// built into AIOStreams (its /api/v1/proxy route, with a plain sign-in token).

const KINDS = ['mediaflow', 'aiostreams'];
const text = (v) => (typeof v === 'string' ? v.trim() : '');

function baseOf(raw) {
  let s = text(raw);
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return '';
    return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch {
    return '';
  }
}

// null when no proxy is picked. A picked proxy that is missing a part is returned
// with `ready: false`: the caller must then ask TMDB nothing, never ask it directly.
export function castProxy(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  if (!KINDS.includes(s.castProxy)) return null;
  const kind = s.castProxy;
  const base = baseOf(s.castProxyUrl);
  const user = kind === 'aiostreams' ? text(s.castProxyUser) : '';
  const password = text(s.castProxyPassword);
  return { kind, ready: !!(base && password && (kind !== 'aiostreams' || user)), base, user, password };
}

// Tells one proxy from another (for cache keys) without holding the password.
export const proxyTag = (proxy) => (proxy ? `${proxy.kind}@${proxy.base}` : '');

function base64Url(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// The request as it goes to the proxy. Headers move into the address: the proxy adds
// them on its side, and the browser's request stays a simple one.
export function throughProxy(proxy, { url, headers } = {}) {
  if (!proxy) return { url, headers };
  if (!proxy.ready) throw new Error('the proxy is not set up');
  const pairs = Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]);
  if (proxy.kind === 'mediaflow') {
    const q = new URLSearchParams({ d: url, api_password: proxy.password });
    for (const [k, v] of pairs) q.set(`h_${k}`, v);
    return { url: `${proxy.base}/proxy/stream?${q}`, headers: undefined };
  }
  const auth = base64Url({ username: proxy.user, password: proxy.password });
  const data = base64Url(pairs.length ? { url, requestHeaders: Object.fromEntries(pairs) } : { url });
  return { url: `${proxy.base}/api/v1/proxy/u.${auth}.${data}`, headers: undefined };
}
