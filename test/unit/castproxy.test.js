// The optional proxy for TMDB requests (ui/js/castproxy.js): which proxy the settings
// name, whether it is complete, and the address a request becomes. Pure; offline.
const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../../ui/js/castproxy.js');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

test('no proxy unless one is picked', async () => {
  const { castProxy } = await load();
  for (const s of [undefined, null, {}, { castProxy: 'off' }, { castProxy: 'weird', castProxyUrl: 'https://p.example', castProxyPassword: 'x' }]) {
    assert.equal(castProxy(s), null);
  }
});

test('MediaFlow needs an address and a password', async () => {
  const { castProxy } = await load();
  const full = castProxy({ castProxy: 'mediaflow', castProxyUrl: ' mf.example/ ', castProxyPassword: ' pw ' });
  assert.deepEqual(full, { kind: 'mediaflow', ready: true, base: 'https://mf.example', user: '', password: 'pw' });
  assert.equal(castProxy({ castProxy: 'mediaflow', castProxyUrl: 'http://10.0.0.2:8888/mf//', castProxyPassword: 'p' }).base, 'http://10.0.0.2:8888/mf');
  for (const s of [
    { castProxy: 'mediaflow', castProxyUrl: '', castProxyPassword: 'p' },
    { castProxy: 'mediaflow', castProxyUrl: 'https://mf.example', castProxyPassword: '' },
    { castProxy: 'mediaflow', castProxyUrl: 'ftp://mf.example', castProxyPassword: 'p' },
    { castProxy: 'mediaflow', castProxyUrl: 'https://', castProxyPassword: 'p' },
    { castProxy: 'mediaflow', castProxyUrl: 7, castProxyPassword: 'p' },
  ]) {
    const p = castProxy(s);
    assert.equal(p.kind, 'mediaflow');
    assert.equal(p.ready, false, JSON.stringify(s));
  }
});

test('AIOStreams needs a user as well', async () => {
  const { castProxy } = await load();
  const s = { castProxy: 'aiostreams', castProxyUrl: 'https://aio.example', castProxyPassword: 'pw' };
  assert.equal(castProxy(s).ready, false);
  assert.deepEqual(castProxy({ ...s, castProxyUser: ' admin ' }), { kind: 'aiostreams', ready: true, base: 'https://aio.example', user: 'admin', password: 'pw' });
});

test('a MediaFlow address carries the target, the password and any header', async () => {
  const { castProxy, throughProxy } = await load();
  const proxy = castProxy({ castProxy: 'mediaflow', castProxyUrl: 'https://mf.example', castProxyPassword: 'p&w=1' });
  const plain = throughProxy(proxy, { url: 'https://api.themoviedb.org/3/movie/1/credits?api_key=k&x=a b' });
  assert.equal(plain.headers, undefined);
  const u = new URL(plain.url);
  assert.equal(u.origin + u.pathname, 'https://mf.example/proxy/stream');
  assert.deepEqual(Object.fromEntries(u.searchParams), { d: 'https://api.themoviedb.org/3/movie/1/credits?api_key=k&x=a b', api_password: 'p&w=1' });
  const withHeader = throughProxy(proxy, { url: 'https://api.themoviedb.org/3/x', headers: { Authorization: 'Bearer t.o-k' } });
  assert.equal(withHeader.headers, undefined, 'the header travels in the address, so the browser sends a simple request');
  assert.equal(new URL(withHeader.url).searchParams.get('h_authorization'), 'Bearer t.o-k');
});

test('an AIOStreams address carries the sign-in and the request, unpadded base64url', async () => {
  const { castProxy, throughProxy } = await load();
  const proxy = castProxy({ castProxy: 'aiostreams', castProxyUrl: 'https://aio.example/', castProxyUser: 'ädmin', castProxyPassword: 'pä?/+' });
  const out = throughProxy(proxy, { url: 'https://image.tmdb.org/t/p/w185/a.jpg' });
  const m = /^https:\/\/aio\.example\/api\/v1\/proxy\/u\.([\w-]+)\.([\w-]+)$/.exec(out.url);
  assert.ok(m, out.url);
  assert.deepEqual(unb64(m[1]), { username: 'ädmin', password: 'pä?/+' });
  assert.deepEqual(unb64(m[2]), { url: 'https://image.tmdb.org/t/p/w185/a.jpg' });
  const withHeader = throughProxy(proxy, { url: 'https://api.themoviedb.org/3/x', headers: { Authorization: 'Bearer t' } });
  assert.equal(withHeader.headers, undefined);
  assert.deepEqual(unb64(withHeader.url.split('.').pop()), { url: 'https://api.themoviedb.org/3/x', requestHeaders: { authorization: 'Bearer t' } });
});

test('no proxy leaves the request alone; an incomplete one refuses it', async () => {
  const { castProxy, throughProxy } = await load();
  const req = { url: 'https://api.themoviedb.org/3/x', headers: { Authorization: 'Bearer t' } };
  assert.deepEqual(throughProxy(null, req), req);
  const half = castProxy({ castProxy: 'mediaflow', castProxyUrl: 'https://mf.example' });
  assert.throws(() => throughProxy(half, req), /proxy is not set up/);
});

test('a tag tells one proxy from another without holding the password', async () => {
  const { castProxy, proxyTag } = await load();
  assert.equal(proxyTag(null), '');
  const a = castProxy({ castProxy: 'mediaflow', castProxyUrl: 'https://mf.example', castProxyPassword: 'secret-pw' });
  assert.equal(proxyTag(a), 'mediaflow@https://mf.example');
  assert.ok(!proxyTag(a).includes('secret-pw'));
});
