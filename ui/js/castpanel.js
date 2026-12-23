// "Cast & more" components for the player: the short cast preview that fades
// in over the picture, and the drawer with Cast / Trivia / Music / Crew.
// DOM only: no network, no storage. The player creates them, feeds them data
// and pushes the drawer as a navigation scope while it is open.

import { el, formatTime } from './ui.js';
import { icon } from './icons.js';
import { Nav } from './nav.js';
import { activeCue, earlierCues } from './castinfo.js';

const TAB_ORDER = ['cast', 'trivia', 'music', 'crew'];
const TAB_LABELS = { cast: 'Cast', trivia: 'Trivia', music: 'Music', crew: 'Crew' };
const PREVIEW_PEOPLE = 4;

function initials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  const first = words.length ? Array.from(words[0])[0] : '';
  const last = words.length > 1 ? Array.from(words[words.length - 1])[0] : '';
  return (first + last).toUpperCase();
}

// A tile with a text fallback underneath (initials, or a title) and the
// picture on top; a picture that fails to load is dropped, not shown broken.
function art(cls, fallback, url) {
  const box = el('div', { class: cls }, el('span', { class: 'fallback', text: fallback }));
  if (url) {
    const img = el('img', { alt: '', decoding: 'async' });
    img.addEventListener('error', () => img.remove());
    img.src = url;
    box.append(img);
  }
  return box;
}

// Focus is handed over by tabindex, like the rest of the UI (nav.js sets it too).
function focusable(tag, attrs, ...children) {
  return el(tag, { ...attrs, class: `focusable ${attrs.class}`, tabindex: '-1' }, ...children);
}

// ---- preview ----------------------------------------------------------------

export function createCastPreview({ side = 'left' } = {}) {
  const heading = el('div', { class: 'cast-heading' });
  const column = el('div', { class: 'cast-people' });
  const hint = el('div', { class: 'cast-hint off' },
    el('span', { class: 'hint-ico' }, icon('chevronDown')),
    el('span', { text: 'Player controls' }));
  const element = el('div', { class: `cast-preview${side === 'right' ? ' right' : ''}`, 'aria-hidden': 'true' },
    heading, column, hint);
  let people = [];

  return {
    element,
    setInfo(info) {
      people = info.people.slice(0, PREVIEW_PEOPLE);
      heading.textContent = info.label;
      column.replaceChildren(...people.map((p) => el('div', { class: 'cast-person' },
        art('cp-photo', initials(p.name), p.photo),
        el('div', { class: 'cp-text' },
          el('div', { class: 'cp-name', text: p.name }),
          p.character ? el('div', { class: 'cp-role', text: p.character }) : null))));
    },
    show({ hint: withHint = false } = {}) {
      hint.classList.toggle('off', !withHint);
      element.classList.add('on');
    },
    hide() { element.classList.remove('on'); },
    isShown: () => element.classList.contains('on'),
    hasPeople: () => people.length > 0,
  };
}

// ---- panel ------------------------------------------------------------------

export function createCastPanel({ title, subtitle, tabs, hasProfile, loadProfile, onClose }) {
  let info = { label: 'Cast', people: [], crew: [] };
  let extras = { trivia: [], music: { timed: false, tracks: [] } };
  let current = 'cast';
  let opened = false;
  let profile = null;            // { ctl, index, scroll } while an actor is open
  let clock = { time: 0, paused: false };
  let shownTabs = '';
  let musicSig = null;
  let musicBox = null;
  let nowRefs = null;
  const revealed = new Set();    // spoilers the viewer uncovered

  const tabsEl = el('div', { class: 'cast-tabs', role: 'tablist', 'data-nav-entry': '.cast-tab.active' });
  const body = el('div', { class: 'cp-body modal-body' });
  const backLabel = el('span', { text: 'Back to player' });
  const backBtn = focusable('button', { class: 'cast-back' }, icon('back'), backLabel);
  const statusBars = el('span', { class: 'bars' }, icon('bars'));
  const statusText = el('span', { class: 'status-text' });
  const status = el('div', { class: 'cast-status' }, statusBars, statusText);
  const crumb = el('div', { class: 'cp-crumb' },
    el('span', { class: 'crumb-title', text: title }), icon('chevronRight'),
    el('span', { class: 'crumb-here', text: TAB_LABELS.cast }));
  const head = el('div', { class: 'cp-head' },
    el('div', { class: 'cp-titles' },
      el('span', { class: 'cp-title', text: title }),
      subtitle ? el('span', { class: 'cp-sub', text: subtitle }) : null),
    el('div', { class: 'cp-heading', text: 'Cast & more' }));
  const element = el('div', { class: 'cast-panel', inert: '' },
    head, crumb, tabsEl, body, el('div', { class: 'cp-foot' }, backBtn, status));

  // ---- content ----

  function availableTabs() {
    const has = {
      cast: info.people.length,
      trivia: extras.trivia.length,
      music: extras.music.tracks.length,
      crew: info.crew.length,
    };
    return TAB_ORDER.filter((t) => tabs.includes(t) && has[t] > 0);
  }

  function castList() {
    const rows = info.people.map((person, index) => {
      const go = hasProfile(person);
      const row = focusable('button', { class: 'cast-row', 'data-key': person.key },
        art('cr-photo', initials(person.name), person.photo),
        el('div', { class: 'cr-text' },
          el('div', { class: 'cr-name', text: person.name }),
          person.character ? el('div', { class: 'cr-role', text: person.character }) : null),
        go ? el('span', { class: 'cr-go' }, icon('chevronRight')) : null);
      row.addEventListener('click', () => { if (go) openProfile(person, index); });
      return row;
    });
    if (info.label !== 'Cast') rows.push(el('div', { class: 'cast-caption', text: info.label }));
    return rows;
  }

  function triviaList() {
    const items = extras.trivia.map((item) => {
      const node = focusable('button', {
        class: `trivia-item${item.spoiler ? (revealed.has(item.key) ? ' revealed' : ' spoiler') : ''}`,
        'data-key': item.key,
      },
      item.title ? el('div', { class: 'tv-title', text: item.title }) : null,
      el('div', { class: 'tv-text', text: item.text }),
      item.source ? el('div', { class: 'tv-source', text: item.source }) : null,
      el('div', { class: 'tv-spoiler', text: 'Spoiler — press OK to reveal' }));
      node.addEventListener('click', () => {
        if (!node.classList.contains('spoiler')) return;
        revealed.add(item.key);
        node.classList.replace('spoiler', 'revealed');
      });
      return node;
    });
    return [el('div', { class: 'sec-heading', text: 'Behind the scenes' }), ...items];
  }

  function crewList() {
    return info.crew.map((member) => focusable('div', { class: 'crew-row', 'data-key': member.key },
      el('div', { class: 'cw-name', text: member.name }),
      el('div', { class: 'cw-job', text: member.job })));
  }

  function trackRow(track, timed) {
    return focusable('div', { class: 'music-track', 'data-key': track.key },
      icon('music'),
      el('span', { class: 'mt-title', text: track.title }),
      track.artist ? el('span', { class: 'mt-artist', text: track.artist }) : null,
      timed && typeof track.start === 'number' ? el('span', { class: 'mt-time', text: formatTime(track.start) }) : null);
  }

  function musicView() {
    const { timed, tracks } = extras.music;
    if (!timed) {
      return [el('div', { class: 'music-heading' }, icon('bars'), 'Soundtrack'),
        ...tracks.map((track) => trackRow(track, false))];
    }
    musicBox = el('div', { class: 'music-live' });
    return [musicBox];
  }

  // Timed music: runs from memory only, about four times a second. The lists
  // are rebuilt only when the playing cue or the set of finished ones changes.
  function updateMusic() {
    const { tracks } = extras.music;
    const t = clock.time;
    const cue = activeCue(tracks, t);
    const earlier = earlierCues(tracks, t);
    const sig = [cue ? cue.key : '', ...earlier.map((c) => c.key)].join('|');
    if (sig !== musicSig) {
      musicSig = sig;
      const snap = snapshot();
      const scroll = body.scrollTop;
      musicBox.replaceChildren(...liveMusic(cue, earlier));
      body.scrollTop = scroll;
      restore(snap);
    }
    if (nowRefs) {
      const length = cue.end - cue.start;
      const text = formatTime(t - cue.start);
      if (nowRefs.elapsed.textContent !== text) nowRefs.elapsed.textContent = text;
      nowRefs.fill.style.width = `${Math.max(0, Math.min(100, ((t - cue.start) / length) * 100))}%`;
    }
  }

  function liveMusic(cue, earlier) {
    const out = [];
    nowRefs = null;
    if (cue) {
      const elapsed = el('span', { class: 'mn-elapsed' });
      const fill = el('div', { class: 'mn-fill' });
      nowRefs = { elapsed, fill };
      out.push(
        el('div', { class: 'music-heading' }, icon('bars'), 'Now playing'),
        el('div', { class: 'music-now' },
          el('div', { class: 'mn-main' },
            art('mn-art', '', cue.artwork),
            el('div', { class: 'mn-text' },
              el('div', { class: 'mn-title', text: cue.title }),
              cue.artist ? el('div', { class: 'mn-artist', text: cue.artist }) : null,
              cue.album ? el('div', { class: 'mn-album', text: cue.album }) : null)),
          el('div', { class: 'mn-bar' }, fill),
          el('div', { class: 'mn-times' }, elapsed,
            el('span', { class: 'mn-total', text: formatTime(cue.end - cue.start) }))));
    }
    if (earlier.length) {
      out.push(el('div', { class: 'sec-title', text: 'Earlier' }), ...earlier.map((track) => trackRow(track, true)));
    } else if (!cue) {
      out.push(el('div', { class: 'cast-empty', text: 'No music right now' }));
    }
    return out;
  }

  function renderBody() {
    musicSig = null;
    nowRefs = null;
    const views = { cast: castList, trivia: triviaList, music: musicView, crew: crewList };
    body.replaceChildren(...views[current]());
    if (current === 'music' && extras.music.timed) updateMusic();
  }

  function renderTabs() {
    const list = availableTabs();
    if (!list.includes(current)) current = list[0] || 'cast';
    const sig = list.join();
    if (sig !== shownTabs) {
      shownTabs = sig;
      tabsEl.replaceChildren(...list.map((tab) => {
        const node = focusable('button', { class: 'cast-tab', 'data-tab': tab, text: TAB_LABELS[tab] });
        // Focusing a tab selects it, so Left/Right browse the sections.
        node.addEventListener('focus', () => setTab(tab));
        node.addEventListener('click', () => {
          const first = body.querySelector('.focusable');
          if (first) Nav.focus(first);
        });
        return node;
      }));
    }
    for (const node of tabsEl.children) node.classList.toggle('active', node.dataset.tab === current);
  }

  function setTab(tab) {
    if (tab === current || !opened) return;
    current = tab;
    renderTabs();
    renderBody();
  }

  // ---- focus that survives a rebuild ----

  function snapshot() {
    const a = document.activeElement;
    if (!a || !element.contains(a)) return null;
    if (a === backBtn) return { zone: 'back' };
    if (tabsEl.contains(a)) return { zone: 'tab', key: a.dataset.tab };
    return { zone: 'body', key: a.dataset.key, index: [...body.querySelectorAll('.focusable')].indexOf(a) };
  }

  function restore(snap) {
    if (!snap) return;
    const items = [...body.querySelectorAll('.focusable')];
    const target = snap.zone === 'back' ? backBtn
      : snap.zone === 'tab' ? tabsEl.querySelector(`[data-tab="${snap.key}"]`)
        : items.find((n) => n.dataset.key === snap.key) || items[Math.min(snap.index, items.length - 1)];
    (target || tabsEl.querySelector('.active') || backBtn).focus({ preventScroll: true });
  }

  function refresh() {
    if (!opened) return;
    const snap = snapshot();
    const scroll = body.scrollTop;
    renderTabs();
    if (!profile) {
      renderBody();
      body.scrollTop = scroll;
    }
    restore(snap);
  }

  // ---- actor profile ----

  function profileView(person, data, loading) {
    const credits = data.credits || [];
    return el('div', { class: `cast-profile${loading ? ' loading' : ''}` },
      el('div', { class: 'pf-head' },
        art('pf-photo', initials(person.name), data.photo || person.photo),
        el('div', { class: 'pf-id' },
          el('div', { class: 'pf-name', text: person.name }),
          person.character ? el('div', { class: 'pf-role', text: person.character }) : null)),
      data.bio ? el('div', { class: 'pf-bio', text: data.bio }) : null,
      credits.length ? el('div', { class: 'pf-credits' },
        el('div', { class: 'sec-title', text: 'Also in' }),
        el('div', { class: 'credit-row meta-row' }, credits.map((credit) => focusable('button', {
          class: 'credit-card', 'data-key': credit.key,
        },
        art('cc-poster', credit.title, credit.poster),
        el('div', { class: 'cc-title', text: credit.title }),
        [credit.year, credit.kind].filter(Boolean).length
          ? el('div', { class: 'cc-sub', text: [credit.year, credit.kind].filter(Boolean).join(' · ') })
          : null)))) : null);
  }

  function focusProfileEntry() {
    Nav.focus(body.querySelector('.credit-card') || backBtn);
  }

  function openProfile(person, index) {
    const ctl = new AbortController();
    const mine = { ctl, index, key: person.key, scroll: body.scrollTop };
    profile = mine;
    element.classList.add('profile');
    backLabel.textContent = 'Back to cast';
    body.replaceChildren(profileView(person, person, true));
    body.scrollTop = 0;
    focusProfileEntry();
    Promise.resolve()
      .then(() => loadProfile(person, ctl.signal))
      .catch(() => null)
      .then((data) => {
        if (profile !== mine) return; // the viewer already went back, or on to another actor
        const snap = snapshot();
        body.replaceChildren(profileView(person, {
          bio: data?.bio || person.bio,
          photo: data?.photo || person.photo,
          credits: data?.credits || person.credits,
        }, false));
        if (snap && snap.zone === 'body') restore(snap);
        else focusProfileEntry();
      });
  }

  function leaveProfile() {
    const { ctl, index, key, scroll } = profile;
    ctl.abort();
    profile = null;
    element.classList.remove('profile');
    backLabel.textContent = 'Back to player';
    renderBody();
    body.scrollTop = scroll;
    // By who it was: the list may have changed while the profile was open.
    const rows = [...body.querySelectorAll('.cast-row')];
    (rows.find((r) => r.dataset.key === key) || rows[Math.min(index, rows.length - 1)] || backBtn).focus({ preventScroll: true });
  }

  // ---- status line ----

  function renderStatus() {
    const text = `${clock.paused ? 'Paused' : 'Playing'} · ${formatTime(clock.time)}`;
    if (statusText.textContent !== text) statusText.textContent = text;
    status.classList.toggle('paused', clock.paused);
  }

  backBtn.addEventListener('click', () => {
    if (profile) leaveProfile();
    else onClose();
  });

  const panel = {
    element,
    setInfo(next) {
      info = { label: next?.label || 'Cast', people: next?.people || [], crew: next?.crew || [] };
      refresh();
    },
    setExtras(next) {
      extras = {
        trivia: next?.trivia || [],
        music: { timed: !!next?.music?.timed, tracks: next?.music?.tracks || [] },
      };
      refresh();
    },
    availableTabs,
    isOpen: () => opened,
    open() {
      opened = true;
      profile = null;
      element.classList.remove('profile');
      backLabel.textContent = 'Back to player';
      const list = availableTabs();
      current = list.includes('cast') ? 'cast' : (list[0] || 'cast');
      shownTabs = '';
      renderTabs();
      renderBody();
      renderStatus();
      element.removeAttribute('inert');
      element.classList.add('open');
      // The scope's first focus: the first actor (or the section's first
      // item), never the tab bar.
      const first = body.querySelector('.focusable') || tabsEl.querySelector('.active') || backBtn;
      for (const old of element.querySelectorAll('[data-nav-default]')) old.removeAttribute('data-nav-default');
      first.setAttribute('data-nav-default', '');
      return first;
    },
    close() {
      if (profile) profile.ctl.abort();
      profile = null;
      opened = false;
      element.classList.remove('open', 'profile');
      element.setAttribute('inert', '');
    },
    back() {
      if (!profile) return false;
      leaveProfile();
      return true;
    },
    tick(time, paused) {
      clock = { time, paused };
      if (!opened) return;
      renderStatus();
      if (current === 'music' && extras.music.timed && !profile) updateMusic();
    },
    destroy() {
      panel.close();
      element.remove();
    },
  };
  return panel;
}
