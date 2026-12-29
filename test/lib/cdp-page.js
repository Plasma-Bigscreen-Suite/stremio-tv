// Minimal Chrome DevTools Protocol client for one page target. Playwright's
// connectOverCDP needs browser-context management that QtWebEngine's DevTools
// server doesn't implement, so the native test talks to the page directly.

const WS = globalThis.WebSocket || require('playwright-core/lib/utilsBundle').ws;

const KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  i: { code: 'KeyI', keyCode: 73, text: 'i' },
};

class CdpPage {
  static async connect(port, urlIncludes) {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = targets.find((t) => t.type === 'page' && t.url.includes(urlIncludes));
    if (!target) throw new Error(`no page target matching ${urlIncludes}`);
    const page = new CdpPage(new WS(target.webSocketDebuggerUrl));
    await page._opened;
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Log.enable');
    return page;
  }

  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.errorHandlers = [];
    this.eventHandlers = new Map();
    this.log = [];
    this._opened = new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = (e) => reject(new Error(e.message || 'websocket error'));
    });
    ws.onmessage = (event) => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data || ''}`));
        else resolve(msg.result);
      } else if (this.eventHandlers.has(msg.method)) {
        this.eventHandlers.get(msg.method).forEach((h) => h(msg.params));
      } else if (msg.method === 'Log.entryAdded') {
        // Browser-side messages (failed loads, interventions): kept for failure reports.
        const e = msg.params.entry;
        this.log.push(`${e.level} ${e.source}: ${e.text} ${e.url || ''}`);
        if (this.log.length > 100) this.log.shift();
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        const text = d.exception?.description || d.text;
        this.errorHandlers.forEach((h) => h(text));
      }
    };
    // A dead connection (the app or its web process went away) fails what
    // is waiting on it instead of leaving it waiting for ever.
    ws.onclose = () => this.close(new Error('DevTools connection closed'));
    this.keyboard = { press: (key) => this.press(key), hold: (key) => this.hold(key) };
  }

  send(method, params = {}) {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  onPageError(handler) { this.errorHandlers.push(handler); }
  // Any other DevTools event, e.g. on('Fetch.requestPaused', (params) => …).
  on(method, handler) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(handler);
  }
  off(method, handler) {
    const handlers = this.eventHandlers.get(method) || [];
    if (handlers.includes(handler)) handlers.splice(handlers.indexOf(handler), 1);
  }

  async evaluate(fn, arg) {
    const expression = `(${fn})(${arg === undefined ? '' : JSON.stringify(arg)})`;
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result.value;
  }

  async press(key) {
    const def = KEYS[key];
    if (!def) throw new Error(`unknown key ${key}`);
    const base = { key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode };
    await this.send('Input.dispatchKeyEvent', def.text
      ? { type: 'keyDown', text: def.text, unmodifiedText: def.text, ...base }
      : { type: 'rawKeyDown', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  // A held key: a keydown, a second one marked autoRepeat (the page sees
  // event.repeat, as for a key a remote repeats while held), then the keyup.
  async hold(key) {
    const def = KEYS[key];
    if (!def) throw new Error(`unknown key ${key}`);
    const base = { key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode };
    const down = def.text ? { type: 'keyDown', text: def.text, unmodifiedText: def.text, ...base } : { type: 'rawKeyDown', ...base };
    await this.send('Input.dispatchKeyEvent', down);
    await this.waitForTimeout(150);
    await this.send('Input.dispatchKeyEvent', { ...down, autoRepeat: true });
    await this.waitForTimeout(150);
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  // A press and release of the mouse's Back button (DOM button 3), injected
  // by DevTools into the page's input, not through Qt's.
  async mouseBack(x = 960, y = 1000) {
    const event = { x, y, button: 'back', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 8, ...event });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...event });
  }

  waitForTimeout(ms) { return new Promise((r) => setTimeout(r, ms)); }

  async waitForFunction(fn, arg, { timeout = 15000 } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      try { if (await this.evaluate(fn, arg)) return; } catch { /* page navigating */ }
      if (this.closedWith) throw this.closedWith;
      if (Date.now() > end) throw new Error(`timeout waiting for ${String(fn).slice(0, 80)}`);
      await this.waitForTimeout(150);
    }
  }

  waitForSelector(selector, { timeout = 15000 } = {}) {
    return this.waitForFunction((s) => !!document.querySelector(s), selector, { timeout });
  }

  count(selector) { return this.evaluate((s) => document.querySelectorAll(s).length, selector); }
  text(selector) { return this.evaluate((s) => document.querySelector(s)?.textContent || '', selector); }

  async reload() {
    await this.send('Page.reload', { ignoreCache: true });
    await this.waitForTimeout(500);
  }

  // Precise (block-level) JavaScript coverage of the page's scripts.
  async startCoverage() {
    await this.send('Profiler.enable');
    await this.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  }

  // Counts since the last call, as [{ scriptId, url, functions }].
  async takeCoverage() {
    return (await this.send('Profiler.takePreciseCoverage')).result;
  }

  close(reason = new Error('DevTools connection closed by the test')) {
    if (this.closedWith) return;
    this.closedWith = reason;
    for (const { reject } of this.pending.values()) reject(reason);
    this.pending.clear();
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

module.exports = { CdpPage };
