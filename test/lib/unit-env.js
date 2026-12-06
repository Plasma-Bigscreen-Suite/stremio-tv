// Stand-ins for the two browser facilities the UI's pure modules use, so
// they run in Node without a browser, a network or a disk: an in-memory
// localStorage, and a fetch that answers from a table.
function installLocalStorage() {
  const data = new Map();
  const storage = {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
    clear: () => data.clear(),
    key: (i) => [...data.keys()][i] ?? null,
    get length() { return data.size; },
  };
  globalThis.localStorage = storage;
  return storage;
}

// routes: (url, init) => body | Response-like | throws. Records the calls.
function installFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : undefined });
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const answer = await handler(String(url), init, calls.length);
    if (answer && typeof answer.ok === 'boolean') return answer;
    return { ok: true, status: 200, json: async () => answer };
  };
  return calls;
}

const httpError = (status) => ({ ok: false, status, json: async () => ({}) });

module.exports = { installLocalStorage, installFetch, httpError };
