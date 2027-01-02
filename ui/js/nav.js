// Spatial navigation engine: moves DOM focus with arrow keys, geometrically.
//
// Any element with class "focusable" participates. Focus moves to the nearest
// visible candidate in the pressed direction, preferring candidates that
// overlap the current element on the perpendicular axis (so rows behave like
// rows and columns like columns).
//
// Scopes: pushScope(el) traps navigation inside el (used by modals and the
// player overlay); removeScope(el) releases it.
//
// Key handlers: pushKeyHandler(fn) lets a screen intercept keys before the
// engine (the player uses this). Return true from fn to consume the event.

import { jumps } from './picture.js';

const BACK_KEYS = ['Escape', 'Backspace', 'BrowserBack', 'GoBack', 'XF86Back', 'SoftLeft'];
const ENTER_KEYS = ['Enter', 'NumpadEnter', 'Select', ' '];

const scopes = [];
const keyHandlers = [];
let backHandler = null;
let lastFocused = null;

function currentScope() {
  return scopes.length ? scopes[scopes.length - 1] : document.body;
}

function isVisible(el) {
  if (!el.isConnected) return false;
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return false;
  // display:none ancestors yield a zero rect, checked above; also honor .hidden
  if (el.closest('.hidden, [inert]')) return false;
  return true;
}

function focusables(scope) {
  return [...scope.querySelectorAll('.focusable')].filter(isVisible);
}

function rectOf(el) {
  return el.getBoundingClientRect();
}

// Score a candidate rect against the source rect for a direction.
// Lower is better; Infinity means "not in that direction".
function score(from, to, dir) {
  const fc = { x: from.left + from.width / 2, y: from.top + from.height / 2 };
  const tc = { x: to.left + to.width / 2, y: to.top + to.height / 2 };
  let primary, secondary, overlap;
  if (dir === 'left' || dir === 'right') {
    primary = dir === 'left' ? fc.x - tc.x : tc.x - fc.x;
    secondary = Math.abs(tc.y - fc.y);
    overlap = Math.min(from.bottom, to.bottom) - Math.max(from.top, to.top);
  } else {
    primary = dir === 'up' ? fc.y - tc.y : tc.y - fc.y;
    secondary = Math.abs(tc.x - fc.x);
    overlap = Math.min(from.right, to.right) - Math.max(from.left, to.left);
  }
  if (primary <= 1) return Infinity;
  // Left/Right: the target's centre must lie past our edge, or a button
  // stacked just above (Home's hero, over the first card) would count.
  if ((dir === 'left' || dir === 'right') && primary <= from.width / 2) return Infinity;
  // Strongly prefer candidates aligned with us on the cross axis.
  const alignBonus = overlap > 0 ? 0 : 1e6;
  return alignBonus + primary + secondary * 2.5;
}

function move(dir) {
  const scope = currentScope();
  const all = focusables(scope);
  if (!all.length) return false;
  let cur = document.activeElement;
  if (!cur || !cur.classList || !cur.classList.contains('focusable') || !scope.contains(cur)) {
    focus(preferredIn(scope) || all[0]);
    return true;
  }
  // data-nav-stop="left up …" makes a container an edge: those keys stay
  // inside it. The nav rail uses it, or Left would reach cards scrolled off
  // behind it and Up/Down would drop into the content.
  const stop = cur.closest('[data-nav-stop]');
  const inside = stop && stop.dataset.navStop.split(/\s+/).includes(dir) ? stop : null;
  const from = rectOf(cur);
  const nearest = (within) => {
    let best = null;
    let bestScore = Infinity;
    for (const el of all) {
      if (el === cur || (within && !within.contains(el))) continue;
      const s = score(from, rectOf(el), dir);
      if (s < bestScore) { bestScore = s; best = el; }
    }
    return best;
  };
  // A row of cards is walked to its end before Left or Right leaves it. Its
  // earlier cards are scrolled under the nav rail, where the rail's own
  // items can be nearer than the next card along.
  const row = dir === 'left' || dir === 'right' ? cur.closest('.meta-row') : null;
  const best = (row && nearest(row)) || nearest(inside);
  if (best) {
    focus(entryPoint(best, cur) || best);
    return true;
  }
  return false;
}

// A container with data-nav-entry="<selector>" is entered at that child
// rather than the geometrically nearest one (the nav rail opens on the
// current screen's item, wherever on the screen you came from).
function entryPoint(target, from) {
  const box = target.closest('[data-nav-entry]');
  if (!box || box.contains(from)) return null;
  const entry = box.querySelector(box.dataset.navEntry);
  return entry && isVisible(entry) ? entry : null;
}

function preferredIn(scope) {
  return scope.querySelector('.focusable[autofocus], .focusable[data-nav-default]');
}

// Focus the best starting element in a scope: an explicit default first, then
// content on the active screen (not the sidebar), then anything focusable.
function focusFirstIn(scope) {
  const pref = preferredIn(scope);
  if (pref && isVisible(pref)) { focus(pref); return; }
  if (scope === document.body) {
    const screen = document.querySelector('#screens .screen:not(.hidden)');
    if (screen) {
      const inScreen = focusables(screen);
      if (inScreen.length) { focus(inScreen[0]); return; }
      // Screen content is still loading — wait for it rather than grabbing
      // the sidebar; the observer will retry as content arrives.
      return;
    }
  }
  const els = focusables(scope);
  if (els.length) focus(els[0]);
}

function focus(el) {
  if (!el) return;
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
  lastFocused = el;
  scrollIntoViewNicely(el);
}

function scrollIntoViewNicely(el) {
  // Horizontal: keep the focused card at the row's start edge (its left
  // padding), like TV launchers do, so the eye never has to chase focus.
  const row = el.closest('.meta-row');
  if (row) {
    const pad = parseFloat(getComputedStyle(row).paddingLeft) || 0;
    row.scrollTo({ left: Math.max(0, el.offsetLeft - pad), behavior: 'smooth' });
  }
  // Vertical: center within the nearest vertically scrollable ancestor.
  // Containers marked data-scroll="start" pin the focused row section to
  // their top instead (Home: rows slide up under the fixed hero).
  let p = el.parentElement;
  while (p && p !== document.body) {
    const canScroll = p.scrollHeight > p.clientHeight + 4;
    const pinStart = p.dataset.scroll === 'start';
    if (canScroll && (pinStart || p.classList.contains('screen') || p.classList.contains('modal-body') || p === row?.parentElement)) {
      let target;
      if (pinStart) {
        // The first section keeps its laid-out place (Home: under the hero);
        // later ones pin to the container's scroll-padding-top.
        const sec = el.closest('.row-section') || el;
        target = sec.previousElementSibling
          ? offsetTopWithin(sec, p) - (parseFloat(getComputedStyle(p).scrollPaddingTop) || 0)
          : 0;
      } else {
        const elTop = offsetTopWithin(el, p);
        target = elTop - (p.clientHeight - el.offsetHeight) / 2;
      }
      glideTo(p, Math.max(0, target));
      break;
    }
    p = p.parentElement;
  }
}

// Vertical scrolling eases over a fixed time, frame by frame: the browser's
// own smooth scroll is short and uneven in Qt WebEngine, so moving a row
// looked like a jump. A new target mid-glide carries on from where it is.
const GLIDE_MS = 450;
const glides = new WeakMap(); // container -> running glide

function glideTo(box, top) {
  top = Math.min(top, box.scrollHeight - box.clientHeight);
  if (jumps(box)) { box.scrollTo({ top, behavior: 'instant' }); return; }
  let g = glides.get(box);
  if (!g) {
    if (Math.abs(box.scrollTop - top) < 1) return;
    g = {};
    glides.set(box, g);
  }
  Object.assign(g, { from: box.scrollTop, to: top, start: performance.now() });
  if (g.frame) return;
  const step = (now) => {
    const t = Math.min(1, (now - g.start) / GLIDE_MS);
    const eased = 1 - Math.pow(1 - t, 3); // ease-out cubic
    box.scrollTo({ top: g.from + (g.to - g.from) * eased, behavior: 'instant' });
    if (t < 1) g.frame = requestAnimationFrame(step);
    else glides.delete(box);
  };
  g.frame = requestAnimationFrame(step);
}

function offsetTopWithin(el, ancestor) {
  let y = 0;
  let n = el;
  while (n && n !== ancestor) {
    y += n.offsetTop;
    n = n.offsetParent;
  }
  return y;
}

function activate(el) {
  if (!el) return;
  el.dispatchEvent(new CustomEvent('nav:activate', { bubbles: true }));
  el.click();
}

function onKeyDown(e) {
  // Let registered handlers (player, OSK physical typing) intercept first.
  for (let i = keyHandlers.length - 1; i >= 0; i--) {
    try {
      if (keyHandlers[i](e)) { e.preventDefault(); return; }
    } catch (err) {
      console.error('key handler error', err);
    }
  }

  const key = e.key;
  const dirs = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
  if (dirs[key]) {
    e.preventDefault();
    move(dirs[key]);
    return;
  }
  if (ENTER_KEYS.includes(key)) {
    e.preventDefault();
    // A held OK button auto-repeats on most remotes; one press = one action.
    if (e.repeat) return;
    const cur = document.activeElement;
    // Only activate what's in the top layer: never a button hidden behind a
    // dialog that happened to keep focus.
    if (cur && cur.classList && cur.classList.contains('focusable') && currentScope().contains(cur)) {
      activate(cur);
    }
    return;
  }
  if (BACK_KEYS.includes(key)) {
    e.preventDefault();
    // Back auto-repeats too: a held press goes back one screen, not several.
    if (e.repeat) return;
    if (backHandler) backHandler();
  }
}

export const Nav = {
  init() {
    window.addEventListener('keydown', onKeyDown);
    // The mouse's Back button (button 3) goes back as the remote's does,
    // through the same path, instead of through the page history.
    window.addEventListener('mouseup', (e) => {
      if (e.button !== 3) return;
      e.preventDefault();
      onKeyDown(new KeyboardEvent('keydown', { key: 'BrowserBack' }));
    });
    // The remote, while another program has the display and reads it for us.
    window.shell?.onRemoteKey?.((key, repeat) => onKeyDown(new KeyboardEvent('keydown', { key, repeat, cancelable: true })));
    // Keep focus alive: if the focused node disappears, refocus something.
    const mo = new MutationObserver(() => {
      const cur = document.activeElement;
      if (!cur || cur === document.body || !isVisible(cur)) {
        const scope = currentScope();
        if (!focusables(scope).length) return;
        if (!lastFocused || !lastFocused.isConnected || !isVisible(lastFocused)) {
          focusFirstIn(scope);
        }
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
  },
  focus,
  // Scroll el's container so el sits where focusing it would put it.
  reveal: scrollIntoViewNicely,
  glideTo,
  move,
  activate,
  focusables: () => focusables(currentScope()),
  focusFirst(container) {
    focusFirstIn(container || currentScope());
  },
  pushScope(el) {
    scopes.push(el);
    this.focusFirst(el);
  },
  // Remove a specific scope wherever it is in the stack. Layers can close
  // out of order (a slow request finishing under a newer dialog, the player
  // ending under one of its menus); releasing the top would be the wrong one.
  removeScope(el) {
    const i = scopes.lastIndexOf(el);
    if (i >= 0) scopes.splice(i, 1);
  },
  inTopScope: (el) => !!el && currentScope().contains(el),
  scopeDepth: () => scopes.length,
  pushKeyHandler(fn) { keyHandlers.push(fn); },
  popKeyHandler(fn) {
    const i = keyHandlers.lastIndexOf(fn);
    if (i >= 0) keyHandlers.splice(i, 1);
  },
  setBackHandler(fn) { backHandler = fn; },
  isBackKey: (key) => BACK_KEYS.includes(key),
  isEnterKey: (key) => ENTER_KEYS.includes(key),
};
