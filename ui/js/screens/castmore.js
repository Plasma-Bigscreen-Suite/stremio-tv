// Settings → Cast & more: when the cast preview shows, for how long and on
// which side, what the panel offers, an optional TMDB key, and an optional proxy
// that the TMDB requests go through. Both can be filled in from an AIOStreams account.

import { el, pickerModal } from '../ui.js';
import { Storage } from '../storage.js';
import { oskPrompt } from '../keyboard.js';
import { icon } from '../icons.js';
import { TMDB_ATTRIBUTION } from '../castprovider.js';
import { castProxy } from '../castproxy.js';
import { aioAccount, importCastSettings } from '../aioimport.js';

const AUTO = [
  { label: 'At start and on pause', value: 'both' },
  { label: 'At start only', value: 'start' },
  { label: 'On pause only', value: 'pause' },
  { label: 'Only from the Cast & more button', value: 'manual' },
];
const SECONDS = [3, 5, 8].map((n) => ({ label: `${n} seconds`, value: n }));
const SIDES = [{ label: 'Left', value: 'left' }, { label: 'Right', value: 'right' }];
const PROXIES = [
  { label: 'Directly', value: 'off' },
  { label: 'MediaFlow proxy', value: 'mediaflow' },
  { label: 'AIOStreams proxy', value: 'aiostreams' },
];
const TOGGLES = [
  { key: 'castMovies', title: 'Movies', sub: 'Show Cast & more while watching a movie' },
  { key: 'castSeries', title: 'Series', sub: 'Show Cast & more while watching an episode' },
  { key: 'castTrivia', title: 'Trivia', sub: 'Facts about the scene, when an add-on provides them' },
  { key: 'castMusic', title: 'Music', sub: 'The track playing, when an add-on provides cues' },
  { key: 'castCrew', title: 'Crew', sub: 'Directors, writers and others behind the title' },
];

const labelOf = (options, value) => (options.find((o) => o.value === value) || options[0]).label;

// One line for the Settings list.
export function castSummary(s) {
  if (!s.castEnabled) return 'Off';
  return `On · ${labelOf(AUTO, s.castAuto).toLowerCase()} · ${s.castSeconds} seconds`;
}

// Never show a whole key: the last four characters are enough to recognise it.
const maskKey = (key) => (key ? `Set (ends in ${key.slice(-4)})` : 'Not set');

export async function render() {
  const root = el('div', { class: 'screen' });
  root.append(
    el('h1', { class: 'screen-title', text: 'Cast & more' }),
    el('p', { class: 'screen-intro', text:
      'Recognise an actor, see their character, read a biography and browse other credits without ' +
      'leaving the video. The Cast & more button in the player controls opens it. Off means the player adds nothing.' }));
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
  const pillOf = () => el('span', { class: 'toggle-pill' });
  const setPill = (pill, on) => {
    pill.textContent = on ? 'On' : 'Off';
    pill.classList.toggle('on', on);
  };

  const mainPill = pillOf();
  const main = item('Cast & more', () => save({ castEnabled: !Storage.getSettings().castEnabled }),
    { trailing: mainPill, attrs: { 'data-nav-default': '', 'data-cast': 'enabled' } });

  async function pick(key, title, options) {
    const chosen = await pickerModal(title, options, { selectedValue: Storage.getSettings()[key] });
    if (chosen !== null) save({ [key]: chosen });
  }
  const auto = item('Show automatically', () => pick('castAuto', 'Show automatically', AUTO), { attrs: { 'data-cast': 'auto' } });
  const seconds = item('Preview duration', () => pick('castSeconds', 'Preview duration', SECONDS), { attrs: { 'data-cast': 'seconds' } });
  const side = item('Preview side', () => pick('castSide', 'Preview side', SIDES), { attrs: { 'data-cast': 'side' } });
  const toggles = TOGGLES.map(({ key, title, sub }) => {
    const pill = pillOf();
    const row = item(title, () => save({ [key]: !Storage.getSettings()[key] }), { trailing: pill, attrs: { 'data-cast': key } });
    row.sub.textContent = sub;
    return { key, pill, ...row };
  });
  const tmdb = item('TMDB API key (optional)', async () => {
    const v = await oskPrompt({ title: 'TMDB API key (empty to clear)', value: '' });
    if (v !== null) save({ castTmdbKey: v.trim() });
  }, { attrs: { 'data-cast': 'tmdb' } });
  // Fills in the key and the proxy from the account behind an installed AIOStreams add-on.
  let aioNote = '';
  const aio = item('Get from AIOStreams', async () => {
    const account = aioAccount(Storage.getAddons());
    if (!account) { aioNote = ''; return refresh(); }
    const password = await oskPrompt({ title: `Password of your ${account.name} configuration`, value: '', password: true });
    if (!password) return;
    aioNote = 'Asking AIOStreams…';
    refresh();
    try {
      const got = await importCastSettings({ ...account, password });
      const parts = [got.key && 'the TMDB key', got.proxy && `the ${labelOf(PROXIES, got.proxy)}`].filter(Boolean);
      aioNote = parts.length ? `Filled in ${parts.join(' and ')}.` : 'That account has no TMDB key and no proxy the app can use.';
      save(got.patch);
    } catch (e) {
      aioNote = e.code === 'password' ? 'AIOStreams did not accept that password.'
        : e.code === 'unreachable' ? 'AIOStreams did not answer.' : 'AIOStreams sent an answer the app could not use.';
      refresh();
    }
  }, { attrs: { 'data-cast': 'aio' } });
  const proxy = item('Send TMDB requests', () => pick('castProxy', 'Send TMDB requests', PROXIES), { attrs: { 'data-cast': 'proxy' } });
  const ask = (key, title, options) => async () => {
    const v = await oskPrompt({ title, value: options?.password ? '' : Storage.getSettings()[key] || '', ...options });
    if (v !== null) save({ [key]: v.trim() });
  };
  const proxyUrl = item('Proxy address', ask('castProxyUrl', 'Proxy address'), { attrs: { 'data-cast': 'proxy-url' } });
  const proxyUser = item('Proxy user', ask('castProxyUser', 'Proxy user'), { attrs: { 'data-cast': 'proxy-user' } });
  const proxyPassword = item('Proxy password', ask('castProxyPassword', 'Proxy password (empty to clear)', { password: true }), { attrs: { 'data-cast': 'proxy-password' } });

  const dependent = [auto, seconds, side, ...toggles, aio, tmdb, proxy].map((r) => r.node);
  const note = el('p', { class: 'screen-intro', text: TMDB_ATTRIBUTION });
  list.append(main.node);
  root.append(note);

  function save(patch) {
    Storage.setSettings(patch);
    refresh();
    // Settings waits underneath: keep its summary line true for when Back returns.
    const summary = document.querySelector('[data-setting="cast-more"] .li-sub');
    if (summary) summary.textContent = castSummary(Storage.getSettings());
  }

  // Updates in place so focus stays on the row just changed; the rows below
  // the first one leave the screen while Cast & more is off.
  function refresh() {
    const s = Storage.getSettings();
    setPill(mainPill, !!s.castEnabled);
    main.sub.textContent = s.castEnabled
      ? 'On: the player can show the cast, and more, of what you watch.'
      : 'Off: the player shows nothing extra and asks for nothing.';
    auto.sub.textContent = labelOf(AUTO, s.castAuto);
    seconds.sub.textContent = labelOf(SECONDS, s.castSeconds);
    side.sub.textContent = `${labelOf(SIDES, s.castSide)}. The expanded panel always opens on the left.`;
    toggles.forEach((t) => setPill(t.pill, !!s[t.key]));
    tmdb.sub.textContent = `${maskKey(s.castTmdbKey)}. Photos, characters, crew, biographies and other ` +
      'credits come from TMDB when a key is set; without one the app shows what your add-ons provide.';
    const account = aioAccount(Storage.getAddons());
    aio.sub.textContent = aioNote || (account
      ? `Fills in the TMDB key and the proxy from your ${account.name} configuration. Asks for its password, which is not kept.`
      : 'Needs an AIOStreams add-on: install yours first.');
    const p = castProxy(s);
    const name = labelOf(PROXIES, p?.kind);
    proxy.sub.textContent = !p ? 'Directly. TMDB sees this device’s address.'
      : p.ready ? `${name}. TMDB sees the proxy’s address, not this device’s.`
        : `${name}, not set up yet: it needs ${p.kind === 'aiostreams' ? 'an address, a user and a password' : 'an address and a password'}. Until then nothing is asked of TMDB.`;
    proxyUrl.sub.textContent = `${p?.base || (s.castProxyUrl ? 'Not a web address' : 'Not set')}. ${p?.kind === 'aiostreams'
      ? 'Where your AIOStreams runs.' : 'Where your MediaFlow proxy runs.'}`;
    proxyUser.sub.textContent = `${s.castProxyUser || 'Not set'}. A user from the AIOSTREAMS_AUTH setting of your AIOStreams server.`;
    proxyPassword.sub.textContent = `${s.castProxyPassword ? 'Set' : 'Not set'}. Kept on this device and sent to the proxy with every request.`;
    if (s.castEnabled && !dependent[0].isConnected) list.append(...dependent);
    if (!s.castEnabled) dependent.forEach((n) => n.remove());
    // The proxy's own rows follow its picker, and only while a proxy is picked.
    const wanted = s.castEnabled && p ? [proxyUrl, p.kind === 'aiostreams' && proxyUser, proxyPassword].filter(Boolean).map((r) => r.node) : [];
    for (const r of [proxyUrl, proxyUser, proxyPassword]) if (!wanted.includes(r.node)) r.node.remove();
    wanted.reduce((after, node) => { if (after.nextSibling !== node) after.after(node); return node; }, proxy.node);
  }

  refresh();
  return root;
}
