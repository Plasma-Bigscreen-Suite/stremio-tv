// Settings → Skip intro and credits: the switch, where segments are looked up
// beyond the file's own chapters, and the sign-in for an AIOStreams instance.

import { el, pickerModal } from '../ui.js';
import { Storage } from '../storage.js';
import { oskPrompt } from '../keyboard.js';
import { icon } from '../icons.js';

const SOURCES = [
  { label: 'IntroDB', value: 'introdb', sub: 'A community database, asked directly. Series with an IMDb id.' },
  { label: 'My AIOStreams', value: 'aiostreams', sub: 'Your own instance asks IntroDB, AniSkip and others for you.' },
  { label: 'File chapters only', value: 'chapters', sub: 'Nothing is looked up online.' },
];
const SUMMARY = { introdb: 'IntroDB', aiostreams: 'AIOStreams', chapters: 'file chapters only' };
const sourceOf = (s) => (SUMMARY[s.skipSource] ? s.skipSource : 'introdb');

// One line for the Settings list.
export function skipSummary(s) {
  return s.skipEnabled ? `On · ${SUMMARY[sourceOf(s)]}` : 'Off';
}

// The address as the lookup wants it: with a scheme, and without the
// trailing slash or the /jellyfin part people copy from other apps.
export function cleanAioUrl(input) {
  let url = String(input || '').trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  return url.replace(/\/+$/, '').replace(/\/jellyfin$/i, '').replace(/\/+$/, '');
}

const FIELDS = {
  skipAioUrl: { title: 'AIOStreams address (e.g. https://aiostreams.example.com)', clean: cleanAioUrl },
  skipAioUser: { title: 'Configuration UUID or alias', clean: (v) => v.trim() },
  // Never shown again once saved: the keyboard starts empty.
  skipAioPassword: { title: 'Configuration password (empty to clear)', password: true, clean: (v) => v },
};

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

  async function edit(key) {
    const field = FIELDS[key];
    const value = field.password ? '' : Storage.getSettings()[key];
    const v = await oskPrompt({ title: field.title, password: !!field.password, value });
    if (v !== null) save({ [key]: field.clean(v) });
  }
  const aioUrl = item('AIOStreams address', () => edit('skipAioUrl'), { attrs: { 'data-skip': 'aio-url' } });
  const aioUser = item('Configuration UUID or alias', () => edit('skipAioUser'), { attrs: { 'data-skip': 'aio-user' } });
  const aioPassword = item('Configuration password', () => edit('skipAioPassword'), { attrs: { 'data-skip': 'aio-password' } });
  const aioRows = [aioUrl, aioUser, aioPassword].map((r) => r.node);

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
    const aioReady = s.skipAioUrl && s.skipAioUser && s.skipAioPassword;
    const chosen = SOURCES.find((o) => o.value === src);
    source.sub.textContent = src === 'aiostreams' && !aioReady
      ? 'My AIOStreams. It needs its address, configuration and password below before it can be asked.'
      : `${chosen.label}. ${chosen.sub}`;
    aioUrl.sub.textContent = s.skipAioUrl || 'Not set';
    aioUser.sub.textContent = s.skipAioUser || 'Not set';
    aioPassword.sub.textContent = s.skipAioPassword ? 'Set' : 'Not set';

    if (s.skipEnabled) { if (!source.node.isConnected) main.node.after(source.node); }
    else source.node.remove();
    if (s.skipEnabled && src === 'aiostreams') { if (!aioRows[0].isConnected) list.append(...aioRows); }
    else aioRows.forEach((n) => n.remove());
  }

  refresh();
  return root;
}
