// Settings → Skip intro and credits: the switch, and where segments are
// looked up beyond the file's own chapters.

import { el, pickerModal } from '../ui.js';
import { Storage } from '../storage.js';
import { icon } from '../icons.js';

const SOURCES = [
  { label: 'IntroDB', value: 'introdb', sub: 'A community database, asked directly. Series with an IMDb id.' },
  { label: 'File chapters only', value: 'chapters', sub: 'Nothing is looked up online.' },
];
const SUMMARY = { introdb: 'IntroDB', chapters: 'file chapters only' };
const sourceOf = (s) => (SUMMARY[s.skipSource] ? s.skipSource : 'introdb');

// One line for the Settings list.
export function skipSummary(s) {
  return s.skipEnabled ? `On · ${SUMMARY[sourceOf(s)]}` : 'Off';
}

export async function render() {
  const root = el('div', { class: 'screen' });
  root.append(
    el('h1', { class: 'screen-title', text: 'Skip intro and credits' }),
    el('p', { class: 'screen-intro', text:
      'Shows a Skip button during intros, recaps and end credits. Chapters in the video file are used first. ' +
      'To find the rest, the title\'s IMDb id with its season and episode number is sent to the service you pick; nothing else is.' }));
  const list = el('div', { class: 'settings-list' });
  root.append(list);

  function item(title, onClick, { trailing, attrs } = {}) {
    const sub = el('div', { class: 'li-sub' });
    const node = el('button', { class: 'focusable list-item setting-item', ...(attrs || {}) },
      el('div', { class: 'setting-text' }, el('div', { class: 'li-title', text: title }), sub),
      trailing || icon('chevronRight'));
    node.addEventListener('click', onClick);
    return { node, sub };
  }

  const pill = el('span', { class: 'toggle-pill' });
  const main = item('Skip button', () => save({ skipEnabled: !Storage.getSettings().skipEnabled }),
    { trailing: pill, attrs: { 'data-nav-default': '', 'data-skip': 'enabled' } });

  const source = item('Find segments with', async () => {
    const chosen = await pickerModal('Find segments with', SOURCES, { selectedValue: sourceOf(Storage.getSettings()) });
    if (chosen !== null) save({ skipSource: chosen });
  }, { attrs: { 'data-skip': 'source' } });

  list.append(main.node);

  function save(patch) {
    Storage.setSettings(patch);
    refresh();
    // Settings waits underneath: keep its summary line true for when Back returns.
    const summary = document.querySelector('[data-setting="skip"] .li-sub');
    if (summary) summary.textContent = skipSummary(Storage.getSettings());
  }

  // Updates in place so focus stays on the row just changed. Rows that do
  // not apply leave the screen.
  function refresh() {
    const s = Storage.getSettings();
    const src = sourceOf(s);
    pill.textContent = s.skipEnabled ? 'On' : 'Off';
    pill.classList.toggle('on', !!s.skipEnabled);
    main.sub.textContent = s.skipEnabled
      ? 'On: the player offers to skip intros, recaps and end credits.'
      : 'Off: the player shows no Skip button and looks nothing up.';
    const chosen = SOURCES.find((o) => o.value === src);
    source.sub.textContent = `${chosen.label}. ${chosen.sub}`;

    if (s.skipEnabled) { if (!source.node.isConnected) main.node.after(source.node); }
    else source.node.remove();
  }

  refresh();
  return root;
}
