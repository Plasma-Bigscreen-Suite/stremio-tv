// Filling in Cast & more from an AIOStreams account (ui/js/aioimport.js): finding the
// account in the installed add-ons, asking for its settings, and what is taken from
// them. Offline, against fake answers.
const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../../ui/js/aioimport.js');
const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const addon = (transportUrl, name = 'AIOStreams') => ({ transportUrl, manifest: { id: 'x', name } });
const KEY = '0123456789abcdef0123456789abcdef';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiJ4In0.sig';

test('the account is read from the installed add-on address', async () => {
  const { aioAccount } = await load();
  assert.deepEqual(aioAccount([addon('https://cine.example/manifest.json', 'Cinemeta'), addon(`https://aio.example/stremio/${UUID}/eyJpdiI6IngifQ/manifest.json`, 'My AIO')]),
    { base: 'https://aio.example', uuid: UUID, name: 'My AIO' });
  assert.equal(aioAccount([addon(`http://10.0.0.5:3000/aio/stremio/${UUID.toUpperCase()}/abc/manifest.json`)]).base, 'http://10.0.0.5:3000/aio');
  for (const list of [undefined, null, [], [null, {}, addon('not a url'), addon('https://aio.example/stremio/not-a-uuid/x/manifest.json'), addon(`https://aio.example/${UUID}/manifest.json`)]]) {
    assert.equal(aioAccount(list), null);
  }
});

const builtin = { enabled: true, id: 'builtin', url: 'https://aio.example', publicUrl: 'https://elsewhere.example', credentials: 'admin:pa:ss' };

test('the key and the built-in proxy are taken from the settings', async () => {
  const { castSettingsFrom } = await load();
  assert.deepEqual(castSettingsFrom({ tmdbApiKey: ` ${KEY} `, tmdbAccessToken: TOKEN, proxy: builtin }, 'https://aio.example'), {
    patch: { castTmdbKey: KEY, castProxy: 'aiostreams', castProxyUrl: 'https://aio.example', castProxyUser: 'admin', castProxyPassword: 'pa:ss' },
    key: true, proxy: 'aiostreams',
  });
});

test('a MediaFlow proxy is taken with its public address', async () => {
  const { castSettingsFrom } = await load();
  const mf = { enabled: true, id: 'mediaflow', url: 'http://mediaflow:8888', publicUrl: 'https://mf.example', credentials: 'secret' };
  assert.deepEqual(castSettingsFrom({ tmdbAccessToken: TOKEN, proxy: mf }, 'https://aio.example'), {
    patch: { castTmdbKey: TOKEN, castProxy: 'mediaflow', castProxyUrl: 'https://mf.example', castProxyPassword: 'secret' },
    key: true, proxy: 'mediaflow',
  });
  assert.equal(castSettingsFrom({ proxy: { ...mf, publicUrl: '' } }, 'x').patch.castProxyUrl, 'http://mediaflow:8888');
});

test('what is missing or unusable is left alone', async () => {
  const { castSettingsFrom } = await load();
  const nothing = { patch: {}, key: false, proxy: null };
  for (const data of [
    undefined, null, 'x', {}, { tmdbApiKey: '', tmdbAccessToken: 7, proxy: null },
    { proxy: { ...builtin, enabled: false } },
    { proxy: { ...builtin, credentials: 'no-colon' } },
    { proxy: { ...builtin, credentials: ':pw' } },
    { proxy: { enabled: true, id: 'stremthru', url: 'https://st.example', credentials: 'a:b' } },
    { proxy: { enabled: true, id: 'mediaflow', url: '', publicUrl: '', credentials: 'x' } },
    { proxy: { enabled: true, id: 'mediaflow', url: 'https://mf.example', credentials: '' } },
  ]) assert.deepEqual(castSettingsFrom(data, 'https://aio.example'), nothing, JSON.stringify(data));
  assert.deepEqual(castSettingsFrom({ tmdbApiKey: KEY, proxy: { ...builtin, enabled: false } }, 'b'), { patch: { castTmdbKey: KEY }, key: true, proxy: null });
});

const answer = (userData) => ({ ok: true, status: 200, body: JSON.stringify({ success: true, data: { userData, encryptedPassword: 'e' } }) });

test('the account is asked once, with the sign-in in a header', async () => {
  const { importCastSettings } = await load();
  const calls = [];
  const got = await importCastSettings({
    base: 'https://aio.example', uuid: UUID, password: 'pä55:word',
    fetchText: async (url, opts) => { calls.push([url, opts]); return answer({ tmdbApiKey: KEY, proxy: builtin }); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://aio.example/api/v1/user');
  const header = calls[0][1].headers.Authorization;
  assert.match(header, /^Basic [A-Za-z0-9+/=]+$/);
  assert.equal(Buffer.from(header.slice(6), 'base64').toString('utf8'), `${UUID}:pä55:word`);
  assert.equal(got.patch.castTmdbKey, KEY);
  assert.equal(got.proxy, 'aiostreams');
  assert.equal(got.patch.castProxyUrl, 'https://aio.example');
});

test('failures say what went wrong, without the password', async () => {
  const { importCastSettings } = await load();
  const attempt = async (fetchText, extra = {}) => {
    try {
      await importCastSettings({ base: 'https://aio.example', uuid: UUID, password: 'hunter2pw', fetchText, ...extra });
      return 'no error';
    } catch (e) {
      assert.ok(!String(e.message).includes('hunter2pw') && !String(e.stack).includes('hunter2pw'));
      return e.code;
    }
  };
  assert.equal(await attempt(async () => ({ ok: false, status: 400, body: '{"error":{"code":"USER_INVALID_DETAILS"}}' })), 'password');
  assert.equal(await attempt(async () => ({ ok: false, status: 401, body: '' })), 'password');
  assert.equal(await attempt(async () => ({ ok: false, status: 0, body: '', error: 'Connection refused' })), 'unreachable');
  assert.equal(await attempt(async () => { throw new Error('network down hunter2pw'); }), 'unreachable');
  assert.equal(await attempt(async () => ({ ok: false, status: 500, body: 'oops' })), 'answer');
  assert.equal(await attempt(async () => ({ ok: true, status: 200, body: '<html>gateway</html>' })), 'answer');
  assert.equal(await attempt(async () => ({ ok: true, status: 200, body: '{"data":{}}' })), 'answer');
  assert.equal(await attempt(() => new Promise(() => {}), { timeoutMs: 20 }), 'unreachable', 'an answer that never comes');
  let asked = 0;
  assert.equal(await attempt(async () => { asked++; return answer({}); }, { password: '' }), 'password');
  assert.equal(await attempt(async () => { asked++; return answer({}); }, { uuid: '' }), 'answer');
  assert.equal(asked, 0, 'nothing is asked without a sign-in');
});

test('the default fetcher prefers the shell, which is not bound by CORS', async () => {
  const { importCastSettings } = await load();
  const seen = [];
  globalThis.window = { shell: { proxyFetch: async (url, opts) => { seen.push(['shell', url, Object.keys(opts.headers)]); return answer({ tmdbApiKey: KEY }); } } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { seen.push(['fetch', url, Object.keys(init.headers)]); return { ok: true, status: 200, text: async () => answer({ tmdbApiKey: KEY }).body }; };
  try {
    assert.equal((await importCastSettings({ base: 'https://aio.example', uuid: UUID, password: 'p' })).key, true);
    delete globalThis.window.shell;
    assert.equal((await importCastSettings({ base: 'https://aio.example', uuid: UUID, password: 'p' })).key, true);
  } finally {
    delete globalThis.window;
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(seen, [['shell', 'https://aio.example/api/v1/user', ['Authorization']], ['fetch', 'https://aio.example/api/v1/user', ['Authorization']]]);
});
