// Injected into the web UI (after qwebchannel.js) by the native shell.
// Builds `window.shell` (quit, clipboard, subtitle fetch, screensaver,
// window blur) plus `shell.mpv` for the embedded libmpv player and
// `shell.homeAssistant` for the MQTT link to Home Assistant. The UI awaits
// `window.shellReady` before booting.
(function () {
  'use strict';
  if (typeof qt === 'undefined' || !qt.webChannelTransport) return;

  // A reload can leave replies to the previous page's calls in flight, and
  // QWebChannel numbers every page's calls from 0: such a reply would be taken
  // for the answer to one of ours. When that is the handshake, the page is left
  // without window.shell. Calls are renumbered from a per-page base, and a
  // reply to anything this page did not ask is dropped.
  function ownRepliesOnly(real) {
    const RESPONSE = 10; // QWebChannelMessageTypes.response
    const base = (1 + Math.floor(Math.random() * 1e9)) * 1e6;
    const pending = new Set();
    const transport = {
      onmessage: null,
      send(text) {
        const message = JSON.parse(text);
        if (message.id !== undefined) {
          message.id += base;
          pending.add(message.id);
        }
        real.send(JSON.stringify(message));
      },
    };
    real.onmessage = (event) => {
      const message = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
      if (message.type === RESPONSE) {
        if (!pending.delete(message.id)) return;
        message.id -= base;
      }
      if (transport.onmessage) transport.onmessage({ data: message });
    };
    return transport;
  }

  window.shellReady = new Promise((resolve) => {
    new QWebChannel(ownRepliesOnly(qt.webChannelTransport), (channel) => {
      const native = channel.objects.native;
      const mpv = channel.objects.mpv;
      const ha = channel.objects.homeAssistant;
      const control = channel.objects.bridgeControl;
      const picture = channel.objects.picture;

      let fetchSeq = 0;
      const pendingFetches = new Map();
      native.proxyFetchDone.connect((id, result) => {
        const done = pendingFetches.get(id);
        if (done) { pendingFetches.delete(id); done(result); }
      });

      let testSeq = 0;
      const pendingTests = new Map();
      if (ha) {
        ha.testDone.connect((id, result) => {
          const done = pendingTests.get(id);
          if (done) { pendingTests.delete(id); done(result); }
        });
      }

      const listeners = (signal) => {
        const set = new Set();
        signal.connect((...args) => set.forEach((cb) => { try { cb(...args); } catch (e) { console.error(e); } }));
        return (cb) => { set.add(cb); return () => set.delete(cb); };
      };

      // One update run at a time: everyone who asked gets its answer.
      const updateWaiters = [];
      native.updateDone.connect((result) => updateWaiters.splice(0).forEach((done) => done(result)));

      window.shell = {
        isNative: true,
        testMode: native.testMode,
        version: native.version,
        update: (force) => new Promise((resolve) => {
          updateWaiters.push(resolve);
          native.startUpdate(!!force);
        }),
        // { headers } is optional: a sign-in for an API that does not answer cross-origin requests.
        proxyFetch: (url, { headers } = {}) => new Promise((resolve) => {
          const id = ++fetchSeq;
          pendingFetches.set(id, resolve);
          if (headers) native.fetchWithHeaders(String(url), id, headers);
          else native.proxyFetch(String(url), id);
        }),
        readClipboard: () => new Promise((resolve) => native.readClipboard(resolve)),
        quit: () => native.quit(),
        setPlaybackActive: (playing) => native.setPlaybackActive(!!playing),
        setVideoLayer: (visible) => native.setVideoLayer(!!visible),
        // Settings → HDR video (auto | off), from the next file on; and what became of the
        // stream playing: { range, dolbyVisionProfile, path, surface, fallback }.
        setHdrMode: (mode) => native.setHdrMode(String(mode)),
        videoDiagnostics: () => native.videoDiagnostics,
        // Settings → Dolby Vision (auto | off), from the next file on; and whether this machine
        // has the player it is for.
        setDolbyVisionMode: (mode) => native.setDolbyVisionMode(String(mode)),
        // Settings → Dolby Vision sound delay, in ms: at once, in that player only.
        setDolbyVisionDelay: (ms) => native.setDolbyVisionDelay(Number(ms) || 0),
        dolbyVisionOffered: () => native.dolbyVisionOffered,
        // The stream that comes after the film that player has now. The answer is mpv's
        // property `external-next`: { url, dolbyVision }.
        prepareNext: (url) => native.prepareNext(String(url)),
        // The remote's keys while that player has the display: (key, repeat).
        onRemoteKey: listeners(native.remoteKey),
        onWindowBlur: listeners(native.windowBlur),
        onWindowFocus: listeners(native.windowFocus),
        saveScreenshot: (path) => new Promise((resolve) => native.saveScreenshot(String(path), resolve)),
        systemStats: () => new Promise((resolve) => native.systemStats(resolve)),
        mpv: mpv.available ? {
          command: (...args) => mpv.command(args.map(String)),
          set: (name, value) => mpv.setOption(name, value),
          get: (name) => new Promise((resolve) => mpv.getProperty(name, resolve)),
          getMany: (names) => new Promise((resolve) => mpv.getProperties(names.map(String), resolve)),
          onProperty: listeners(mpv.propertyChanged),
          onFileLoaded: listeners(mpv.fileLoaded),
          onEndFile: listeners(mpv.endFile),
        } : null,
        bridge: control ? {
          ready: (ready) => control.setReady(!!ready),
          publish: (state) => control.publish(state),
          complete: (id, result) => control.complete(id, result),
          onRequest: listeners(control.requested),
          onCancel: listeners(control.cancelled),
        } : null,
        // While the page is drawn off-screen for a film in the external player
        // (docs/dv-player-ui-interface.md).
        picture: picture ? {
          state: () => picture.state,
          onState: listeners(picture.stateChanged),
          onTaken: listeners(picture.taken),
          onResync: listeners(picture.resync),
          onPing: listeners(picture.ping),
          report: (report) => picture.report(report),
          pong: (n, health) => picture.pong(n, health),
        } : null,
        homeAssistant: ha ? {
          configure: (settings) => ha.configure(settings),
          publish: (state) => ha.publish(state),
          status: () => new Promise((resolve) => ha.status(resolve)),
          onStatus: listeners(ha.statusChanged),
          onCommand: listeners(ha.command),
          test: (settings) => new Promise((resolve) => {
            const id = ++testSeq;
            pendingTests.set(id, resolve);
            ha.testConnection(settings, id);
          }),
          startPhoneSetup: (current) => new Promise((resolve) => ha.startPhoneSetup(current, resolve)),
          stopPhoneSetup: () => ha.stopPhoneSetup(),
          onPhoneSetup: listeners(ha.setupEvent),
        } : null,
      };
      resolve();
    });
  });
})();
