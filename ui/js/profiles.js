// Profiles: who is watching. Each profile has its own watch progress,
// ratings, search history and recommendations; add-ons and settings are
// shared. Guest keeps nothing and gets no recommendations.
//
// A profile can be locked with a PIN of four arrow presses, so it can be
// entered with any remote. The PIN keeps other people on the sofa out of a
// profile; it is not encryption (the data stays in the app's storage).

import { el, openModal, pickerModal, confirmModal, toast } from './ui.js';
import { Nav } from './nav.js';
import { Profiles } from './storage.js';
import { oskPrompt } from './keyboard.js';
import { icon } from './icons.js';

const PIN_LENGTH = 4;
const ARROWS = { ArrowUp: 'U', ArrowDown: 'D', ArrowLeft: 'L', ArrowRight: 'R' };
const ARROW_GLYPH = { U: '↑', D: '↓', L: '←', R: '→' };

async function pinHash(profileId, pin) {
  const text = `stv:${profileId}:${pin}`;
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  let h = 5381; // no SubtleCrypto (not a secure context): still not the PIN itself
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return 'x' + h.toString(16);
}

// Asks for four arrow presses. Resolves with the PIN ("ULDR"), or null on
// Back. `show` draws the arrows as they are pressed (when choosing a PIN).
export function pinPrompt(title, { show = false } = {}) {
  return new Promise((resolve) => {
    let pin = '';
    let done = false;
    const dots = el('div', { class: 'pin-dots' });
    const draw = () => dots.replaceChildren(...Array.from({ length: PIN_LENGTH }, (_, i) =>
      el('span', { class: `pin-dot${i < pin.length ? ' on' : ''}`, text: show && i < pin.length ? ARROW_GLYPH[pin[i]] : '' })));
    draw();
    const modal = el('div', { class: 'modal pin-modal', tabindex: '-1' },
      el('div', { class: 'modal-title', text: title }),
      dots,
      el('div', { class: 'modal-hint', text: `Press ${PIN_LENGTH} arrows on the remote. Back cancels.` }));
    // Every key belongs to the prompt while it is open; Back closes it.
    const onKey = (e) => {
      if (Nav.isBackKey(e.key)) return false;
      const arrow = ARROWS[e.key];
      if (arrow && !e.repeat && pin.length < PIN_LENGTH) {
        pin += arrow;
        draw();
        if (pin.length === PIN_LENGTH) {
          done = true;
          // let the last dot show before the prompt goes
          setTimeout(() => { handle.close(); resolve(pin); }, 150);
        }
      }
      return true;
    };
    Nav.pushKeyHandler(onKey);
    const handle = openModal(modal, {
      onClose: () => {
        Nav.popKeyHandler(onKey);
        if (!done) resolve(null);
      },
    });
    modal.focus({ preventScroll: true });
  });
}

// True when the profile has no PIN or the right one was entered.
async function unlock(profile, title = `PIN for ${profile.name}`) {
  if (!profile.pin) return true;
  const pin = await pinPrompt(title);
  if (pin === null) return false;
  if (await pinHash(profile.id, pin) === profile.pin) return true;
  toast('Wrong PIN', 'error');
  return false;
}

async function choosePin(profile) {
  const first = await pinPrompt(`New PIN for ${profile.name}`, { show: true });
  if (first === null) return;
  const again = await pinPrompt('Enter it again');
  if (again === null) return;
  if (again !== first) { toast('The two PINs did not match', 'error'); return; }
  Profiles.update(profile.id, { pin: await pinHash(profile.id, first) });
  toast(`${profile.name} is locked with a PIN`);
}

async function addProfile() {
  const name = await oskPrompt({ title: 'Profile name' });
  if (!name || !name.trim()) return null;
  if (Profiles.list().some((p) => p.name.toLowerCase() === name.trim().toLowerCase())) {
    toast('There is already a profile with that name', 'error');
    return null;
  }
  return Profiles.add(name);
}

// Rename, PIN, delete. Anything on a locked profile asks for its PIN first.
async function manage(profile) {
  const options = [
    { value: 'rename', label: 'Rename' },
    { value: 'pin', label: profile.pin ? 'Change PIN' : 'Lock with a PIN', sub: `${PIN_LENGTH} arrow presses on the remote` },
  ];
  if (profile.pin) options.push({ value: 'unpin', label: 'Remove PIN' });
  if (profile.id !== 'main') {
    options.push({ value: 'delete', label: 'Delete profile', sub: 'Removes its watch progress, ratings and search history' });
  }
  const action = await pickerModal(profile.name, options);
  if (!action || !(await unlock(profile))) return;
  if (action === 'rename') {
    const name = await oskPrompt({ title: 'Profile name', value: profile.name });
    if (name && name.trim()) Profiles.update(profile.id, { name: name.trim().slice(0, 24) });
  } else if (action === 'pin') {
    await choosePin(profile);
  } else if (action === 'unpin') {
    Profiles.update(profile.id, { pin: null });
    toast(`${profile.name} is no longer locked`);
  } else if (action === 'delete') {
    if (await confirmModal(`Delete ${profile.name} and everything it watched?`, { okLabel: 'Delete', danger: true })) {
      Profiles.remove(profile.id);
    }
  }
}

// "Who's watching?" Resolves with the profile that was entered, or null when
// it was dismissed (only possible when not `required`). At start-up it is
// required: nothing behind it can be reached until a profile is chosen.
export function chooseProfile({ required = false } = {}) {
  return new Promise((resolve) => {
    const tiles = el('div', { class: 'profile-tiles' });
    const manageBtn = el('button', { class: 'focusable btn' }, icon('settings'), 'Manage profiles');
    const modal = el('div', { class: 'profile-gate' },
      el('h1', { class: 'profile-gate-title', text: 'Who’s watching?' }),
      tiles,
      el('div', { class: 'btn-row' }, manageBtn));
    let chosen = null;

    function tile(name, { glyph, locked, onSelect, current, attrs = {} }) {
      const t = el('button', { class: `focusable profile-tile${current ? ' current' : ''}`, ...attrs },
        el('div', { class: 'profile-avatar' }, glyph, locked ? el('span', { class: 'profile-lock' }, icon('lock')) : null),
        el('div', { class: 'profile-name', text: name }));
      t.addEventListener('click', onSelect);
      return t;
    }

    function enter(profile) {
      Profiles.setActive(profile.id);
      chosen = Profiles.active();
      handle.close();
    }

    function draw(focusId) {
      const active = required ? null : Profiles.active();
      tiles.replaceChildren(
        ...Profiles.list().map((p) => tile(p.name, {
          glyph: el('span', { text: p.name.trim().charAt(0).toUpperCase() || '?' }),
          locked: !!p.pin,
          current: active?.id === p.id,
          attrs: { 'data-profile': p.id, ...((focusId || active?.id || Profiles.list()[0].id) === p.id ? { 'data-nav-default': '' } : {}) },
          onSelect: async () => { if (await unlock(p)) enter(p); },
        })),
        tile('Guest', {
          glyph: icon('user'),
          current: active?.guest,
          attrs: { 'data-profile': 'guest', title: 'Nothing is remembered' },
          onSelect: () => enter({ id: Profiles.GUEST }),
        }),
        tile('Add profile', {
          glyph: icon('plus'),
          attrs: { 'data-profile': 'add' },
          onSelect: async () => {
            const added = await addProfile();
            if (added) { draw(added.id); Nav.focusFirst(modal); }
          },
        }));
    }

    manageBtn.addEventListener('click', async () => {
      const list = Profiles.list();
      const id = list.length === 1 ? list[0].id
        : await pickerModal('Manage which profile?', list.map((p) => ({ label: p.name, value: p.id, sub: p.pin ? 'Locked with a PIN' : undefined })));
      const profile = list.find((p) => p.id === id);
      if (!profile) return;
      const wasActive = Profiles.active()?.id === profile.id;
      await manage(profile);
      // Deleting the profile in use leaves nobody chosen: one has to be
      // entered (through its PIN, if it has one) before this can be left.
      if (wasActive && !Profiles.list().some((p) => p.id === profile.id)) {
        required = true;
        handle.setLocked(true);
      }
      draw();
      Nav.focus(manageBtn);
    });

    draw();
    const handle = openModal(modal, {
      backdropClass: 'profile-gate-backdrop',
      locked: required,
      onClose: () => resolve(chosen),
    });
  });
}
