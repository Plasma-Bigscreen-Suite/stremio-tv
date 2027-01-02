// App bootstrap: screen router with a Back stack, sidebar wiring, first-run
// addon install.

import { Nav } from './nav.js';
import { toast, closeTopModal, hasOpenModal, confirmModal } from './ui.js';
import { installedAddons, installDefaultAddons } from './addons.js';
import { Storage, Profiles } from './storage.js';
import { chooseProfile } from './profiles.js';
import { isPlayerOpen } from './player.js';
import { initHomeAssistant } from './homeassistant.js';
import { initBridgeControl } from './bridgecontrol.js';
import { initPicture } from './picture.js';
import { forgetSavedSession } from './stremio-api.js';

import * as home from './screens/home.js';
import * as discover from './screens/discover.js';
import * as search from './screens/search.js';
import * as detail from './screens/detail.js';
import * as library from './screens/library.js';
import * as foryou from './screens/foryou.js';
import * as addons from './screens/addons.js';
import * as settings from './screens/settings.js';
import * as homeassistant from './screens/homeassistant.js';
import * as homeCatalogs from './screens/home-catalogs.js';
import * as castmore from './screens/castmore.js';
import * as skip from './screens/skip.js';

const MOTION_DELAY_MS = 4000;

const SCREENS = { home, discover, search, detail, library, foryou, addons, settings, homeassistant, castmore, skip, 'home-catalogs': homeCatalogs };
const container = document.getElementById('screens');
const sidebar = document.getElementById('sidebar');

const stack = []; // { name, params, el, returnFocus }

const router = {
  // Sidebar navigation: replace the whole stack.
  async show(name, params = {}) {
    while (stack.length) stack.pop().el.remove();
    await this.push(name, params, { returnFocus: null });
  },

  // Drill-down navigation (e.g. into a detail page).
  async push(name, params = {}, { returnFocus = document.activeElement } = {}) {
    const mod = SCREENS[name];
    if (!mod) return;
    let screenEl;
    try {
      screenEl = await mod.render({ router, params });
    } catch (e) {
      console.error(e);
      toast('Screen failed to load: ' + e.message, 'error');
      return;
    }
    if (stack.length) stack[stack.length - 1].el.classList.add('hidden');
    stack.push({ name, params, el: screenEl, returnFocus });
    container.append(screenEl);
    markSidebar(name);
    Nav.focusFirst(screenEl);
    return screenEl;
  },

  async back() {
    if (stack.length > 1) {
      const popped = stack.pop();
      popped.el.remove();
      const top = stack[stack.length - 1];
      top.el.classList.remove('hidden');
      markSidebar(top.name);
      if (popped.returnFocus && popped.returnFocus.isConnected) Nav.focus(popped.returnFocus);
      else Nav.focusFirst(top.el);
      return;
    }
    if (stack.length === 1 && stack[0].name !== 'home') {
      await this.show('home');
      return;
    }
    // Back on Home: offer to exit (Bigscreen remotes have no other way out).
    if (await confirmModal('Exit Stremio TV?', { okLabel: 'Exit' })) {
      if (window.shell?.quit) window.shell.quit();
      else window.close();
    }
  },

  // Re-render the current screen in place (after settings/addon changes).
  async refresh() {
    const top = stack[stack.length - 1];
    if (!top) return;
    const mod = SCREENS[top.name];
    try {
      const fresh = await mod.render({ router, params: top.params });
      // A remote deep link can push a page while this refresh is fetching.
      if (!stack.includes(top)) return;
      const current = stack[stack.length - 1] === top;
      fresh.classList.toggle('hidden', !current);
      top.el.replaceWith(fresh);
      top.el = fresh;
      // Not from under a dialog: a stream list opened meanwhile keeps focus
      // (it comes back to this screen when the dialog closes).
      if (current && Nav.scopeDepth() === 0) Nav.focusFirst(fresh);
    } catch (e) {
      console.error(e);
    }
  },

  current: () => stack[stack.length - 1]?.name || null,
};

function markSidebar(name) {
  sidebar.querySelectorAll('.sidebar-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.screen === name);
  });
}

function wireSidebar() {
  sidebar.querySelectorAll('.sidebar-item[data-screen]').forEach((b) => {
    b.addEventListener('click', () => router.show(b.dataset.screen));
  });
  sidebar.querySelector('[data-action="profiles"]').addEventListener('click', () => switchProfile());
}

// The rail shows whose profile it is; Guest has no For You.
function showProfile() {
  const profile = Profiles.active();
  document.getElementById('sidebar-profile').textContent = profile.name;
  sidebar.querySelector('[data-screen="foryou"]').hidden = !!profile.guest;
}

// "Who's watching?": at start-up when there is a choice to make (required),
// and from the rail at any time. Everything on screen belongs to a profile,
// so a change starts over from Home.
async function switchProfile({ required = false } = {}) {
  const before = Profiles.active().id;
  const chosen = await chooseProfile({ required });
  showProfile();
  if (required || (chosen && chosen.id !== before) || Profiles.active().id !== before) await router.show('home');
}

// Type-anywhere search: pressing a printable key on any screen (outside the
// player, menus, the on-screen keyboard and Search itself, which register their own
// higher-priority handlers) jumps straight into Search with that character.
function typeToSearch(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.key.length !== 1 || e.key === ' ') return false;
  if (hasOpenModal() || isPlayerOpen()) return false;
  router.show('search', { autoOpen: true, initialQuery: e.key });
  return true;
}

async function boot() {
  Nav.init();
  Nav.pushKeyHandler(typeToSearch);
  Nav.setBackHandler(() => {
    if (hasOpenModal()) { closeTopModal(); return; }
    if (isPlayerOpen()) return; // the player consumes its own back presses
    router.back();
  });
  wireSidebar();
  initHomeAssistant();
  initPicture();
  forgetSavedSession();
  // Re-render the underlying screen when playback ends so Resume buttons and
  // Continue Watching rows reflect the new progress.
  document.addEventListener('player:closed', () => router.refresh());

  // First run: pull in the default catalog/subtitle addons.
  if (!installedAddons().length && !localStorage.getItem('stv.firstRunDone')) {
    toast('First start — installing default addons (Cinemeta)…');
    await installDefaultAddons();
    localStorage.setItem('stv.firstRunDone', '1');
    if (!installedAddons().length) {
      toast('Could not reach the default addons. Check your network, then use “Restore default addons” in Add-ons.', 'error', 8000);
    }
  }

  // One unlocked profile: straight in. Otherwise ask who is watching first.
  if (Profiles.startup()) {
    await router.show('home');
    showProfile(); // after Home: touching the rail first would draw focus to it
  } else {
    await switchProfile({ required: true });
  }
  initBridgeControl(router);
  // Focus animations wait until startup has settled (see .motion in tv.css).
  setTimeout(() => document.documentElement.classList.add('motion'), MOTION_DELAY_MS);
}

window.stremioTV = { router, Storage, Profiles }; // handy for debugging from devtools
// The native Qt shell builds window.shell asynchronously over QWebChannel.
// Don't wait forever if the bridge never comes up: boot with HTML5 playback.
Promise.race([
  window.shellReady || Promise.resolve(),
  new Promise((resolve) => setTimeout(resolve, 5000)),
]).then(boot);
