// Stream selection flow: fetch streams for a (meta, video), show a picker,
// open the player. Also powers "Next episode" (binge groups auto-pick the
// matching stream from the same addon).

import { el, toast, openModal } from './ui.js';
import { Nav } from './nav.js';
import { getStreams, resolveStreamUrl, streamUnplayableReason } from './addons.js';
import { openPlayer } from './player.js';
import { listedVideos } from './art.js';

function videoLabel(video) {
  if (!video) return null;
  if (video.season !== undefined && (video.episode !== undefined || video.number !== undefined)) {
    const ep = video.episode !== undefined ? video.episode : video.number;
    return `S${String(video.season).padStart(2, '0')}E${String(ep).padStart(2, '0')}${video.title || video.name ? ' — ' + (video.title || video.name) : ''}`;
  }
  return video.title || video.name || video.id;
}

function nextVideoOf(meta, video) {
  if (!meta?.videos || !video) return null;
  // Placeholder seasons are not something to continue into.
  const videos = listedVideos(meta);
  const idx = videos.findIndex((v) => v.id === video.id);
  if (idx < 0 || idx + 1 >= videos.length) return null;
  return videos[idx + 1];
}

function streamLabel(addon, stream) {
  const name = stream.name || addon.manifest.name;
  const desc = stream.description || stream.title || '';
  return { name, desc };
}

// Only one search/pick at a time. Pressing OK again while streams are still
// loading (AIOStreams can take many seconds) must not start a second search
// whose dialogs would later pop up over the video.
let activeFlow = null;

// The stream of the same kind as the one before (binge groups), if there is one.
const bingeMatch = (streams, group) => streams.find(({ stream }) =>
  stream.behaviorHints?.bingeGroup && stream.behaviorHints.bingeGroup === group && resolveStreamUrl(stream));

// Entry point. meta required; video required for series (null for movies).
// slowUrl: a stream that was just too slow to watch; the list marks it.
// continued: the viewer is switching streams mid-title, not starting it.
// found: what getStreams answered for this video a moment ago.
export async function playFlow(meta, video, { resumeTime, preferBinge, hint, slowUrl, continued, found } = {}) {
  if (activeFlow) return {status: 'busy'};
  const flow = (activeFlow = { cancelled: false, ctrl: new AbortController() });
  const finish = () => { if (activeFlow === flow) activeFlow = null; };
  const cancel = () => { flow.cancelled = true; flow.ctrl.abort(); finish(); };

  const targetId = video ? video.id : meta.id;
  let result = found;
  if (!result) {
    const loading = openLoadingModal('Finding streams…', cancel);
    try {
      result = await getStreams(meta.type, targetId, { signal: flow.ctrl.signal });
    } catch (e) {
      if (flow.cancelled) return;
      loading.close();
      finish();
      toast('Could not fetch streams: ' + e.message, 'error');
      return {status: 'stream_error'};
    }
    if (flow.cancelled) return; // user backed out while we were waiting
    loading.close();
  }
  const { streams, errors } = result;
  errors.forEach(({ addon }) => toast(`${addon.manifest.name}: stream request failed`, 'error'));

  if (!streams.length) {
    finish();
    toast('No streams found. Install a streams addon (e.g. AIOStreams) in Add-ons.', 'error', 6000);
    return {status: 'no_streams'};
  }

  // Binge continue: if we know the previous stream's bingeGroup, auto-pick.
  if (preferBinge) {
    const match = bingeMatch(streams, preferBinge);
    if (match) {
      finish();
      startPlayback(meta, video, match, { resumeTime });
      return {status: 'playing_requested'};
    }
  }

  pickStream(meta, video, streams, { resumeTime, hint, slowUrl, continued, onDone: finish });
  return {status: 'stream_selection'};
}

// "Finding streams…": focus moves into the dialog itself (not a button), so
// extra OK presses while waiting do nothing instead of re-activating the Play
// button behind it. Back cancels; Cancel is one arrow press away.
function openLoadingModal(text, onCancel) {
  const started = Date.now();
  const status = el('span', { text: ` ${text}` });
  const cancelBtn = el('button', { class: 'focusable btn', text: 'Cancel' });
  const modal = el('div', { class: 'modal loading-modal' },
    el('div', { class: 'modal-title' }, el('span', { class: 'spinner-inline' }), status),
    el('div', { class: 'btn-row' }, cancelBtn));
  let userClosed = true;
  const handle = openModal(modal, { onClose: () => { clearInterval(tick); if (userClosed) onCancel(); } });
  cancelBtn.addEventListener('click', () => handle.close());
  modal.setAttribute('tabindex', '-1');
  modal.focus({ preventScroll: true });
  // Slow aggregators: show that we are still waiting, and for how long.
  const tick = setInterval(() => {
    const s = Math.round((Date.now() - started) / 1000);
    if (s >= 3) status.textContent = ` ${text} ${s}s`;
  }, 1000);
  return {
    close() { userClosed = false; handle.close(); },
  };
}

function pickStream(meta, video, streams, { resumeTime, hint, slowUrl, continued, onDone } = {}) {
  const body = el('div', { class: 'modal-body' });
  const label = videoLabel(video);
  const modal = el('div', { class: 'modal', style: 'min-width: 900px' },
    el('div', { class: 'modal-title', text: `Streams — ${meta.name}${label ? ' · ' + label : ''}` }),
    hint ? el('div', { class: 'modal-hint', text: hint }) : null,
    body);
  const handle = openModal(modal, { onClose: () => onDone && onDone() });

  let first = null;
  streams.forEach((entry) => {
    const { addon, stream } = entry;
    const { name, desc } = streamLabel(addon, stream);
    const reason = streamUnplayableReason(stream);
    const slow = !!slowUrl && resolveStreamUrl(stream) === slowUrl;
    const warning = reason || (slow ? 'This one was slow just now' : '');
    const item = el('button', { class: 'focusable list-item' },
      el('div', { class: 'li-title', text: name }),
      el('div', { class: 'li-sub', text: (desc || '') + (warning ? `\n⚠ ${warning}` : '') }));
    // The list opens on the first stream that isn't the slow one.
    if (!slow && !first) first = item;
    item.addEventListener('click', () => {
      if (streamUnplayableReason(stream)) {
        toast(streamUnplayableReason(stream), 'error', 5000);
        return;
      }
      handle.close();
      startPlayback(meta, video, entry, { resumeTime, continued });
    });
    body.append(item);
  });
  if (slowUrl && first) Nav.focus(first);
  else Nav.focusFirst(modal);
}

function startPlayback(meta, video, entry, { resumeTime, continued } = {}) {
  const { addon, stream } = entry;
  const url = resolveStreamUrl(stream);
  if (!url) {
    toast('This stream has no playable URL', 'error');
    return;
  }
  play(meta, video, {
    url,
    title: stream.name || addon.manifest.name,
    bingeGroup: stream.behaviorHints?.bingeGroup || null,
  }, { resumeTime, continued });
}

// source: { url, title, bingeGroup } — what was picked, and what Resume
// plays again (it is saved with the watch progress).
function play(meta, video, source, { resumeTime, onFail, continued } = {}) {
  openPlayer({
    url: source.url,
    meta,
    videoId: video ? video.id : null,
    videoLabel: videoLabel(video),
    streamTitle: source.title,
    source,
    resumeTime,
    nextVideo: nextVideoOf(meta, video),
    onNext: (nextVideo, found) => playFlow(meta, nextVideo, { preferBinge: source.bingeGroup, found }),
    // The search of onNext ahead of time. url: the stream it will pick by itself, if any.
    findNext: source.bingeGroup ? async (nextVideo, signal) => {
      const found = await getStreams(meta.type, nextVideo.id, { signal });
      const match = bingeMatch(found.streams, source.bingeGroup);
      return { found, url: match ? resolveStreamUrl(match.stream) : null };
    } : null,
    onSwitchStream: (time, hint, slowUrl) => playFlow(meta, video, { resumeTime: time, hint, slowUrl, continued: true }),
    onFail,
    continued,
  });
}

// True when Resume would start right away, on the stream used last time.
export function resumesSavedStream(entry) {
  const finished = entry?.duration && entry.time >= entry.duration * 0.95;
  return !!entry?.source?.url && !finished;
}

// Resume, from Continue Watching and the Resume buttons: straight back into
// the stream that was playing, without asking. `pick` shows the stream list
// instead; so does a saved stream that no longer plays (links expire).
export async function resumeFlow(meta, entry, { pick = false } = {}) {
  let video = null;
  if (entry.videoId && meta.videos) {
    video = meta.videos.find((v) => v.id === entry.videoId) || null;
  }
  const finished = entry.duration && entry.time >= entry.duration * 0.95;
  if (finished && video) {
    const next = nextVideoOf(meta, video);
    if (next) return await playFlow(meta, next, { preferBinge: pick ? null : entry.source?.bingeGroup });
  }
  const resumeTime = finished ? 0 : entry.time;
  if (!pick && resumesSavedStream(entry)) {
    if (activeFlow) return { status: 'busy' };
    play(meta, video, entry.source, {
      resumeTime,
      onFail: () => playFlow(meta, video, { resumeTime, hint: 'The stream you watched last time is no longer available. Pick another one.' }),
    });
    return { status: 'playing_requested' };
  }
  return await playFlow(meta, video, { resumeTime });
}

export { videoLabel, nextVideoOf };
