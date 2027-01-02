// The player UI over a film that another program shows (Dolby Vision).
//
// That program has the whole display. The shell draws this page off-screen and hands its visible
// parts on as overlays; this module tells it what they are: layers, their boxes in device pixels,
// how far they show, and which pixels changed. docs/dv-player-ui-interface.md is the contract.
//
// All layers come out of one picture, and some lie over others. So a layer's pixels are only ever
// read where no other layer is drawn: a lower one is cut out below an upper one, and where its
// pixels are needed all the same the upper one is left out of the picture for a moment (a turn).
// Nobody sees the picture itself, only the layers.
//
// Without the shell's `picture` object, or while it is off, nothing here touches the page.

const HEAL_QUIET_MS = 300;   // after the last change, what shows is compared once
const HEAL_EVERY_MS = 2000;  // and at most this often per layer
const REFIT_MS = 100;        // how soon a page of the wrong ratio or size looks again
const MARK_BITS = 16;
const MARK_CELL = 8;         // device pixels
const MARK_EDGE = 16;        // device pixels between the strip and the picture's edge
const MAX_RECTS = 24;        // per layer; more than that and all of it is read
const CALM_HZ = 15;
const SCRIM = { color: '#030408', opacity: 0.78 };

// ---- rectangles: [x, y, w, h] ------------------------------------------------

export function intersect(a, b) {
  const x = Math.max(a[0], b[0]), y = Math.max(a[1], b[1]);
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - x, h = Math.min(a[1] + a[3], b[1] + b[3]) - y;
  return w > 0 && h > 0 ? [x, y, w, h] : null;
}

// What is left of a rectangle without the holes, in pieces.
export function subtract(rect, holes) {
  let pieces = [rect];
  for (const hole of holes) {
    pieces = pieces.flatMap((r) => {
      const c = intersect(r, hole);
      if (!c) return [r];
      const below = c[1] + c[3], right = c[0] + c[2];
      return [
        [r[0], r[1], r[2], c[1] - r[1]],
        [r[0], below, r[2], r[1] + r[3] - below],
        [r[0], c[1], c[0] - r[0], c[3]],
        [right, c[1], r[0] + r[2] - right, c[3]],
      ].filter((p) => p[2] > 0 && p[3] > 0);
    });
  }
  return pieces;
}

// The same area without overlaps.
export function disjoint(rects) {
  return rects.reduce((out, r) => out.concat(subtract(r, out)), []);
}

// A box in CSS pixels (pad: top, right, bottom, left) as whole device pixels within the picture.
export function toDevice({ left, top, width, height }, pad, { scale, width: w, height: h }) {
  const x = Math.floor((left - pad[3]) * scale), y = Math.floor((top - pad[0]) * scale);
  const right = Math.ceil((left + width + pad[1]) * scale), bottom = Math.ceil((top + height + pad[2]) * scale);
  return intersect([x, y, right - x, bottom - y], [0, 0, w, h]);
}

const same = (a, b) => String(a) === String(b);
const grown = (r) => [r[0] - 1, r[1] - 1, r[2] + 2, r[3] + 2];

// ---- the layers ----------------------------------------------------------------

// An element's box as it is laid out: where a running transform ends up, not where it is now.
function layoutBox(el) {
  const box = { left: 0, top: 0, width: el.offsetWidth, height: el.offsetHeight };
  for (let n = el; n; n = n.offsetParent) { box.left += n.offsetLeft; box.top += n.offsetTop; }
  return box;
}
const layoutBoxes = (els) => layoutBox(els[0]);
const paintedBox = (el) => el.getBoundingClientRect();
const union = (boxes) => {
  const left = Math.min(...boxes.map((b) => b.left)), top = Math.min(...boxes.map((b) => b.top));
  return {
    left, top,
    width: Math.max(...boxes.map((b) => b.left + b.width)) - left,
    height: Math.max(...boxes.map((b) => b.top + b.height)) - top,
  };
};

const player = () => document.getElementById('player-root');
const inPlayer = (selector) => [...player().querySelectorAll(selector)];
const has = (name) => player().classList.contains(name);
const moving = (el) => el.getAnimations().length > 0;

// Bottom to top, as the stylesheet stacks them.
// find(): its elements, none while it does not exist. shown(): for the two bars, which stay drawn
// while they are hidden, the stylesheet's rule for their opacity. covers: nobody misses what
// changes below it. units: the parts that change one at a time, with room for how they are drawn.
export const LAYERS = [
  { kind: 'preview', z: -950, fade: 350, leaves: true, units: '.cast-person', unitPad: 3, find: () => inPlayer('.cast-preview.on') },
  { kind: 'top', z: -900, fade: 200, find: () => inPlayer('.player-top'),
    shown: () => !has('show-cast-panel') && (has('show-controls') || has('show-cast-preview')) },
  { kind: 'bottom', z: -890, fade: 200, units: '.seek-preview, .seek-line, .player-btn', unitPad: 6, find: () => inPlayer('.player-bottom'),
    shown: () => !has('show-cast-panel') && (has('show-controls') || has('show-seek')) },
  // Growing to 1.15 of its 150 px, and the ring's edge: both fade and turn in their own pixels.
  { kind: 'centre', z: -800, fade: 0, covers: true, live: true,
    find: () => [...inPlayer('.player-flash').filter(moving), ...(has('loading') ? inPlayer('.player-loading') : [])],
    box: (els) => union(els.map((el) => {
      const size = el.offsetWidth * (el.classList.contains('player-flash') ? 1.15 : 1);
      return { left: (innerWidth - size) / 2, top: (innerHeight - size) / 2, width: size, height: size };
    })) },
  { kind: 'skip', z: -700, fade: 0, covers: true, pad: [8, 16, 8, 16], find: () => inPlayer('.skip-button:not(.hidden)') },
  { kind: 'stats', z: -600, fade: 0, covers: true, redrawn: true, find: () => inPlayer('.stats-panel:not(.hidden)') },
  // Its backing reaches past it by 30 %.
  { kind: 'panel', z: -550, fade: 200, covers: true, leaves: true, units: '.focusable, .cast-status', unitPad: 6, find: () => inPlayer('.cast-panel.open'),
    box: ([el]) => { const b = layoutBox(el); return { ...b, width: b.width * 1.3 }; } },
  { kind: 'scrim', z: -500, fade: 150, solid: SCRIM, find: () => topMenu() },
  // The shadow: 40 px down, 100 px soft.
  { kind: 'menu', z: -490, fade: 180, covers: true, each: true, pad: [61, 101, 141, 101], units: '.list-item', unitPad: 2, find: () => topMenu() },
  // The shadow, 16 px down and 48 px soft, and the 20 px a notice comes up by.
  { kind: 'toast', z: -100, fade: 0, covers: true, pad: [33, 49, 85, 49], box: ([root]) => union([...root.children].map(layoutBox)),
    find: () => [document.getElementById('toast-root')].filter((root) => root.childElementCount) },
];

function topMenu() {
  const menu = document.getElementById('modal-root').lastElementChild?.firstElementChild;
  return menu ? [menu] : [];
}

// ---- state ---------------------------------------------------------------------

let current = null; // the running mode, or null

// The page is drawn for the film, outside its window.
export const pictureActive = () => !!current;
// The reduced form of a kind of layer: the shell found the full one too slow for the film.
export function isCalm(kind) {
  return !!current && (current.calm.includes('all') || current.calm.includes(kind));
}
// Whether a list jumps to its place instead of gliding there.
export function jumps(box) {
  return isCalm(box.closest('.cast-panel') ? 'panel' : 'menu');
}

export function initPicture(shell = window.shell?.picture) {
  if (!shell) return;
  const follow = () => {
    const state = shell.state() || {};
    if (!(state.on && state.width > 0 && state.height > 0 && state.scale > 0)) { current?.stop(); current = null; return; }
    current ??= start(shell);
    current.configure(state);
  };
  shell.onState(follow);
  shell.onTaken((mark) => current?.taken(mark));
  shell.onResync(() => current?.resync());
  shell.onPing((n) => shell.pong(n, current ? current.health() : health({ ready: false, mark: 0 })));
  follow();
}

const health = (more) => ({
  focused: document.hasFocus(), visible: document.visibilityState === 'visible', scale: devicePixelRatio, ...more,
});

function start(shell) {
  const html = document.documentElement;
  const layers = new Map();       // id -> what is known of it
  const menuIds = new WeakMap();
  let menus = 0;
  let size = { scale: 1, width: 0, height: 0 };
  let fitted = false;             // the page had the right ratio and size at the last look
  let mark = 0;
  let frame = 0;
  let healTimer = null;
  let refit = null;
  let lastSaid = '';
  let lastLive = '';
  let over = false;
  let waiting = false;            // a layer waits for a turn, or for the end of one

  // ---- the strip with the number ----
  const strip = document.createElement('div');
  strip.id = 'picture-mark';
  for (let i = 0; i < MARK_BITS; i++) strip.append(document.createElement('i'));
  const markAt = () => ({
    // At the left while the cast preview is at the right.
    x: player().querySelector('.cast-preview.right.on') ? MARK_EDGE : size.width - MARK_EDGE - MARK_CELL,
    y: Math.round((size.height - MARK_BITS * MARK_CELL) / 2),
    cell: MARK_CELL,
  });
  function drawMark(at) {
    strip.style.left = `${at.x / size.scale}px`;
    strip.style.top = `${at.y / size.scale}px`;
    strip.style.setProperty('--cell', `${at.cell / size.scale}px`);
    [...strip.children].forEach((cell, i) => cell.classList.toggle('one', !!((mark >> (MARK_BITS - 1 - i)) & 1)));
  }

  // ---- what changed ----
  function schedule() {
    if (!frame && !over) frame = requestAnimationFrame(flush);
  }

  const layerOf = (el) => [...layers.values()].find((l) => !l.spec.solid && l.els.some((e) => e.contains(el)));

  // sure: it looks different although its markup may be the same (focus, an image, a movement).
  function touch(node, sure) {
    const layer = layerOf(node);
    if (!layer) return;
    const unit = layer.spec.units && node.closest(layer.spec.units);
    if (unit && layer.els[0].contains(unit)) layer.touched.set(unit, sure || !!layer.touched.get(unit));
    else if (sure || layer.spec.units) layer.all = true;
    else layer.looked = true;
  }

  const observer = new MutationObserver((records) => {
    let modes = false;
    for (const { target, attributeName } of records) {
      const el = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
      if (el === player() && attributeName === 'class') { modes = true; continue; }
      // Our own cuts.
      if (!el || (attributeName === 'style' && layerOf(el)?.els.includes(el))) continue;
      touch(el, false);
      schedule();
    }
    // A bar comes or goes and nothing else changed: no need to wait for the next picture.
    if (modes && !frame) flush();
  });

  const listeners = new AbortController();
  const listen = (target, types, handler) => types.forEach((type) => target.addEventListener(type, handler, { capture: true, signal: listeners.signal }));
  const changed = (e) => { if (e.target instanceof Element) { touch(e.target, true); schedule(); } };
  listen(document, ['focusin', 'focusout', 'load', 'transitionend', 'transitioncancel', 'animationend', 'animationcancel'], changed);
  listen(document, ['scroll'], (e) => { const layer = e.target instanceof Element && layerOf(e.target); if (layer) { layer.scrolled = e.target; schedule(); } });
  listen(document, ['transitionrun', 'animationstart'], schedule);
  // Without the focus the selected button looks like the others.
  listen(window, ['focus', 'blur'], () => { touch(document.activeElement, true); schedule(); });
  listen(window, ['resize'], schedule);
  listen(document.fonts, ['loadingdone'], resync);

  function add(layer, rect, more) {
    if (rect) layer.entries.push({ rect, marks: new Set(), ...more });
  }

  // ---- one picture ----

  // Brings `layers` up to what the page has now.
  function survey(now) {
    const seen = new Set();
    for (const spec of LAYERS) {
      const els = spec.find();
      if (!els.length) continue;
      let id = spec.kind;
      if (spec.each) {
        if (!menuIds.has(els[0])) menuIds.set(els[0], ++menus);
        id += `:${menuIds.get(els[0])}`;
      }
      const rect = spec.solid ? [0, 0, size.width, size.height] : toDevice((spec.box || layoutBoxes)(els), spec.pad || [0, 0, 0, 0], size);
      if (!rect) continue;
      seen.add(id);
      let layer = layers.get(id);
      if (!layer) layers.set(id, layer = { id, spec, entries: [], units: new Map(), touched: new Map(), markup: '', healed: 0, clip: [] });
      const back = layer.leaving;
      if (back || !layer.rect || !same(rect, layer.rect)) {
        // None of it was ever read at this place, unless it only comes back.
        layer.entries = [];
        if (!spec.solid) add(layer, rect, { first: !back });
        layer.units.clear();
      }
      Object.assign(layer, { els, rect, leaving: 0, opacity: spec.solid ? spec.solid.opacity : !spec.shown || spec.shown() ? 1 : 0 });
    }
    for (const [id, layer] of layers) {
      if (seen.has(id)) continue;
      if (!layer.leaving) release(layer);
      if (layer.spec.leaves && layer.sent) layer.leaving ||= now + layer.spec.fade;
      if (!layer.leaving || layer.leaving <= now) { layers.delete(id); continue; }
      Object.assign(layer, { els: [], entries: [], opacity: 0 });
      setTimeout(schedule, layer.leaving - now + 1);
    }
  }

  // The markup of a part that is written again and again with the same words, and of the seek line,
  // whose bar moves by less than a pixel most of the time.
  function look(el) {
    if (!el.matches('.seek-line')) return el.className + el.innerHTML;
    return [el.textContent, ...[...el.querySelectorAll('.played, .buffered')].map((b) => Math.round(b.getBoundingClientRect().right * size.scale))].join('|');
  }

  // Turns what was touched in a layer into rectangles.
  function collect(layer) {
    const { spec, els } = layer;
    if (spec.solid || !els.length) return;
    const fresh = !layer.units.size;
    if (spec.units && (fresh || layer.touched.size || layer.all || layer.scrolled)) {
      const units = new Map();
      for (const el of els[0].querySelectorAll(spec.units)) {
        const unit = { rect: toDevice(paintedBox(el), Array(4).fill(spec.unitPad), size), look: look(el) };
        // Out of the layout.
        if (!el.offsetWidth) unit.rect = null;
        units.set(el, unit);
        const old = layer.units.get(el);
        if (fresh || layer.scrolled) continue;
        if (!old) add(layer, unit.rect);
        else if (!same(old.rect, unit.rect)) { add(layer, old.rect); add(layer, unit.rect); }
        else if (layer.touched.has(el) && (layer.touched.get(el) || old.look !== unit.look)) add(layer, unit.rect);
      }
      if (!fresh && !layer.scrolled) for (const [el, old] of layer.units) if (!units.has(el)) add(layer, old.rect);
      layer.units = units;
    }
    if (layer.scrolled) add(layer, toDevice(paintedBox(layer.scrolled), [0, 0, 0, 0], size));
    if (!spec.units) {
      const markup = spec.redrawn ? '' : els.map(look).join();
      if (layer.looked && (spec.redrawn || markup !== layer.markup)) layer.all = true;
      layer.markup = markup;
    }
    if (layer.all && !spec.live) add(layer, layer.rect);
    Object.assign(layer, { all: false, looked: false, scrolled: null });
    layer.touched.clear();
    // Within its box, and not more pieces than are worth it.
    const inside = (rect) => intersect(rect, layer.rect);
    layer.entries = layer.entries.filter((e) => (e.rect = inside(e.rect)));
    if (layer.entries.length > MAX_RECTS) {
      const first = layer.entries.some((e) => e.first);
      layer.entries = [];
      add(layer, layer.rect, { first });
    }
  }

  // What moves by itself now.
  function movement(layer) {
    const { spec, els, rect } = layer;
    if (spec.live) return [{ rect, hz: isCalm(spec.kind) ? CALM_HZ : 0 }];
    const targets = spec.solid ? [] : els.flatMap((el) => el.getAnimations({ subtree: true })).filter((a) => a.playState === 'running').map((a) => a.effect.target);
    if (targets.length && (!spec.units || targets.some((el) => els.includes(el)))) return [{ rect, hz: 0 }];
    const boxes = targets.map((el) => intersect(toDevice(layoutBox(el), [20, 20, 20, 20], size) || [0, 0, 0, 0], rect)).filter(Boolean);
    return disjoint(boxes).map((r) => ({ rect: r, hz: 0 }));
  }

  // The layers drawn in this picture, each with its holes: the boxes of those above it.
  function arrange(drawn) {
    return new Map(drawn.map((layer, i) => [layer, drawn.slice(i + 1).filter((up) => intersect(grown(up.rect), layer.rect))]));
  }
  const needsTurn = (above) => (entry) => {
    if (entry.check) return false;
    const over = above.filter((up) => intersect(grown(up.rect), entry.rect));
    return over.length > 0 && (entry.first || over.some((up) => !up.spec.covers));
  };

  function flush() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!fits()) {
      // A ratio that comes back is not always an event.
      fitted = false;
      clearTimeout(refit);
      refit = setTimeout(schedule, REFIT_MS);
      return;
    }
    if (!fitted) forget();
    fitted = true;

    survey(performance.now());
    layers.forEach(collect);
    const drawable = LAYERS.flatMap((spec) => [...layers.values()].filter((l) => l.spec === spec && l.els.length && !spec.solid));

    // A lower layer whose pixels are needed below an upper one: that one is left out this time.
    let holes = arrange(drawable);
    const lower = drawable.find((layer) => layer.entries.some(needsTurn(holes.get(layer))));
    const out = lower ? holes.get(lower).filter((up) => lower.entries.some((e) => intersect(grown(up.rect), e.rect))) : [];
    if (lower) holes = arrange(drawable.filter((layer) => !out.includes(layer)));
    waiting = !!lower;

    // The first report has a number, also where there is nothing to show yet.
    let bump = !mark;
    const said = [];
    const seenLive = [];
    for (const layer of LAYERS.flatMap((spec) => [...layers.values()].filter((l) => l.spec === spec))) {
      const { id, spec, rect, opacity, entries } = layer;
      const entry = { id, kind: spec.kind, z: spec.z, rect, opacity, fade: spec.fade };
      if (spec.solid) { said.push({ ...entry, color: spec.solid.color }); continue; }
      const drawn = holes.has(layer);
      const cut = drawn ? disjoint(holes.get(layer).map((up) => grown(up.rect))) : [];
      if (layer.els.length) draw(layer, drawn, cut);
      const live = drawn ? movement(layer).flatMap((m) => subtract(m.rect, cut).map((r) => ({ rect: r, hz: m.hz }))) : [];
      if (drawn) {
        // What can be read now, and what has to wait below another layer.
        layer.entries = entries.flatMap((e) => {
          const free = subtract(e.rect, cut).map((r) => ({ ...e, rect: r, marks: new Set(e.marks), free: true }));
          const hidden = e.check ? [] : cut.map((hole) => intersect(e.rect, hole)).filter(Boolean).map((r) => ({ ...e, rect: r, marks: new Set(e.marks), free: false }));
          // Asked for under this number a moment ago, and now below something.
          if (hidden.length && e.free && e.marks.has(mark)) bump = true;
          if (free.length && !e.marks.has(mark)) bump = true;
          return [...free, ...hidden];
        });
        layer.sent = true;
      } else {
        layer.entries.forEach((e) => { if (e.free && e.marks.has(mark)) bump = true; e.free = false; });
      }
      seenLive.push([id, live]);
      // Not before there is a picture of it.
      if (!layer.sent) continue;
      said.push({ ...entry, live, entries: layer.entries.filter((e) => e.free) });
    }
    if (lastLive !== (lastLive = JSON.stringify(seenLive.filter(([, live]) => live.length)))) bump = true;

    const text = JSON.stringify(said, (key, value) => (key === 'live' || key === 'entries' ? undefined : value));
    if (!bump && text === lastSaid) return;
    lastSaid = text;
    const at = markAt();
    if (bump) {
      mark = mark % 65535 + 1;
      said.forEach((s) => s.entries?.forEach((e) => e.marks.add(mark)));
    }
    drawMark(at);
    const rects = (list, check) => disjoint(list.filter((e) => !!e.check === check).map((e) => e.rect));
    shell.report({
      mark,
      markAt: at,
      layers: said.map(({ entries, live, ...rest }) => (entries ? { ...rest, dirty: rects(entries, false), check: rects(entries, true), live } : rest)),
    });
    healSoon(said.some((s) => s.entries?.some((e) => !e.check)) ? HEAL_QUIET_MS : HEAL_EVERY_MS);
  }

  // Draws a layer with its holes, or leaves it out. Never by `visibility`: that takes the focus.
  function draw(layer, drawn, cut) {
    layer.els.forEach((el, i) => {
      el.toggleAttribute('data-picture-out', !drawn);
      const { left, top } = el.getBoundingClientRect();
      const at = ([x, y, w, h]) => `M${x / size.scale - left} ${y / size.scale - top}h${w / size.scale}v${h / size.scale}h${-w / size.scale}Z`;
      const clip = cut.length ? `path(evenodd, "${[[-9, -9, size.width + 18, size.height + 18], ...cut].map(at).join('')}")` : '';
      if (layer.clip[i] !== clip) el.style.clipPath = layer.clip[i] = clip;
    });
  }
  function release(layer) {
    layer.els.forEach((el) => { el.removeAttribute('data-picture-out'); el.style.clipPath = ''; });
    layer.clip = [];
  }

  // What shows is compared with the shell's copy now and then: a change nobody noticed is a wrong
  // picture for a moment, not for the rest of the film.
  function healSoon(ms) {
    clearTimeout(healTimer);
    if ([...layers.values()].some((l) => l.opacity > 0 && !l.spec.solid)) healTimer = setTimeout(heal, ms);
  }
  function heal() {
    const now = performance.now();
    for (const layer of layers.values()) {
      if (layer.spec.solid || layer.spec.live || !layer.els.length || !layer.opacity || now - layer.healed < HEAL_EVERY_MS || movement(layer).length) continue;
      layer.healed = now;
      add(layer, layer.rect, { check: true });
    }
    healSoon(HEAL_EVERY_MS);
    flush();
  }

  function fits() {
    return Math.abs(devicePixelRatio - size.scale) < 0.001
      // The window's whole units and the web engine's whole CSS pixels are both rounded.
      && Math.abs(innerWidth - size.width / size.scale) < 2 && Math.abs(innerHeight - size.height / size.scale) < 2;
  }

  // Nothing of what was told counts any more.
  function forget() {
    layers.forEach(release);
    layers.clear();
    lastSaid = lastLive = '';
  }
  function resync() {
    forget();
    schedule();
  }

  html.classList.add('picture');
  html.append(strip);
  for (const id of ['player-root', 'modal-root', 'toast-root']) {
    observer.observe(document.getElementById(id), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'src'] });
  }

  return {
    calm: [],
    configure({ scale, width, height, calm = [] }) {
      if (!same([scale, width, height], [size.scale, size.width, size.height])) fitted = false;
      size = { scale, width, height };
      this.calm = [...calm];
      html.dataset.calm = this.calm.includes('all') ? LAYERS.map((l) => l.kind).join(' ') : this.calm.join(' ');
      schedule();
    },
    taken(number) {
      for (const layer of layers.values()) layer.entries = layer.entries.filter((e) => !e.marks.has(number));
      if (waiting) schedule();
    },
    resync,
    health() {
      const ready = fits();
      if (ready !== fitted) schedule();
      return health({ ready, mark });
    },
    stop() {
      over = true;
      cancelAnimationFrame(frame);
      clearTimeout(healTimer);
      clearTimeout(refit);
      observer.disconnect();
      listeners.abort();
      forget();
      strip.remove();
      delete html.dataset.calm;
      // The bars were drawn all the time: hidden ones must not fade out in the window now.
      html.classList.replace('picture', 'picture-over');
      requestAnimationFrame(() => requestAnimationFrame(() => html.classList.remove('picture-over')));
    },
  };
}
