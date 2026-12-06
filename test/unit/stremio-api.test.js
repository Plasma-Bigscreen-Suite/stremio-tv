// The account import (ui/js/stremio-api.js) against a stand-in for api.strem.io.
const test = require('node:test');
const assert = require('node:assert/strict');
const { installLocalStorage, installFetch, httpError } = require('../lib/unit-env.js');

const store = installLocalStorage();
const load = () => import('../../ui/js/stremio-api.js');
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('importing logs in, reads the collection and logs out again', async () => {
  const { importAccountAddons } = await load();
  const calls = installFetch((url, init) => {
    const body = JSON.parse(init.body);
    if (body.type === 'Login') return { result: { authKey: 'key' } };
    if (body.type === 'AddonCollectionGet') {
      return { result: { addons: [
        { transportUrl: 'https://a/manifest.json', manifest: { id: 'a' }, flags: { official: true } },
        { transportUrl: 'https://b/manifest.json' },  // no manifest: skipped
        { manifest: { id: 'c' } },                    // no URL: skipped
      ] } };
    }
    return { result: {} };
  });
  const addons = await importAccountAddons('me@example.com', 'secret');
  await settle();
  assert.deepEqual(addons, [{ transportUrl: 'https://a/manifest.json', manifest: { id: 'a' } }]);
  assert.deepEqual(calls.map((c) => [c.url, c.body.type]), [
    ['https://api.strem.io/api/login', 'Login'],
    ['https://api.strem.io/api/addonCollectionGet', 'AddonCollectionGet'],
    ['https://api.strem.io/api/logout', 'Logout'],
  ]);
  assert.deepEqual(calls[0].body, { type: 'Login', email: 'me@example.com', password: 'secret' });
  assert.equal(calls[1].body.authKey, 'key');
  assert.equal(calls[2].body.authKey, 'key');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(store.length, 0); // nothing about the account is kept
});

test('an account without a collection imports nothing', async () => {
  const { importAccountAddons } = await load();
  installFetch((url, init) => (JSON.parse(init.body).type === 'Login' ? { result: { authKey: 'k' } } : { result: {} }));
  assert.deepEqual(await importAccountAddons('e', 'p'), []);
});

test('a refused login reports the API\'s message and opens no session', async () => {
  const { importAccountAddons } = await load();
  let calls = installFetch(() => ({ error: { message: 'Wrong passphrase', code: 3 } }));
  await assert.rejects(importAccountAddons('e', 'p'), /Wrong passphrase/);
  assert.equal(calls.length, 1);
  installFetch(() => ({ error: { code: 'USER_NOT_FOUND' } }));
  await assert.rejects(importAccountAddons('e', 'p'), /USER_NOT_FOUND/);
  installFetch(() => ({ error: {} }));
  await assert.rejects(importAccountAddons('e', 'p'), /Stremio API error/);
  installFetch(() => httpError(503));
  await assert.rejects(importAccountAddons('e', 'p'), /Stremio API HTTP 503/);
  calls = installFetch(() => ({ result: {} }));
  await assert.rejects(importAccountAddons('e', 'p'), /no auth key/);
  assert.equal(calls.length, 1);
});

test('the session is ended even when reading the collection fails', async () => {
  const { importAccountAddons } = await load();
  const calls = installFetch((url, init) => {
    const { type } = JSON.parse(init.body);
    if (type === 'Login') return { result: { authKey: 'key' } };
    if (type === 'AddonCollectionGet') return httpError(500);
    throw new Error('offline'); // a failed logout is not reported
  });
  await assert.rejects(importAccountAddons('e', 'p'), /HTTP 500/);
  await settle();
  assert.deepEqual(calls.map((c) => c.body.type), ['Login', 'AddonCollectionGet', 'Logout']);
});

test('a session stored by an older version is logged out and forgotten', async () => {
  const { forgetSavedSession } = await load();
  const calls = installFetch(() => ({ result: {} }));
  forgetSavedSession(); // nothing stored: nothing to do
  assert.equal(calls.length, 0);
  store.setItem('stv.auth', JSON.stringify({ email: 'old@example.com' })); // no key: just forgotten
  forgetSavedSession();
  assert.equal(calls.length, 0);
  assert.equal(store.getItem('stv.auth'), null);
  store.setItem('stv.auth', JSON.stringify({ authKey: 'legacy', email: 'old@example.com' }));
  forgetSavedSession();
  await settle();
  assert.deepEqual(calls.map((c) => c.body), [{ type: 'Logout', authKey: 'legacy' }]);
  assert.equal(store.getItem('stv.auth'), null);
});
