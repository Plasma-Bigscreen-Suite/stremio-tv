// Browser stand-in for the native Qt shell's `window.shell.mpv` bridge, so
// the libmpv code path (MpvVideo, transparent page, track menus) can be
// driven in plain headless Chromium. Install with page.addInitScript().
// Simulates mpv loading a file, emitting time-pos while unpaused, seeks (with seeking on and off), and the end
// of a file (window.__fakeMpv.end),
// and `shell.homeAssistant` (window.__fakeHA records what the UI configures
// and publishes; .command(c) and .phone(event) play Home Assistant's and the
// phone's part).
// With { bridge: true } (page.addInitScript(installFakeNativeShell, { bridge: true })) the
// shell also has the D-Bus control bridge: window.__fakeBridge.request(req) and .cancel(id)
// play the native side, and .completed collects the UI's answers.
// The audio output is window.__fakeMpv.audio ({ ao, format }), opened when a file loads and with
// an audio track selected, closed by aid=no a moment later, like mpv's `current-ao`; set
// state.aoStuck and it does not close.
// With { picture: true } the shell also draws the page off-screen for a film another program shows:
// window.__fakePicture.set(state) is what it says of that (docs/dv-player-ui-interface.md),
// .reports collects what the page answers. It takes each report's pixels two frames later, or when a
// test says so (.taken(mark), with .auto false).
module.exports = function installFakeNativeShell(options) {
  const subs = { prop: new Set(), loaded: new Set(), end: new Set(), key: new Set() };
  const on = (set) => (cb) => { set.add(cb); return () => set.delete(cb); };
  const emit = (set, ...args) => set.forEach((cb) => { try { cb(...args); } catch (e) { console.error(e); } });
  const state = { pause: false, time: 0, duration: 0, file: '', timer: null, loadTimer: null };
  const log = (window.__mpvLog = []);

  // aid: the audio track to play, 'no' for none; the output is open while there is one.
  function setAudio(aid) {
    const { ao, format } = window.__fakeMpv.audio;
    const open = aid !== 'no';
    state.ao = open ? ao : null;
    state.tracks = state.tracks.map((t) => (t.type === 'audio' ? { ...t, selected: String(t.id) === String(aid) } : t));
    emit(subs.prop, 'track-list', state.tracks);
    emit(subs.prop, 'current-ao', state.ao);
    emit(subs.prop, 'audio-out-params', open ? { format, samplerate: 192000 } : null);
  }

  function stopFile(reason) {
    clearInterval(state.timer);
    clearTimeout(state.loadTimer);
    state.ao = null;
    if (state.file) emit(subs.end, reason, '');
    state.file = '';
  }

  const mpv = {
    command: (...args) => {
      log.push(['command', ...args.map(String)]);
      const [cmd, a1, a2] = args;
      if (cmd === 'loadfile') {
        stopFile('stop');
        state.file = String(a1);
        state.time = 0;
        state.duration = 0;
        // A big remux takes a moment before the first frame.
        state.loadTimer = setTimeout(() => {
          state.duration = 1800;
          emit(subs.prop, 'duration', state.duration);
          state.tracks = [
            { id: 1, type: 'video', selected: true, codec: 'hevc' },
            { id: 1, type: 'audio', selected: true, codec: 'truehd', lang: 'eng', 'demux-channel-count': 8 },
          ];
          setAudio(1);
          // The file's chapters: none, unless a test sets window.__fakeMpv.chapters first.
          emit(subs.prop, 'chapter-list', window.__fakeMpv.chapters);
          emit(subs.loaded);
          state.timer = setInterval(() => {
            if (state.pause) return;
            state.time += 0.25;
            emit(subs.prop, 'time-pos', state.time);
          }, 250);
        }, 400);
      } else if (cmd === 'stop') {
        stopFile('stop');
      } else if (cmd === 'seek') {
        state.time = a2 === 'absolute' ? Number(a1) : state.time + Number(a1);
        emit(subs.prop, 'time-pos', state.time);
        // mpv reports a seek as seeking, then not seeking: the facade turns that into
        // waiting and playing, like after a stall.
        emit(subs.prop, 'seeking', true);
        setTimeout(() => emit(subs.prop, 'seeking', false), 60);
      }
    },
    set: (name, value) => {
      log.push(['set', name, value]);
      if (name === 'pause') { state.pause = !!value; emit(subs.prop, 'pause', state.pause); }
      // mpv answers a speed change with the property it now has.
      if (name === 'speed') emit(subs.prop, 'speed', Number(value));
      if (name === 'aid' && state.duration && !(state.aoStuck && value === 'no')) {
        clearTimeout(state.aoTimer);
        state.aoTimer = setTimeout(() => { if (state.file) setAudio(value); }, 80);
      }
    },
    get: (name) => Promise.resolve(name === 'time-pos' ? state.time
      : name === 'current-ao' ? state.ao ?? null
      // Our Flatpak's patched mpv has the pause-burst option.
      : name === 'option-info/audio-spdif-pause-bursts' ? { name: 'audio-spdif-pause-bursts', type: 'Flag' }
        : null),
    // A software-decoded 4K HEVC stream over a connection slower than its
    // bitrate, mid-stall: the stats panel should blame both.
    // Only while state.slow; otherwise a healthy stream.
    // state.failGetMany = 'name': the next call asking for that property fails, like a call
    // to a player that went away.
    getMany: (names) => {
      if (state.failGetMany && names.includes(state.failGetMany)) {
        state.failGetMany = null;
        return Promise.reject(new Error('mpv is gone'));
      }
      return Promise.resolve(Object.fromEntries(Object.entries(!state.slow ? {
      'stream-open-filename': state.file, duration: state.duration, 'time-pos': state.time,
      'video-bitrate': 8e6, 'audio-bitrate': 640e3, 'paused-for-cache': false,
      'demuxer-cache-state': { 'cache-duration': 60, 'raw-input-rate': 0, idle: true },
    } : {
      'stream-open-filename': state.file, 'file-format': 'mkv', 'video-format': 'hevc',
      'video-params': { w: 3840, h: 2160, pixelformat: 'yuv420p10', primaries: 'bt.2020', gamma: 'pq' },
      hwdec: 'auto-safe', 'hwdec-current': 'no', 'estimated-vf-fps': 23.976,
      'decoder-frame-drop-count': (state.drops = (state.drops || 0) + 3), 'frame-drop-count': 0,
      'video-bitrate': 40e6, 'audio-bitrate': 640e3, 'paused-for-cache': true,
      'demuxer-cache-state': { 'cache-duration': 0.4, 'raw-input-rate': 2.5e6, 'fw-bytes': 2e6 },
      duration: state.duration, 'time-pos': state.time, 'file-size': 40.64e6 / 8 * state.duration,
      'demuxer-max-bytes': 300 * 1048576,
    }).filter(([k]) => names.includes(k))));
    },
    onProperty: on(subs.prop),
    onFileLoaded: on(subs.loaded),
    onEndFile: on(subs.end),
  };

  window.__fakeMpv = {
    state, log,
    chapters: [],
    // TrueHD/EAC3 bitstream to the receiver through PipeWire.
    audio: { ao: 'pipewire', format: 'spdif-eac3' },
    emit: (name, value) => {
      if (name === 'track-list') state.tracks = value;
      emit(subs.prop, name, value);
    },
    key: (key, repeat = false) => emit(subs.key, key, repeat),
    // The file ends the way mpv reports it: eof, error (with mpv's message), stop ...
    end: (reason, error = '') => {
      clearInterval(state.timer);
      clearTimeout(state.loadTimer);
      state.file = '';
      emit(subs.end, reason, error);
    },
  };

  // Fake broker: "broker.test" and "10.0.0.2" accept password "secret".
  const haSubs = { status: new Set(), command: new Set(), setup: new Set() };
  const accepts = (s) => (s.host === 'broker.test' || s.host === '10.0.0.2') && s.password === 'secret';
  const fakeHA = (window.__fakeHA = {
    configured: [],
    published: [],
    tests: [],
    setup: null,
    status: { state: 'off', error: '' },
    command: (c) => emit(haSubs.command, c),
    phone: (event) => emit(haSubs.setup, event),
    // A status change from the link, and how many listeners the UI has on it.
    statusEvent: (st) => { fakeHA.status = st; emit(haSubs.status, st); },
    statusListeners: () => haSubs.status.size,
  });
  const homeAssistant = {
    configure: (s) => {
      fakeHA.configured.push({ ...s });
      const next = !s.enabled || !s.host ? { state: 'off', error: '' }
        : accepts(s) ? { state: 'connected', error: '' }
          : { state: 'error', error: 'Not authorised: check the username and password' };
      setTimeout(() => {
        fakeHA.status = { ...next, host: s.host, port: s.port, box: s.box };
        emit(haSubs.status, fakeHA.status);
      }, 50);
    },
    publish: (st) => { fakeHA.published.push(JSON.parse(JSON.stringify(st))); },
    status: () => Promise.resolve(fakeHA.status),
    onStatus: on(haSubs.status),
    onCommand: on(haSubs.command),
    onPhoneSetup: on(haSubs.setup),
    test: (s) => {
      fakeHA.tests.push({ ...s });
      return new Promise((resolve) => setTimeout(() => resolve(accepts(s)
        ? { ok: true, error: '' }
        : { ok: false, error: 'Not authorised: check the username and password' }), 100));
    },
    startPhoneSetup: (current) => {
      fakeHA.setup = { open: true, current };
      return Promise.resolve({
        url: 'http://192.168.1.50:8765/setup?code=4F7K9Q',
        code: '4F7K9Q',
        qrPng: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
      });
    },
    stopPhoneSetup: () => { if (fakeHA.setup) fakeHA.setup.open = false; },
  };
  const bridgeSubs = { request: new Set(), cancel: new Set() };
  const fakeBridge = (window.__fakeBridge = {
    ready: null,
    completed: [],
    request: (req) => emit(bridgeSubs.request, req),
    cancel: (id) => emit(bridgeSubs.cancel, id),
  });
  const pictureSubs = { state: new Set(), taken: new Set(), resync: new Set(), ping: new Set() };
  const fakePicture = (window.__fakePicture = {
    state: {}, reports: [], pongs: [], auto: true,
    set: (more) => { fakePicture.state = { ...fakePicture.state, ...more }; emit(pictureSubs.state); },
    taken: (mark) => emit(pictureSubs.taken, mark),
    resync: () => emit(pictureSubs.resync),
    ping: (n) => emit(pictureSubs.ping, n),
  });
  const twoFrames = (done) => requestAnimationFrame(() => requestAnimationFrame(done));
  window.__quits = 0;
  // The box's updater: answers each run from `answers`, or "unavailable" when none is queued.
  const fakeUpdate = (window.__fakeUpdate = { runs: [], answers: [] });
  window.shell = {
    isNative: true,
    testMode: true,
    version: '1.2.3',
    update: (force) => {
      fakeUpdate.runs.push(force);
      return new Promise((resolve) => setTimeout(() => resolve(fakeUpdate.answers.shift() || { state: 'unavailable', detail: '' }), 300));
    },
    quit: () => { window.__quits++; },
    setPlaybackActive: () => {},
    systemStats: () => Promise.resolve({ cpu: 97, process: 380, cores: 4 }),
    onWindowBlur: () => () => {},
    onWindowFocus: () => () => {},
    // Settings → HDR video, as the UI last said; and what a test says became of the stream.
    setHdrMode: (mode) => { state.hdrMode = mode; log.push(['hdrMode', mode]); },
    videoDiagnostics: () => state.video,
    // The external Dolby Vision player: there once a test sets state.dolbyVision. What it does
    // arrives like mpv's own events (window.__fakeMpv.emit and .end), its keys through .key.
    setDolbyVisionMode: (mode) => { log.push(['dolbyVisionMode', mode]); },
    setDolbyVisionDelay: (ms) => { log.push(['dolbyVisionDelay', ms]); },
    dolbyVisionOffered: () => !!state.dolbyVision,
    // The answer is a test's: window.__fakeMpv.emit('external-next', { url, dolbyVision }).
    prepareNext: (url) => { log.push(['prepareNext', url]); },
    onRemoteKey: on(subs.key),
    mpv,
    homeAssistant,
    picture: options?.picture ? {
      state: () => fakePicture.state,
      onState: on(pictureSubs.state),
      onTaken: on(pictureSubs.taken),
      onResync: on(pictureSubs.resync),
      onPing: on(pictureSubs.ping),
      report: (report) => {
        fakePicture.reports.push(JSON.parse(JSON.stringify({ ...report, at: performance.now() })));
        if (fakePicture.auto) twoFrames(() => fakePicture.taken(report.mark));
      },
      pong: (n, health) => fakePicture.pongs.push({ n, ...health }),
    } : undefined,
    bridge: options?.bridge ? {
      ready: (ready) => { fakeBridge.ready = !!ready; },
      publish: () => {},
      complete: (id, result) => fakeBridge.completed.push({ id, result }),
      onRequest: on(bridgeSubs.request),
      onCancel: on(bridgeSubs.cancel),
    } : undefined,
  };
  window.shellReady = Promise.resolve();
};
