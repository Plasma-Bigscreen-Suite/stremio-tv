// HTMLMediaElement-shaped facade over the native shell's embedded libmpv
// (window.shell.mpv), so the player overlay drives mpv with the same code it
// uses for a <video> element (the browser-based UI tests).
//
// mpv draws underneath the page; while this exists the page is transparent.

export function nativeMpvAvailable() {
  return !!window.shell?.mpv;
}

// Passthrough presets for Settings: value is mpv's `audio-spdif` list.
export const PASSTHROUGH_PRESETS = [
  { label: 'Off — decode to PCM', value: '' },
  { label: 'Dolby Digital, Dolby Digital+ (incl. Atmos) and DTS', value: 'ac3,eac3,dts' },
  { label: 'All, incl. TrueHD (Atmos) and DTS-HD — needs HDMI eARC', value: 'ac3,eac3,dts,dts-hd,truehd' },
];

// Our Flatpak's mpv is patched with --audio-spdif-pause-bursts; a source
// build against the system libmpv may not have it.
export async function pauseBurstsSupported(mpv) {
  return !!(await mpv.get('option-info/audio-spdif-pause-bursts'));
}

export function applyAudioOutput(mpv, settings) {
  mpv.set('audio-device', settings.audioDevice || 'auto');
  mpv.set('audio-spdif', settings.audioPassthrough || '');
  mpv.set('audio-spdif-pause-bursts', settings.passthroughPause === 'bursts');
}

// Settings → HDR video. Counts from the next file the shell opens.
export const HDR_MODES = [
  { label: 'Automatic', value: 'auto' },
  { label: 'Off', value: 'off' },
];
export function applyHdrMode(settings) {
  window.shell.setHdrMode?.(settings.hdrMode);
}

// Settings → Dolby Vision, where the box has a player that takes the whole display for it. The
// shell picks that player by itself, per file; to the page it is the same mpv.
export const DOLBY_VISION_MODES = HDR_MODES;
export function dolbyVisionOffered() {
  return !!window.shell?.dolbyVisionOffered?.();
}
export function applyDolbyVisionMode(settings) {
  window.shell.setDolbyVisionMode?.(settings.dolbyVision);
}
// Settings → Dolby Vision sound delay: some TVs show that player's picture later than the sound is
// heard. Counts at once, and in that player only.
export const DOLBY_VISION_DELAYS = Array.from({ length: 31 }, (_, i) => ({ label: `${i * 10} ms`, value: i * 10 }));
export function applyDolbyVisionDelay(settings) {
  window.shell.setDolbyVisionDelay?.(settings.dolbyVisionDelay);
}
// A Dolby Vision title plays without it (external-fallback; code: the shell's reason), or waits
// for the display to be free again (external-waiting).
export function dolbyVisionNotice(event, code) {
  if (event === 'external-waiting') return 'The TV screen is in use. The film stays paused.';
  if (code === 'subtitle-file') return 'This subtitle needs the built-in player. Playing without Dolby Vision.';
  return 'Dolby Vision is not available right now. Playing without it.';
}

// The dynamic range, for the stats panel's resolution line: what the stream has and how it is
// shown. `d` is shell.videoDiagnostics(); a shell without it leaves mpv's transfer function.
export function rangeLabel(d, gamma) {
  if (!d?.range) return /pq|hlg/i.test(gamma || '') ? ' HDR' : '';
  if (d.range === 'SDR') return '';
  if (d.path !== 'hdr-surface') return ` ${d.range} as SDR${d.fallback ? ` (${d.fallback})` : ''}`;
  const s = d.surface || {};
  const levels = [s.maxLuminance && `${s.maxLuminance} nits`, s.maxCll && `CLL ${s.maxCll}`].filter(Boolean).join(', ');
  return ` ${d.range} as HDR (${[s.depth && `${s.depth}-bit`, s.transfer === 'pq' ? 'PQ' : '', s.primaries, levels].filter(Boolean).join(' ')})`;
}

// Passthrough through a sound server (PipeWire, Pulse) loops the last
// fraction of a second when the bitstream stops: the stream stays linked
// with nothing to send, and the HDMI sink can't fill an IEC 61937 stream with
// silence. While paused or buffering the audio track is let go instead, which
// closes the output just like stopping does, and taken back on resume.
// The receiver needs a moment to relock afterwards, so a buffering stall only
// lets go once it has lasted a while; a pause lets go at once.
// A device opened directly (ALSA) has no such loop: mpv keeps it fed with
// silence (audio-stream-silence), and it stays open through a plain pause.
const RELEASE_AOS = new Set(['pipewire', 'pulse']);
const STALL_RELEASE_MS = 2000;
// How long releaseAudio waits for mpv to close the output, and how often it looks.
const RELEASE_WAIT_MS = 2500;
const RELEASE_POLL_MS = 50;

// mpv's own subtitle placement, read once before the app first moves it and
// put back whenever nothing is drawn over the picture.
let subHome = null;
function subtitleHome(mpv) {
  subHome ??= Promise.all(['sub-margin-y', 'sub-align-x', 'sub-margin-x'].map((name) => mpv.get(name)));
  return subHome;
}

export class MpvVideo extends EventTarget {
  constructor() {
    super();
    this.isNative = true;
    this.mpv = window.shell.mpv;
    this.element = document.createElement('div');
    this.element.className = 'native-video';
    this.paused = false;
    this.ended = false;
    this.duration = NaN;
    this.error = null;
    this.tracks = [];
    this.chapters = [];     // mpv `chapter-list`: [{ title, time }]
    this.audioOut = null;   // mpv `audio-out-params`
    this.currentAo = '';
    this._time = 0;
    this._cacheEnd = 0;
    this._speed = 1;
    this._src = '';
    this._loaded = false;
    this._buffering = true;
    // Mid-playback stalls (mpv paused for cache), for the stats panel.
    this.stalls = { count: 0, seconds: 0 };
    this._stallStart = 0;
    this._userPaused = false;
    this._cachePaused = false;
    this._releasedAid = null;   // audio track id let go while paused, or null
    // Pause bursts keep the receiver quiet and locked: nothing to let go of.
    this.pauseBursts = false;
    this._longStall = false;    // buffering for more than STALL_RELEASE_MS
    this._stallTimer = null;
    this._letGo = false;        // another app gets the device, until play()
    // The film has the whole display to itself, outside this window: what
    // becomes of the window (focus, visibility) says nothing about it.
    this.ownsDisplay = false;
    this._next = null;          // prepareNext(): { url, answer }
    this._unsubscribe = [
      this.mpv.onProperty((name, value) => this._onProperty(name, value)),
      this.mpv.onFileLoaded(() => this._onFileLoaded()),
      this.mpv.onEndFile((reason, error) => this._onEndFile(reason, error)),
    ];
    document.documentElement.classList.add('native-video-playing');
    window.shell.setVideoLayer?.(true);
  }

  // ---- HTMLMediaElement subset used by player.js ----
  get src() { return this._src; }
  set src(url) {
    this._src = url;
    this._loaded = false;
    this._buffering = true;
    this.ended = false;
    this.error = null;
    this.duration = NaN;
    this.chapters = [];
    this._time = 0;
    this._cacheEnd = 0;
    this.stalls = { count: 0, seconds: 0 };
    this._stallStart = 0;
    this._userPaused = false;
    this._cachePaused = false;
    this._releasedAid = null;
    this._longStall = false;
    this._letGo = false;
    clearTimeout(this._stallTimer);
    // Track choices and speed are global in mpv; reset them per file.
    this.mpv.set('aid', 'auto');
    this.mpv.set('sid', 'auto');
    this.mpv.set('speed', 1);
    this.mpv.command('loadfile', url, 'replace');
  }

  get currentTime() { return this._time; }
  set currentTime(t) {
    this._time = t;
    this.mpv.command('seek', t, 'absolute');
  }

  get playbackRate() { return this._speed; }
  set playbackRate(rate) {
    this._speed = rate;
    this.mpv.set('speed', rate);
  }

  get buffered() {
    const end = this._cacheEnd;
    return { length: end > 0 ? 1 : 0, start: () => 0, end: () => end };
  }

  // The audio track follows what was asked here, not mpv's `pause` property:
  // mpv carries requests out in order, while its report of an earlier one can
  // still arrive after a later one was made.
  play() {
    this.paused = false;
    this._userPaused = false;
    this._letGo = false;
    this.mpv.set('pause', false);
    this._updateAudioRelease();
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
    this._userPaused = true;
    this.mpv.set('pause', true);
    this._updateAudioRelease();
  }

  // While the film has the display: looks into the stream that comes after it. Resolves to true
  // when that can follow without the display going back to the desktop first.
  prepareNext(url) {
    return new Promise((answer) => {
      this._next = { url, answer };
      window.shell.prepareNext(url);
    });
  }

  // keepDisplay: the stream of prepareNext() is opened right after this.
  destroy({ keepDisplay = false } = {}) {
    clearTimeout(this._stallTimer);
    this._unsubscribe.forEach((off) => off());
    this._unsubscribe = [];
    this._src = '';
    if (!keepDisplay) {
      this.mpv.command('stop');
      this.mpv.set('pause', false);
    }
    document.documentElement.classList.remove('native-video-playing');
    window.shell.setVideoLayer?.(false);
  }

  // ---- mpv extras ----
  subtitleTracks() { return this.tracks.filter((t) => t.type === 'sub'); }
  audioTracks() { return this.tracks.filter((t) => t.type === 'audio'); }

  selectSubtitle(id) { this.mpv.set('sid', id == null ? 'no' : String(id)); }
  selectAudio(id) {
    // Chosen while let go: it's what comes back on resume.
    if (this._releasedAid !== null) this._releasedAid = String(id);
    else this.mpv.set('aid', String(id));
  }

  get audioReleased() { return this._releasedAid !== null; }

  // The app went behind another one while paused: close the audio output
  // whatever it is (PCM kept open with silence, a bitstream kept locked with
  // pause bursts), so the other app can have the device. It is taken back on
  // resume like any other release.
  releaseAudioForBackground() {
    if (!this._src || !this.paused) return;
    this._letGo = true;
    this._updateAudioRelease();
  }

  // Asked to give the device up (the control hook's `release_audio`): pauses,
  // closes the output like releaseAudioForBackground, and waits a bounded time
  // until mpv has none. Resolves to { audio_open }: false once it is closed,
  // where it stays until play(); true when it did not close in time or
  // playback was resumed meanwhile. Resolves to false when the player went away.
  async releaseAudio(timeout = RELEASE_WAIT_MS) {
    if (!this._userPaused) this.pause();
    this._letGo = true;
    this._updateAudioRelease();
    const deadline = performance.now() + timeout;
    for (;;) {
      const open = !!(await this.mpv.get('current-ao'));
      if (!this._src) return false;
      if (!this._letGo) return { audio_open: true };
      // A file still loading has yet to open its output: see it loaded first.
      if (!open && (this._releasedAid !== null || this._loaded)) return { audio_open: false };
      if (performance.now() >= deadline) return { audio_open: open };
      await new Promise((resolve) => setTimeout(resolve, RELEASE_POLL_MS));
    }
  }

  _updateAudioRelease() {
    const halted = this._userPaused || this._longStall;
    if (halted && this._releasedAid === null) {
      const p = this.audioOut;
      const forOtherApp = this._letGo && this._userPaused;
      if (!forOtherApp) {
        if (this.pauseBursts) return;
        if (!p || !String(p.format || '').startsWith('spdif-') || !RELEASE_AOS.has(this.currentAo)) return;
      }
      const track = this.audioTracks().find((t) => t.selected);
      if (!track) return;
      this._releasedAid = String(track.id);
      this.mpv.set('aid', 'no');
    } else if (!halted && this._releasedAid !== null) {
      const aid = this._releasedAid;
      this._releasedAid = null;
      // Selected from here on, so that a pause before mpv reports it can let go again.
      this.tracks = this.tracks.map((t) => (t.type === 'audio' ? { ...t, selected: String(t.id) === aid } : t));
      this.mpv.set('aid', aid);
    }
  }
  addSubtitle(url, title, lang) {
    const existing = this.subtitleTracks().find((t) => t.external && t['external-filename'] === url);
    if (existing) this.selectSubtitle(existing.id);
    else this.mpv.command('sub-add', url, 'select', title || lang || 'Subtitle', lang || '');
  }
  setSubtitleScale(scale) { this.mpv.set('sub-scale', scale); }
  // Where subtitles sit while the page draws over part of the picture:
  // raised above the control bar, or at the right, beside the Cast & more
  // panel. Otherwise where mpv had them (subtitleHome). The margins are in
  // mpv's scaled pixels, of a 720-line picture. Styled ASS subtitles place
  // themselves and stay where they are: these options leave them alone.
  async setSubtitleLayout({ raise, aside }) {
    const [marginY, alignX, marginX] = await subtitleHome(this.mpv);
    this.mpv.set('sub-margin-y', raise ? 200 : marginY ?? 34);
    this.mpv.set('sub-align-x', aside ? 'right' : alignX ?? 'center');
    this.mpv.set('sub-margin-x', aside ? 64 : marginX ?? 19);
  }

  // ---- mpv events -> media events ----
  _emit(type) { this.dispatchEvent(new Event(type)); }

  _onProperty(name, value) {
    if (!this._src) return;
    switch (name) {
      case 'pause':
        this.paused = !!value;
        // Paused or resumed with the remote, past play() and pause().
        if (this.ownsDisplay) {
          this._userPaused = this.paused;
          if (!value) this._letGo = false;
          this._updateAudioRelease();
        }
        this._emit(value ? 'pause' : 'play');
        if (!value && this._loaded && !this._buffering) this._emit('playing');
        break;
      case 'time-pos':
        if (typeof value === 'number') { this._time = value; this._emit('timeupdate'); }
        break;
      case 'duration':
        this.duration = typeof value === 'number' ? value : NaN;
        break;
      case 'demuxer-cache-time':
        this._cacheEnd = typeof value === 'number' ? value : 0;
        break;
      case 'paused-for-cache':
        if (value && !this._stallStart) {
          this._stallStart = performance.now();
          if (this._loaded) this.stalls.count++;
        } else if (!value && this._stallStart) {
          if (this._loaded) this.stalls.seconds += (performance.now() - this._stallStart) / 1000;
          this._stallStart = 0;
        }
        this._cachePaused = !!value;
        clearTimeout(this._stallTimer);
        this._longStall = false;
        if (value) {
          this._stallTimer = setTimeout(() => {
            if (!this._cachePaused) return;
            this._longStall = true;
            this._updateAudioRelease();
          }, STALL_RELEASE_MS);
        }
        this._updateAudioRelease();
        // falls through
      case 'seeking':
        if (!this._loaded) break;
        this._buffering = !!value;
        this._emit(value ? 'waiting' : (this.paused ? 'canplay' : 'playing'));
        break;
      case 'speed':
        if (typeof value === 'number') this._speed = value;
        break;
      case 'track-list':
        this.tracks = Array.isArray(value) ? value : [];
        // Let go before the file had its tracks: now there is one to let go of.
        if (this._letGo) this._updateAudioRelease();
        break;
      case 'chapter-list':
        this.chapters = Array.isArray(value) ? value : [];
        this._emit('chapterschange');
        break;
      case 'audio-out-params':
        // Keep showing the real output while it's let go for a pause.
        if (this._releasedAid !== null && !(value && value.format)) break;
        this.audioOut = value && typeof value === 'object' ? value : null;
        break;
      case 'exclusive-display':
        this.ownsDisplay = !!value;
        this._emit('displaychange');
        break;
      case 'external-next':
        if (value.url === this._next?.url) this._next.answer(!!value.dolbyVision);
        break;
      case 'external-fallback':
      case 'external-waiting':
        this.dispatchEvent(new CustomEvent('notice', { detail: dolbyVisionNotice(name, value) }));
        break;
      case 'current-ao':
        if (this._releasedAid !== null && !value) break;
        this.currentAo = value || '';
        break;
    }
  }

  _onFileLoaded() {
    if (!this._src) return;
    this._loaded = true;
    this._buffering = false;
    this._emit('loadedmetadata');
    this._emit('canplay');
    if (!this.paused) this._emit('playing');
  }

  _onEndFile(reason, error) {
    if (!this._src) return;
    if (reason === 'eof') {
      // Of the film before, when this one follows it without a pause.
      if (!this._loaded) return;
      this.ended = true;
      this.paused = true;
      this._emit('ended');
    } else if (reason === 'error') {
      this.error = { message: error };
      this._emit('error');
    } else if (reason === 'closed') {
      this._emit('closed');
    }
  }
}

// ---- labels for the track pickers ----

const LANGS = {
  eng: 'English', en: 'English', spa: 'Spanish', es: 'Spanish', fre: 'French', fra: 'French', fr: 'French',
  ger: 'German', deu: 'German', de: 'German', ita: 'Italian', it: 'Italian', por: 'Portuguese', pt: 'Portuguese',
  jpn: 'Japanese', ja: 'Japanese', kor: 'Korean', ko: 'Korean', chi: 'Chinese', zho: 'Chinese', zh: 'Chinese',
  rus: 'Russian', ru: 'Russian', hin: 'Hindi', hi: 'Hindi', ara: 'Arabic', ar: 'Arabic', dut: 'Dutch', nld: 'Dutch',
  pol: 'Polish', pl: 'Polish', tur: 'Turkish', tr: 'Turkish', swe: 'Swedish', sv: 'Swedish',
};

export function trackLabel(t) {
  const lang = t.lang ? (LANGS[t.lang.toLowerCase()] || t.lang.toUpperCase()) : '';
  return [t.title, lang].filter(Boolean).join(' — ') || `Track ${t.id}`;
}

const CHANNELS = { 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' };

export function audioTrackDetails(t) {
  const ch = t['demux-channel-count'];
  return [
    t.codec ? t.codec.toUpperCase() : '',
    ch ? (CHANNELS[ch] || `${ch} ch`) : '',
    t.default ? 'default' : '',
  ].filter(Boolean).join(' · ');
}

// What actually leaves the box, from mpv's audio-out-params. `spdif-*`
// formats mean the encoded bitstream is being passed through untouched.
export function audioOutputSummary(video) {
  const p = video.audioOut;
  // Nothing opened: wrong/missing device, or ALSA device busy.
  if (!p || !p.format) return 'Output: no audio device opened — check Settings → Audio output device';
  const ao = video.currentAo ? ` via ${video.currentAo}` : '';
  if (String(p.format).startsWith('spdif-')) {
    const held = video.audioReleased ? ' (closed while paused, so it can\'t loop)'
      : video.pauseBursts ? ' · pause signal when paused' : '';
    return `Output: ${p.format.slice(6).toUpperCase()} bitstream passthrough${ao}${held}`;
  }
  return `Output: decoded PCM ${p['hr-channels'] || ''}${ao}`.replace(/\s+/g, ' ');
}
