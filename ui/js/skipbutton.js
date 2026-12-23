// The Skip button in the player: shows while an intro, a recap or the end
// credits play, and jumps past them.
//
// Remote model: for the first seconds the button is on screen it holds OK
// (and Back, which hides it); after that it stays in the picture but OK is
// play/pause again. For as long as the segment lasts there is also a button
// in the control row, so it can always be reached with Up/Down.
//
// Segments come from the file's chapters first, then from the online source
// picked in Settings (skipprovider.js).

import { el } from './ui.js';
import { Nav } from './nav.js';
import { iconSvg } from './icons.js';
import { segmentsFromChapters, mergeSegments, activeSegment, skipLabel } from './skipsegments.js';
import { loadOnlineAnswer } from './skipprovider.js';

const HOLD_OK_MS = 8000;

// root: the player root. rowButton: the (hidden) button in the control row.
// leanBack(): no controls, panel or dialog is in the way of the picture.
// onNext: plays the next episode, or absent when there is none.
// beforeSkip(): called before the button seeks, to drop a scrub in progress.
export function createSkip({ root, video, ctx, settings, rowButton, focusFallback, leanBack, onNext, beforeSkip }) {
  const label = el('span', { class: 'skip-label' });
  const arrow = el('span', { class: 'skip-icon' });
  arrow.innerHTML = iconSvg('forward');
  const button = el('div', { class: 'skip-button hidden' }, label, arrow);
  root.append(button);

  const abort = new AbortController();
  let online = () => [];  // what the service knows, for a given length of the video
  let segments = [];      // merged, for the current duration
  let current = null;     // the segment playing now
  let dismissed = null;   // a segment hidden with Back, until the position leaves it
  let shownAt = 0;        // when the floating button appeared for `current`
  let holdTimer = null;
  let destroyed = false;

  const same = (a, b) => !!a && !!b && a.kind === b.kind && a.start === b.start;

  // Segments are only trusted against a known length: a video that has not
  // reported one yet (or never will, like a live stream) has none.
  function refresh() {
    const duration = video.duration;
    segments = Number.isFinite(duration) && duration > 0
      ? mergeSegments(segmentsFromChapters(video.chapters, duration), online(duration))
      : [];
  }

  function setRow(seg) {
    const hide = !seg;
    if (hide && document.activeElement === rowButton) Nav.focus(focusFallback);
    rowButton.classList.toggle('hidden', hide);
    if (seg) rowButton.querySelector('.label').textContent = skipLabel(seg, !!onNext);
  }

  function setFloating(on) {
    button.classList.toggle('hidden', !on);
    clearTimeout(holdTimer);
    const left = on ? HOLD_OK_MS - (Date.now() - shownAt) : 0;
    button.classList.toggle('holds-ok', left > 0);
    if (left > 0) holdTimer = setTimeout(() => button.classList.remove('holds-ok'), left);
  }

  // Shows or hides the buttons for where playback is now.
  function tick() {
    if (destroyed) return;
    refresh();
    const seg = activeSegment(segments, video.currentTime);
    if (!same(seg, current)) {
      current = seg;
      shownAt = 0;
      if (!same(seg, dismissed)) dismissed = null;
    }
    setRow(current);
    const floating = !!current && !same(current, dismissed) && leanBack();
    if (floating) {
      if (!shownAt) shownAt = Date.now();
      label.textContent = skipLabel(current, !!onNext);
    }
    setFloating(floating);
  }

  function activate() {
    if (!current) return;
    beforeSkip?.();
    if (current.kind === 'credits' && onNext) { onNext(); return; }
    // Short of the very end, so the file does not end under the viewer.
    video.currentTime = Math.max(current.start, Math.min(current.end, video.duration - 1));
    tick();
  }

  button.addEventListener('click', activate);
  video.addEventListener('chapterschange', tick);
  video.addEventListener('seeked', tick);

  return {
    tick,
    activate,
    // Asks the service about the episode, in the background.
    load() {
      loadOnlineAnswer({ meta: ctx.meta, videoId: ctx.videoId, settings, signal: abort.signal })
        .then((answer) => { online = answer; tick(); });
      tick();
    },
    // OK and Back belong to the button for the first seconds it is shown.
    get holdsOk() {
      return !destroyed && !button.classList.contains('hidden') && button.classList.contains('holds-ok');
    },
    dismiss() {
      dismissed = current;
      tick();
    },
    creditsStart() {
      return segments.find((seg) => seg.kind === 'credits')?.start;
    },
    destroy() {
      destroyed = true;
      abort.abort();
      clearTimeout(holdTimer);
      video.removeEventListener('chapterschange', tick);
      video.removeEventListener('seeked', tick);
      button.remove();
    },
  };
}
