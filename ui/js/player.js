// Video player with a YouTube-TV-style, remote-first overlay.
//
// Remote model while watching:
//   OK          -> play/pause (flash icon), or activate focused control
//   Left/Right  -> scrub (accelerates with repeated presses), commits after a beat
//   Up/Down     -> reveal the control overlay (progress bar + button row)
//   Back        -> hide overlay; if hidden, stop playback and return
//   Media keys  -> play/pause/stop/seek from anywhere
//
// Cast & more (movies and episodes, when it is on in Settings): the billed
// cast shows for a few seconds when a title starts and while it is paused by
// hand, and a button in the control row opens a panel on the left with the
// cast, trivia, music and crew. Playback carries on underneath all of it.
//
// Skip (when it is on in Settings): while an intro, a recap or the end credits
// play, a Skip button shows; OK skips while it is new, see skipbutton.js.

import { Nav } from './nav.js';
import { Storage } from './storage.js';
import { el, toast, formatTime, pickerModal, hasOpenModal, closeAllModals } from './ui.js';
import { getSubtitles } from './addons.js';
import {
  MpvVideo, nativeMpvAvailable, applyAudioOutput, applyHdrMode, applyDolbyVisionMode, applyDolbyVisionDelay, pauseBurstsSupported, trackLabel, audioTrackDetails, audioOutputSummary,
} from './mpv-video.js';
import { iconSvg } from './icons.js';
import { createStatsPanel } from './stats.js';
import { estimateCatchUp, hopeless, slowSource, RateMeter, streamBitrate, fmt } from './catchup.js';
import { publishState, setCommandHandler, IDLE_STATE } from './homeassistant.js';
import { episodeFields } from './bridge-protocol.js';
import { cachedMeta } from './art.js';
import { castOptions, castFromMeta, mergeCast } from './castinfo.js';
import { loadCastExtras, loadProfile, hasProfile } from './castprovider.js';
import { createCastPreview, createCastPanel } from './castpanel.js';
import { createSkip } from './skipbutton.js';
import { pictureActive } from './picture.js';

const SEEK_COMMIT_MS = 650;
// The next episode after a film that has the display to itself: how long before the end it is
// prepared, and how long the button waits for that when it was not.
const NEXT_AHEAD_S = 120;
const NEXT_WAIT_MS = 10000;
const AUTOHIDE_MS = 5000;
const HA_INTERVAL_MS = 15000;
const WATCH_MS = 2000;        // catch-up watchdog poll
const WATCH_MIN_SAMPLES = 5;  // ~10 s of download speed before judging

let session = null; // active playback session or null
let statsWanted = false; // "Stats for nerds" stays on across videos until turned off

export function isPlayerOpen() {
  return !!session;
}

// ctx: { url, meta, videoId, videoLabel, streamTitle, source, resumeTime, nextVideo,
//        onNext, onSwitchStream(time, hint, slowUrl), onFail(), continued }
// continued: the same viewing carried on from another stream (a source
// switch), so what greets a new title is not shown again.
// slowUrl: the stream to steer away from, when it was slow at its source.
// onFail replaces the error message when the stream never starts.
export function openPlayer(ctx) {
  if (session) closePlayer();
  // The player owns the screen: no dialog may stay drawn over the video
  // (with mpv the page is see-through) or keep catching remote keys.
  closeAllModals();
  const root = document.getElementById('player-root');
  root.innerHTML = '';
  root.classList.remove('hidden');
  root.classList.add('loading');

  // The app plays through the native shell's embedded libmpv (all codecs,
  // real track switching, passthrough). In a plain browser (the UI tests)
  // there is no shell, so the HTML5 <video> element stands in.
  const video = nativeMpvAvailable() ? new MpvVideo() : el('video', { autoplay: '', preload: 'auto' });
  if (!video.isNative) video.crossOrigin = 'anonymous';

  // ---- overlay DOM ----
  const title = ctx.meta?.name || 'Playing';
  const sub = [ctx.videoLabel, ctx.streamTitle].filter(Boolean).join('  ·  ');
  const seekPreview = el('div', { class: 'seek-preview' });
  const played = el('div', { class: 'played' });
  const buffered = el('div', { class: 'buffered' });
  const thumb = el('div', { class: 'thumb' });
  const seekBar = el('div', { class: 'focusable seek-bar' }, buffered, played, thumb);
  const timeNow = el('div', { class: 'seek-time', text: '0:00' });
  const timeTotal = el('div', { class: 'seek-time', text: '--:--' });
  const buttons = el('div', { class: 'player-buttons' });
  const flash = el('div', { class: 'player-flash' });
  const overlay = el(
    'div',
    { class: 'player-overlay' },
    el('div', { class: 'player-top' },
      el('div', { class: 'pl-title', text: title }),
      sub ? el('div', { class: 'pl-sub', text: sub }) : null),
    el('div', { class: 'player-bottom' },
      seekPreview,
      el('div', { class: 'seek-line' }, timeNow, seekBar, timeTotal),
      buttons),
    flash,
    el('div', { class: 'player-loading' })
  );
  const stats = createStatsPanel(video);
  root.append(video.element || video, overlay, stats.element);

  const s = (session = {
    ctx, root, video, seekBar, buttons, stats,
    mode: 'hidden',            // hidden | seek | controls
    pendingSeek: null,         // target seconds while scrubbing
    seekStreak: 0,
    lastSeekPress: 0,
    seekCommitTimer: null,
    autohideTimer: null,
    saveTimer: null,
    addonSubs: [],
    subTrackEl: null,
    activeSubId: 'off',
    speed: 1,
    prevFocus: document.activeElement,
    scoped: false,
    next: null,                // the next episode, being prepared or ready
    goingOn: false,            // on the way to it
    abort: new AbortController(),
  });

  // ---- control buttons ----
  function button(icon, label, onClick, attrs = {}) {
    const ic = el('div', { class: 'icon' });
    ic.innerHTML = iconSvg(icon);
    const b = el('button', { class: 'focusable player-btn', ...attrs },
      ic,
      el('div', { class: 'label', text: label }));
    b.addEventListener('click', onClick);
    buttons.append(b);
    return b;
  }
  const playBtn = button('pause', 'Pause', () => togglePlay(), { 'data-nav-default': '' });
  s.playBtn = playBtn;
  // A film that has the display to itself: the next stream is found and looked into ahead of
  // time. When it is Dolby Vision too it follows right away; with anything else, or without an
  // answer, the display goes back first and the next episode starts as it always does.
  const prepareNext = () => (s.next ??= (async () => {
    if (!ctx.findNext || Storage.getSettings().dolbyVision === 'off') return null;
    const { found, url } = await ctx.findNext(ctx.nextVideo, s.abort.signal);
    return { found, keepDisplay: !!url && await video.prepareNext(url) };
  })().catch(() => null));
  const goNext = ctx.nextVideo && ctx.onNext ? async () => {
    let ready = null;
    if (video.ownsDisplay) {
      if (s.goingOn) return;
      s.goingOn = true;
      ready = await Promise.race([prepareNext(), new Promise((resolve) => setTimeout(resolve, NEXT_WAIT_MS))]);
      if (session !== s) return;
    }
    closePlayer({ keepDisplay: !!ready?.keepDisplay && video.ownsDisplay });
    ctx.onNext(ctx.nextVideo, ready?.found);
  } : null;
  const nextIsNear = () => goNext && video.ownsDisplay && video.duration > 0
    && video.currentTime >= Math.min(video.duration - NEXT_AHEAD_S, s.skip?.creditsStart() ?? Infinity);
  // Hidden unless an intro, a recap or the credits are playing.
  const skipBtn = button('forward', 'Skip', () => s.skip?.activate(), { class: 'focusable player-btn hidden', 'data-skip': '' });
  button('subtitles', 'Subtitles', () => subtitleMenu());
  button('audio', 'Audio', () => audioMenu());
  button('speed', 'Speed', () => speedMenu());
  // Hidden until there is something to show; it never appears when the
  // feature is off.
  const castBtn = button('people', 'Cast & more', () => s.cast.openPanel(), { class: 'focusable player-btn hidden' });
  button('info', 'Stats', () => toggleStats());
  if (goNext) button('next', 'Next episode', goNext);

  // ---- Skip intro / recap / credits ----
  const skipSettings = Storage.getSettings();
  if (skipSettings.skipEnabled && ctx.meta) {
    s.skip = createSkip({
      root, video, ctx, settings: skipSettings, rowButton: skipBtn, focusFallback: playBtn, onNext: goNext,
      beforeSkip: () => cancelScrub(),
      leanBack: () => s.mode !== 'controls' && !s.cast?.panelOpen && !hasOpenModal(),
    });
  }

  // ---- media source ----
  if (video.isNative) {
    const settings = Storage.getSettings();
    applyAudioOutput(video.mpv, settings);
    applyHdrMode(settings);
    applyDolbyVisionMode(settings);
    applyDolbyVisionDelay(settings);
    if (settings.passthroughPause === 'bursts') {
      pauseBurstsSupported(video.mpv).then((ok) => { video.pauseBursts = ok; });
    }
  }
  video.src = ctx.url;

  // ---- video events ----
  video.addEventListener('loadedmetadata', () => {
    s.started = true;
    if (ctx.resumeTime && ctx.resumeTime > 5 && (!video.duration || ctx.resumeTime < video.duration - 10)) {
      video.currentTime = ctx.resumeTime;
    }
    applySubtitleSize();
    updateBar();
    s.cast?.loadExtras();
    s.skip?.load();
  });
  video.addEventListener('canplay', () => root.classList.remove('loading'));
  video.addEventListener('waiting', () => root.classList.add('loading'));
  video.addEventListener('playing', () => { root.classList.remove('loading'); refreshPlayButton(); s.cast?.onPlaying(); });
  video.addEventListener('pause', () => { refreshPlayButton(); s.cast?.tick(); });
  video.addEventListener('timeupdate', () => { if (s.pendingSeek === null) updateBar(); s.cast?.tick(); s.skip?.tick(); if (nextIsNear()) prepareNext(); });
  video.addEventListener('ended', () => {
    saveProgress();
    if (goNext) goNext();
    else closePlayer();
  });
  video.addEventListener('error', () => fail('This stream could not be played'));
  // Left with the remote while the film had the display to itself.
  video.addEventListener('closed', () => closePlayer());
  video.addEventListener('notice', (e) => toast(e.detail));

  // Keep the display awake only while playing (main process powerSaveBlocker).
  const notifyPlayback = () => window.shell?.setPlaybackActive?.(!video.paused && !video.ended);
  video.addEventListener('play', notifyPlayback);
  video.addEventListener('pause', notifyPlayback);
  video.addEventListener('ended', notifyPlayback);

  // Home Assistant: what is playing, on every change and every 15 s while
  // playing (HA formats the position; updated_at lets it extrapolate).
  const reportToHa = () => { if (session === s) publishState(haState(s), {content_id: ctx.meta?.id || null, video_id: ctx.videoId || null, ...episodeFields(ctx.meta, ctx.videoId)}); };
  ['loadedmetadata', 'play', 'playing', 'pause', 'seeked'].forEach((type) => video.addEventListener(type, reportToHa));
  s.haTimer = setInterval(() => { if (!video.paused) reportToHa(); }, HA_INTERVAL_MS);
  s.reportToHa = reportToHa;

  // Pause when the app loses focus or is hidden: no decode, no stream
  // download, (almost) no CPU while another app is in front. Playback stays
  // paused on return — press OK to resume.
  // The speakers go with it: a paused player that keeps the audio device
  // (silence, or the Dolby/DTS pause signal on passthrough) leaves the app
  // now in front without sound.
  s.pauseForBackground = () => {
    // The page moves out of its window and back around such a film, which takes the focus twice.
    if (video.ownsDisplay || pictureActive()) return;
    if (!video.paused && !video.ended) {
      video.pause();
      refreshPlayButton();
      // Don't stack the overlay's focus scope on top of an open menu.
      if (!hasOpenModal()) setMode('controls');
    }
    video.releaseAudioForBackground?.();
  };
  // Back in the window with the film paused: the controls stay up, as after any pause.
  video.addEventListener('displaychange', () => {
    // Taken up again, maybe hours later: what was prepared is out of date.
    if (video.ownsDisplay) s.next = null;
    if (!video.ownsDisplay && video.paused && !hasOpenModal()) setMode('controls');
  });
  s.onVisibility = () => { if (document.hidden) s.pauseForBackground(); };
  window.addEventListener('blur', s.pauseForBackground);
  document.addEventListener('visibilitychange', s.onVisibility);
  if (window.shell?.onWindowBlur) window.shell.onWindowBlur(() => { if (session === s) s.pauseForBackground(); });

  function fail(msg) {
    const retry = !s.started && ctx.onFail;
    if (!retry) toast(msg, 'error');
    closePlayer();
    if (retry) ctx.onFail();
  }

  // ---- overlay state machine ----
  function setMode(mode) {
    if (s.mode === 'controls' && mode !== 'controls' && s.scoped) {
      Nav.removeScope(root);
      s.scoped = false;
    }
    // The cast preview belongs to the moment it was shown in.
    s.cast?.hidePreview();
    s.mode = mode;
    root.classList.toggle('show-seek', mode === 'seek');
    root.classList.toggle('show-controls', mode === 'controls');
    if (mode === 'controls' && !s.scoped) {
      Nav.pushScope(root);
      s.scoped = true;
      refreshPlayButton();
      Nav.focus(playBtn);
    }
    s.cast?.placeCaptions();
    s.skip?.tick();
    bumpAutohide();
  }
  s.setMode = setMode;

  s.bumpAutohide = bumpAutohide;
  function bumpAutohide() {
    clearTimeout(s.autohideTimer);
    if (s.mode !== 'hidden') {
      s.autohideTimer = setTimeout(() => {
        if (hasOpenModal() || s.cast?.panelOpen) { bumpAutohide(); return; }
        if (s.pendingSeek !== null) { bumpAutohide(); return; }
        if (video.paused && s.mode === 'controls') { bumpAutohide(); return; } // stay visible while paused
        setMode('hidden');
      }, AUTOHIDE_MS);
    }
  }

  function refreshPlayButton() {
    const paused = video.paused;
    playBtn.querySelector('.icon').innerHTML = iconSvg(paused ? 'play' : 'pause');
    playBtn.querySelector('.label').textContent = paused ? 'Play' : 'Pause';
  }

  // byHand: from the remote in front of the TV, not from Home Assistant.
  function togglePlay({ byHand = true } = {}) {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
    showFlash(video.paused ? 'pause' : 'play');
    refreshPlayButton();
    s.cast?.onToggle(video.paused, byHand);
    bumpAutohide();
  }
  s.togglePlay = togglePlay;

  function toggleStats() {
    statsWanted = stats.toggle();
    s.cast?.placePreview();
    bumpAutohide();
  }
  s.toggleStats = toggleStats;
  if (statsWanted) stats.show(true);

  function showFlash(icon) {
    flash.innerHTML = iconSvg(icon);
    flash.classList.remove('on');
    void flash.offsetWidth; // restart animation
    flash.classList.add('on');
  }

  // ---- seeking ----
  function updateBar(previewTime) {
    const dur = video.duration || 0;
    const t = previewTime !== undefined ? previewTime : video.currentTime;
    const pct = dur > 0 ? Math.min(100, (t / dur) * 100) : 0;
    played.style.width = pct + '%';
    thumb.style.left = pct + '%';
    timeNow.textContent = formatTime(t);
    timeTotal.textContent = dur > 0 ? formatTime(dur) : '--:--';
    try {
      if (video.buffered.length && dur > 0) {
        buffered.style.width = Math.min(100, (video.buffered.end(video.buffered.length - 1) / dur) * 100) + '%';
      }
    } catch { /* ignore */ }
  }

  function scrub(dirSign) {
    const now = Date.now();
    s.seekStreak = now - s.lastSeekPress < 550 ? s.seekStreak + 1 : 0;
    s.lastSeekPress = now;
    const step = s.seekStreak < 4 ? 10 : s.seekStreak < 10 ? 30 : s.seekStreak < 18 ? 60 : 120;
    const base = s.pendingSeek !== null ? s.pendingSeek : video.currentTime;
    const dur = video.duration || Infinity;
    s.pendingSeek = Math.max(0, Math.min(isFinite(dur) ? dur - 1 : base + dirSign * step, base + dirSign * step));
    if (s.mode === 'hidden') setMode('seek');
    seekPreview.innerHTML = iconSvg(dirSign > 0 ? 'forward' : 'rewind');
    seekPreview.append(formatTime(s.pendingSeek));
    updateBar(s.pendingSeek);
    bumpAutohide();
    clearTimeout(s.seekCommitTimer);
    s.seekCommitTimer = setTimeout(commitSeek, SEEK_COMMIT_MS);
  }
  s.scrub = scrub;

  function commitSeek() {
    if (s.pendingSeek === null) return;
    video.currentTime = s.pendingSeek;
    s.pendingSeek = null;
    s.reportToHa();
    s.seekStreak = 0;
    seekPreview.textContent = '';
    if (s.mode === 'seek') {
      // let the seek bar linger a moment, then hide
      setTimeout(() => { if (s.mode === 'seek' && s.pendingSeek === null) setMode('hidden'); }, 900);
    }
  }
  // Drops a scrub that has not been applied yet: what replaces it (a skip)
  // must not be undone when the scrub's timer runs out.
  function cancelScrub() {
    if (s.pendingSeek === null) return;
    clearTimeout(s.seekCommitTimer);
    s.pendingSeek = null;
    s.seekStreak = 0;
    seekPreview.textContent = '';
    if (s.mode === 'seek') setMode('hidden');
  }
  seekBar.addEventListener('click', () => togglePlay());

  // ---- menus ----
  async function subtitleMenu() {
    s.cast?.hidePreview();
    if (video.isNative) { await nativeSubtitleMenu(); bumpAutohide(); return; }
    const options = [{ label: 'Off', value: 'off' }];
    for (let i = 0; i < video.textTracks.length; i++) {
      const tt = video.textTracks[i];
      if (s.subTrackEl && s.subTrackEl.track === tt) continue; // our own addon track, listed below
      options.push({ label: `${tt.label || tt.language || 'Track ' + (i + 1)} (embedded)`, value: `embedded:${i}` });
    }
    s.addonSubs.forEach((sub, i) => {
      options.push({ label: `${(sub.lang || '?').toUpperCase()} — ${sub.addonName}`, value: `addon:${i}`, sub: sub.id });
    });
    if (options.length === 1) options.push({ label: 'No subtitles found', value: 'off' });
    const chosen = await pickerModal('Subtitles', options, { selectedValue: s.activeSubId });
    if (chosen !== null) await selectSubtitle(chosen);
    bumpAutohide();
  }

  async function selectSubtitle(value) {
    // turn everything off first
    for (let i = 0; i < video.textTracks.length; i++) video.textTracks[i].mode = 'disabled';
    s.activeSubId = value;
    if (value === 'off') return;
    if (value.startsWith('embedded:')) {
      const idx = Number(value.split(':')[1]);
      if (video.textTracks[idx]) video.textTracks[idx].mode = 'showing';
      return;
    }
    if (value.startsWith('addon:')) {
      const sub = s.addonSubs[Number(value.split(':')[1])];
      try {
        const vtt = await loadSubtitleAsVtt(sub.url);
        if (s.subTrackEl) s.subTrackEl.remove();
        const blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
        s.subTrackEl = el('track', { kind: 'subtitles', label: sub.lang || 'sub', srclang: sub.lang || '' });
        s.subTrackEl.src = blobUrl;
        s.subTrackEl.addEventListener('load', () => s.cast?.placeCaptions());
        video.append(s.subTrackEl);
        s.subTrackEl.track.mode = 'showing';
      } catch (e) {
        console.error(e);
        toast('Could not load that subtitle', 'error');
        s.activeSubId = 'off';
      }
    }
  }

  // mpv: embedded and addon subtitles are all mpv tracks; addon files are
  // fetched by mpv itself (sub-add) and rendered with full ASS styling.
  async function nativeSubtitleMenu() {
    const tracks = video.subtitleTracks();
    const options = [{ label: 'Off', value: 'off' }];
    tracks.filter((t) => !t.external).forEach((t) => {
      options.push({ label: `${trackLabel(t)} (embedded)`, value: `track:${t.id}` });
    });
    s.addonSubs.forEach((sub, i) => {
      options.push({ label: `${(sub.lang || '?').toUpperCase()} — ${sub.addonName}`, value: `addon:${i}` });
    });
    if (options.length === 1) options.push({ label: 'No subtitles found', value: 'off' });
    let selected = 'off';
    const current = tracks.find((t) => t.selected);
    if (current) {
      const addonIdx = s.addonSubs.findIndex((sub) => sub.url === current['external-filename']);
      selected = current.external && addonIdx >= 0 ? `addon:${addonIdx}` : `track:${current.id}`;
    }
    const chosen = await pickerModal('Subtitles', options, { selectedValue: selected });
    if (chosen === null) return;
    if (chosen === 'off') video.selectSubtitle(null);
    else if (chosen.startsWith('track:')) video.selectSubtitle(Number(chosen.split(':')[1]));
    else if (chosen.startsWith('addon:')) {
      const sub = s.addonSubs[Number(chosen.split(':')[1])];
      video.addSubtitle(sub.url, `${(sub.lang || '?').toUpperCase()} — ${sub.addonName}`, sub.lang);
    }
  }

  async function nativeAudioMenu() {
    const tracks = video.audioTracks();
    const output = audioOutputSummary(video);
    if (!tracks.length) {
      await pickerModal('Audio track', [{ label: 'No audio track', sub: output, value: 0 }], { selectedValue: 0 });
      return;
    }
    const current = tracks.find((t) => t.selected);
    // mpv deselects audio when no device opens; still show why on a track.
    const outputOn = current || tracks[0];
    const options = tracks.map((t) => ({
      label: trackLabel(t),
      // The selected track also shows what actually reaches the TV/soundbar.
      sub: [audioTrackDetails(t), t === outputOn ? output : ''].filter(Boolean).join('  ·  '),
      value: t.id,
    }));
    const chosen = await pickerModal('Audio track', options, { selectedValue: current?.id });
    if (chosen !== null) video.selectAudio(chosen);
  }

  async function audioMenu() {
    s.cast?.hidePreview();
    if (video.isNative) { await nativeAudioMenu(); bumpAutohide(); return; }
    const options = [];
    if (video.audioTracks && video.audioTracks.length > 1) {
      for (let i = 0; i < video.audioTracks.length; i++) {
        const t = video.audioTracks[i];
        options.push({ label: t.label || t.language || `Track ${i + 1}`, value: i });
      }
      let current = 0;
      for (let i = 0; i < video.audioTracks.length; i++) if (video.audioTracks[i].enabled) current = i;
      const chosen = await pickerModal('Audio track', options, { selectedValue: current });
      if (chosen !== null) {
        for (let i = 0; i < video.audioTracks.length; i++) video.audioTracks[i].enabled = i === chosen;
      }
    } else {
      await pickerModal('Audio track', [{ label: 'Default (no alternate tracks available)', value: 0 }], { selectedValue: 0 });
    }
    bumpAutohide();
  }

  async function speedMenu() {
    if (video.ownsDisplay) { toast('Playback speed cannot be changed in Dolby Vision.'); bumpAutohide(); return; }
    s.cast?.hidePreview();
    const speeds = [0.75, 1, 1.25, 1.5, 2];
    const chosen = await pickerModal('Playback speed', speeds.map((v) => ({ label: v === 1 ? 'Normal' : `${v}×`, value: v })), { selectedValue: s.speed });
    if (chosen !== null) {
      s.speed = chosen;
      video.playbackRate = chosen;
    }
    bumpAutohide();
  }

  function applySubtitleSize() {
    const size = Storage.getSettings().subtitleSize;
    document.documentElement.style.setProperty('--cue-size', size + '%');
    if (video.isNative) video.setSubtitleScale(size / 100);
  }

  // ---- addon subtitles (background fetch) ----
  if (ctx.meta) {
    getSubtitles(ctx.meta.type, ctx.videoId || ctx.meta.id).then((subs) => {
      s.addonSubs = dedupeSubs(subs).slice(0, 40);
    }).catch(() => {});
  }

  // ---- progress persistence ----
  function saveProgress() {
    if (!ctx.meta || !video.duration) return;
    Storage.saveProgress({
      type: ctx.meta.type,
      id: ctx.meta.id,
      name: ctx.meta.name,
      poster: ctx.meta.poster,
      videoId: ctx.videoId || null,
      videoLabel: ctx.videoLabel || null,
      nextVideoId: ctx.nextVideo?.id || null,
      genres: Array.isArray(ctx.meta.genres) ? ctx.meta.genres : undefined,
      time: video.currentTime,
      duration: video.duration,
      source: ctx.source || null,
    });
    // The record above is per title; this one keeps every episode's own bar.
    Storage.saveWatched({
      type: ctx.meta.type,
      id: ctx.meta.id,
      videoId: ctx.videoId || null,
      time: video.currentTime,
      duration: video.duration,
      creditsStart: s.skip?.creditsStart(),
    });
  }
  s.saveProgress = saveProgress;
  s.saveTimer = setInterval(saveProgress, 5000);

  // ---- Home Assistant commands: the same actions as the remote ----
  setCommandHandler((cmd) => {
    if (session !== s) return false;
    if (cmd.action === 'stop') { closePlayer(); return; }
    if (cmd.action === 'seek' || cmd.action === 'seek_absolute') {
      if (cmd.action === 'seek_absolute' && !(Number.isFinite(video.duration) && video.duration > 0)) return false;
      const dur = video.duration || Infinity;
      video.currentTime = Math.max(0, Math.min(isFinite(dur) ? dur - 1 : Infinity, cmd.action === 'seek_absolute' ? cmd.position : video.currentTime + cmd.by));
      updateBar();
      reportToHa();
      return;
    }
    if (cmd.action === 'pause' && cmd.releaseAudio) {
      if (!video.paused) togglePlay({ byHand: false });
      return video.releaseAudio?.();
    }
    const wantPaused = cmd.action === 'pause' ? true : cmd.action === 'play' ? false : !video.paused;
    if (wantPaused !== video.paused) togglePlay({ byHand: false });
  });

  // ---- catch-up watchdog: a stream that arrives too slowly to play ----
  // Once it has stalled, measure the download speed against the stream's
  // bitrate; if no reasonable wait would let it play through, offer once to
  // pick another stream: any other when this one is slow at its source (the
  // connection has done better), a smaller one when the connection is.
  if (video.isNative && video.mpv.getMany) {
    const meter = new RateMeter(15);
    let offered = false;
    let stalledPolls = 0;
    s.watchTimer = setInterval(async () => {
      if (offered || session !== s || video.paused || hasOpenModal()) return;
      const p = await video.mpv.getMany(['demuxer-cache-state', 'paused-for-cache', 'file-size', 'duration',
        'time-pos', 'video-bitrate', 'audio-bitrate', 'demuxer-max-bytes']).catch(() => ({}));
      if (session !== s) return;
      const cache = p['demuxer-cache-state'] || {};
      meter.add(cache);
      const bestBps = Storage.connectionRate();
      if (meter.count >= WATCH_MIN_SAMPLES) Storage.noteConnectionRate(meter.bps);
      stalledPolls = p['paused-for-cache'] ? stalledPolls + 1 : 0;
      const struggling = stalledPolls >= 2 || (video.stalls?.count || 0) >= 2;
      if (!struggling || meter.count < WATCH_MIN_SAMPLES) return;
      const est = estimateCatchUp({
        rateBps: meter.bps, bitrateBps: streamBitrate(p),
        remainingS: (p.duration || 0) - (p['time-pos'] || 0), durationS: p.duration,
        bufferedS: cache['cache-duration'] || 0, cacheBytes: p['demuxer-max-bytes'],
      });
      if (!hopeless(est)) return;
      offered = true;
      const rates = { rateBps: meter.bps, bitrateBps: streamBitrate(p), bestBps };
      if (slowSource(rates)) offerAnotherStream(rates);
      else offerSmallerStream(est, rates.rateBps, rates.bitrateBps);
    }, WATCH_MS);
  }

  const mbps = (b) => `${(b / 1e6).toFixed(1)} Mbps`;

  // The stream's source is the slow part: a smaller file from the same place
  // would crawl as well, so the advice is another stream, and which to avoid.
  async function offerAnotherStream({ rateBps, bitrateBps, bestBps }) {
    s.cast?.hidePreview();
    const why = (rateBps > 0 ? `It arrives at ${mbps(rateBps)} and needs ${mbps(bitrateBps)}.` : 'No data is arriving from it.')
      + ` Your connection has reached ${mbps(bestBps)}, so it is the stream's source that is slow.`;
    const choice = await pickerModal('This stream is slow', [
      { label: 'Pick another stream', sub: why, value: 'switch' },
      { label: 'Keep watching', sub: 'Stalls will continue', value: 'keep' },
    ], { selectedValue: 'switch' });
    if (choice === 'switch' && session === s && ctx.onSwitchStream) {
      const time = video.currentTime;
      closePlayer();
      ctx.onSwitchStream(time, 'That stream was slow at its source, not because of your connection. Pick another one.', ctx.url);
    }
    bumpAutohide();
  }

  async function offerSmallerStream(est, rateBps, bitrateBps) {
    s.cast?.hidePreview();
    const gb = est.maxBytes > 0 ? ` — pick one under about ${(est.maxBytes / 1e9).toFixed(1)} GB` : '';
    const why = !isFinite(est.waitS) ? 'No data is arriving from this stream.'
      : `Your connection gives ${mbps(rateBps)}; this stream needs ${mbps(bitrateBps)}.`
        + (est.fits ? ` It would play through only after ${fmt(est.waitS)} of buffering.` : ' It will keep stopping to buffer however long you wait.');
    const choice = await pickerModal('This stream is too big for your connection', [
      { label: 'Find a smaller stream', sub: why + (ctx.onSwitchStream ? gb : ''), value: 'switch' },
      { label: 'Keep watching', sub: 'Stalls will continue', value: 'keep' },
    ], { selectedValue: 'switch' });
    if (choice === 'switch' && session === s && ctx.onSwitchStream) {
      const time = video.currentTime;
      const hint = est.maxBytes > 0 ? `Your connection plays files up to about ${(est.maxBytes / 1e9).toFixed(1)} GB (${mbps(rateBps * 0.9)}) without stopping` : '';
      closePlayer();
      ctx.onSwitchStream(time, hint);
    }
    bumpAutohide();
  }

  // ---- Cast & more ----
  const castOpts = ctx.meta ? castOptions(Storage.getSettings(), ctx.meta.type) : null;
  if (castOpts) {
    const preview = createCastPreview({ side: castOpts.side });
    const panel = createCastPanel({
      title,
      subtitle: ctx.videoLabel || '',
      tabs: castOpts.tabs,
      hasProfile: (person) => hasProfile(person, { tmdbKey: castOpts.tmdbKey, proxy: castOpts.proxy }),
      loadProfile: (person, signal) => loadProfile(person, { meta: ctx.meta, tmdbKey: castOpts.tmdbKey, proxy: castOpts.proxy, signal }),
      onClose: () => c.closePanel(),
    });
    // Under the title and the control bar, which its dark backing would dim.
    overlay.prepend(preview.element);
    root.append(panel.element);
    const abort = new AbortController();
    let base = castFromMeta(ctx.meta, ctx.videoId);
    let extras = null;
    let playAt = null;      // when this session first really played
    let greeted = false;    // the start preview had its one chance
    let previewTimer = null;

    const c = (s.cast = {
      panelOpen: false,
      // What is known so far, to the preview, the panel and the button.
      refresh() {
        const info = extras?.cast ? mergeCast(base, extras.cast) : base;
        preview.setInfo(info);
        panel.setInfo(info);
        if (extras) panel.setExtras(extras);
        castBtn.classList.toggle('hidden', !panel.availableTabs().length);
        c.greet();
      },
      // Once per session, on its first real `playing` (buffering, seeking
      // and unpausing fire it again). Data that arrives late gets what is
      // left of the time, not a fresh turn.
      onPlaying() {
        if (playAt !== null || !s.started || video.paused) return;
        playAt = performance.now();
        c.greet();
      },
      greet() {
        if (greeted || playAt === null || !preview.hasPeople()) return;
        greeted = true;
        const left = castOpts.ms - (performance.now() - playAt);
        const live = !(isFinite(video.duration) && video.duration > 0);
        if (!castOpts.onStart || ctx.continued || live || left <= 0) return;
        if (s.mode !== 'hidden' || video.paused || hasOpenModal()) return;
        c.showPreview(true);
        previewTimer = setTimeout(c.hidePreview, left);
      },
      showPreview(hint) {
        clearTimeout(previewTimer);
        c.placePreview();
        preview.show({ hint });
        root.classList.add('show-cast-preview');
      },
      hidePreview() {
        clearTimeout(previewTimer);
        preview.hide();
        root.classList.remove('show-cast-preview');
      },
      // Stats sits top-right: a preview set to the right moves out of its way.
      placePreview() {
        preview.element.classList.toggle('right', castOpts.side === 'right' && !stats.shown);
      },
      // Paused by hand: the cast comes with the controls, Play focused, and
      // stays until playback resumes. Controls that were already open keep
      // their focus.
      onToggle(paused, byHand) {
        c.tick();
        if (!paused) { c.hidePreview(); return; }
        if (!byHand || !castOpts.onPause || !preview.hasPeople() || c.panelOpen || hasOpenModal()) return;
        if (s.mode !== 'controls') setMode('controls');
        c.showPreview(false);
      },
      openPanel() {
        c.hidePreview();
        c.panelOpen = true;
        root.classList.add('show-cast-panel');
        const first = panel.open();
        Nav.pushScope(panel.element);
        Nav.focus(first);
        c.tick();
        c.placeCaptions();
      },
      closePanel() {
        c.panelOpen = false;
        panel.close();
        Nav.removeScope(panel.element);
        root.classList.remove('show-cast-panel');
        Nav.focus(castBtn);
        c.placeCaptions();
        bumpAutohide();
      },
      // Back: out of an actor's profile first, then out of the panel.
      back() { if (!panel.back()) c.closePanel(); },
      // The playback clock drives the panel's status and the music cue;
      // nothing here asks the network for anything.
      tick() { if (c.panelOpen) panel.tick(video.currentTime, video.paused, video.duration); },
      // Captions keep clear of what is drawn: above the control bar, and
      // beside the panel.
      placeCaptions() {
        const place = { raise: s.mode !== 'hidden' && !c.panelOpen, aside: c.panelOpen };
        if (video.isNative) video.setSubtitleLayout(place);
        else placeCues(video, place);
      },
      // Photos, roles, trivia and music: asked for once the file has loaded
      // (the music cues are matched against its length).
      async loadExtras() {
        const got = await loadCastExtras({
          meta: ctx.meta, videoId: ctx.videoId, duration: video.duration,
          tmdbKey: castOpts.tmdbKey, proxy: castOpts.proxy, tabs: castOpts.tabs, signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        extras = got;
        c.refresh();
      },
      destroy() {
        abort.abort();
        clearTimeout(previewTimer);
        if (c.panelOpen) Nav.removeScope(panel.element);
        panel.destroy();
        if (video.isNative) video.setSubtitleLayout({ raise: false, aside: false });
      },
    });
    c.refresh();
    // A title opened from a bare library entry: its full meta has the cast.
    if (!base.people.length) {
      cachedMeta(ctx.meta.type, ctx.meta.id).then((full) => {
        if (abort.signal.aborted || !full) return;
        base = castFromMeta(full, ctx.videoId);
        c.refresh();
      });
    }
  }

  // ---- keys ----
  s.keyHandler = makeKeyHandler(s);
  Nav.pushKeyHandler(s.keyHandler);
  setMode('hidden');
  video.play().catch(() => {});
  reportToHa();
}

// The player's state as Home Assistant sees it.
function haState(s) {
  const { ctx, video } = s;
  const meta = ctx.meta || {};
  const duration = isFinite(video.duration) && video.duration > 0 ? video.duration : null;
  const position = Math.max(0, video.currentTime || 0);
  const poster = /^https?:\/\//i.test(meta.poster || '') ? meta.poster : null;
  return {
    state: video.paused || video.ended ? 'paused' : 'playing',
    title: meta.name || null,
    type: meta.type || null,
    episode: ctx.videoLabel || null,
    position,
    duration,
    progress: duration ? Math.min(100, (position / duration) * 100) : null,
    poster,
    imdb_id: meta.imdb_id || /^tt\d+/.exec(meta.id || '')?.[0] || null,
  };
}

function dedupeSubs(subs) {
  const seen = new Set();
  return subs.filter((s) => {
    const k = s.url;
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function makeKeyHandler(s) {
  return (e) => {
    if (!session) return false;
    const k = e.key;
    // Held OK auto-repeats on remotes; it must not machine-gun pause/play.
    // Nor may a held Back hide the controls and then leave the player.
    if (e.repeat && (Nav.isEnterKey(k) || Nav.isBackKey(k))) return true;

    // Media keys work regardless of overlay/modal state.
    if (k === 'MediaPlayPause' || k === 'MediaPlay' || k === 'MediaPause') { s.togglePlay(); return true; }
    if (k === 'MediaStop') { closePlayer(); return true; }
    if (k === 'MediaFastForward' || k === 'MediaTrackNext') { s.scrub(1); return true; }
    if (k === 'MediaRewind' || k === 'MediaTrackPrevious') { s.scrub(-1); return true; }
    if (k === 'Info' || k === 'i' || k === 'I') { s.toggleStats(); return true; }

    // A modal (subtitle picker etc.) is open above us: let Nav drive it.
    if (hasOpenModal()) return false;

    // Cast & more is open: Back unwinds it a layer at a time, and Nav moves
    // within it (the panel is the top scope).
    if (s.cast?.panelOpen) {
      if (Nav.isBackKey(k)) { s.cast.back(); return true; }
      return false;
    }

    if (s.mode === 'hidden' || s.mode === 'seek') {
      if (k === 'ArrowLeft') { s.scrub(-1); return true; }
      if (k === 'ArrowRight') { s.scrub(1); return true; }
      if (k === 'ArrowUp' || k === 'ArrowDown') { s.setMode('controls'); return true; }
      // A Skip button that just appeared takes OK, and Back puts it away.
      if (s.skip?.holdsOk && Nav.isEnterKey(k)) { s.skip.activate(); return true; }
      if (s.skip?.holdsOk && Nav.isBackKey(k)) { s.skip.dismiss(); return true; }
      if (Nav.isEnterKey(k)) { s.togglePlay(); return true; }
      if (Nav.isBackKey(k)) {
        if (s.mode === 'seek') { s.setMode('hidden'); return true; }
        closePlayer();
        return true;
      }
      return true; // swallow everything else while lean-back
    }

    // controls mode
    if (Nav.isBackKey(k)) { s.setMode('hidden'); return true; }
    if (document.activeElement === s.seekBar) {
      if (k === 'ArrowLeft') { s.scrub(-1); return true; }
      if (k === 'ArrowRight') { s.scrub(1); return true; }
    }
    // otherwise let Nav move focus between overlay controls
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(k) || Nav.isEnterKey(k)) {
      s.bumpAutohide();
      return false; // Nav handles the movement/activation
    }
    return true;
  };
}

// keepDisplay: the next episode follows without the display going back to the desktop.
export function closePlayer({ keepDisplay = false } = {}) {
  const s = session;
  if (!s) return;
  session = null;
  try { s.saveProgress(); } catch { /* ignore */ }
  clearInterval(s.saveTimer);
  clearInterval(s.haTimer);
  clearInterval(s.watchTimer);
  s.stats.destroy();
  s.abort.abort();
  setCommandHandler(null);
  publishState(IDLE_STATE);
  clearTimeout(s.autohideTimer);
  clearTimeout(s.seekCommitTimer);
  s.cast?.destroy();
  s.skip?.destroy();
  Nav.popKeyHandler(s.keyHandler);
  // By name: a dialog left open above the player would be the top scope.
  if (s.scoped) Nav.removeScope(s.root);
  window.removeEventListener('blur', s.pauseForBackground);
  document.removeEventListener('visibilitychange', s.onVisibility);
  window.shell?.setPlaybackActive?.(false);
  if (s.video.isNative) {
    s.video.destroy({ keepDisplay });
  } else {
    s.video.pause();
    s.video.removeAttribute('src');
    try { s.video.load(); } catch { /* ignore */ }
  }
  s.root.innerHTML = '';
  s.root.classList.add('hidden');
  s.root.classList.remove('show-seek', 'show-controls', 'show-cast-preview', 'show-cast-panel', 'loading');
  if (s.prevFocus && s.prevFocus.isConnected) Nav.focus(s.prevFocus);
  document.dispatchEvent(new CustomEvent('player:closed'));
}

// HTML5 captions, placed through the cues themselves: raised above the
// control bar (`raise`) or centred in the picture left beside the Cast & more
// panel (`aside`). A cue's own placement is kept and put back afterwards.
function placeCues(video, { raise, aside }) {
  for (const track of video.textTracks) {
    for (const cue of track.cues || []) {
      cue.home ??= { snapToLines: cue.snapToLines, line: cue.line, position: cue.position, size: cue.size };
      cue.snapToLines = raise ? false : cue.home.snapToLines;
      cue.line = raise ? 66 : cue.home.line;
      // Past the panel and the fade of its backing, which reaches mid-screen.
      cue.position = aside ? 74 : cue.home.position;
      cue.size = aside ? 48 : cue.home.size;
    }
  }
}

// Fetch an addon subtitle (usually .srt) and return WebVTT text.
async function loadSubtitleAsVtt(url) {
  let text;
  if (window.shell?.proxyFetch) {
    const res = await window.shell.proxyFetch(url);
    if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
    text = res.body;
  } else {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
    text = await res.text();
  }
  return srtToVtt(text);
}

export function srtToVtt(input) {
  const t = input.replace(/^\uFEFF/, '').trim();
  if (/^WEBVTT/.test(t)) return t;
  const body = t
    .replace(/\r+/g, '')
    // 00:00:01,000 --> 00:00:02,500  =>  00:00:01.000 --> 00:00:02.500
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return 'WEBVTT\n\n' + body;
}
