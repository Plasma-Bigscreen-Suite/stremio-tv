// Settings: account, streaming server (for torrent addons), subtitles, exit.

import { el, toast, pickerModal, confirmModal } from '../ui.js';
import { Storage } from '../storage.js';
import { oskPrompt } from '../keyboard.js';
import {
  nativeMpvAvailable, HDR_MODES, DOLBY_VISION_MODES, DOLBY_VISION_DELAYS, applyDolbyVisionDelay, dolbyVisionOffered,
  PASSTHROUGH_PRESETS, pauseBurstsSupported,
} from '../mpv-video.js';
import { haAvailable, statusText } from '../homeassistant.js';
import { icon } from '../icons.js';
import { castSummary } from './castmore.js';
import { skipSummary } from './skip.js';

export async function render({ router }) {
  const root = el('div', { class: 'screen' });
  root.append(el('h1', { class: 'screen-title', text: 'Settings' }));

  const list = el('div', { class: 'settings-list' });
  root.append(list);

  function settingItem(title, subText, onClick, opts = {}) {
    const item = el('button', { class: 'focusable list-item setting-item', ...(opts.attrs || {}) },
      el('div', { class: 'setting-text' },
        el('div', { class: 'li-title', text: title }),
        el('div', { class: 'li-sub', text: subText })),
      icon('chevronRight'));
    item.addEventListener('click', onClick);
    list.append(item);
    return item;
  }

  const settings = Storage.getSettings();

  // Account: nothing is stored; importing signs in for that import only.
  settingItem(
    'Stremio account',
    'Import your addon collection from Add-ons → Import from Stremio account. You sign in for the import only; the app keeps no login.',
    () => router.show('addons'),
    { attrs: { 'data-nav-default': '' } }
  );

  // Streaming server
  settingItem(
    'Streaming server URL (for torrent addons)',
    settings.streamingServer
      ? settings.streamingServer
      : 'Not set. Debrid/HTTP streams (AIOStreams) play without this. Set e.g. http://127.0.0.1:11470 if you run Stremio’s streaming server for raw torrents.',
    async () => {
      const v = await oskPrompt({ title: 'Streaming server URL (empty to disable)', value: settings.streamingServer });
      if (v === null) return;
      Storage.setSettings({ streamingServer: v.trim() });
      toast(v.trim() ? 'Streaming server set' : 'Streaming server cleared');
      router.refresh();
    }
  );

  // Subtitle size
  settingItem(
    'Subtitle size',
    `${settings.subtitleSize}%`,
    async () => {
      const chosen = await pickerModal('Subtitle size',
        [75, 100, 125, 150, 200].map((v) => ({ label: v + '%', value: v })),
        { selectedValue: settings.subtitleSize });
      if (chosen !== null) {
        Storage.setSettings({ subtitleSize: chosen });
        document.documentElement.style.setProperty('--cue-size', chosen + '%');
        router.refresh();
      }
    }
  );

  // Trailer previews
  const TRAILER_OPTIONS = [
    { label: 'On, with sound', value: 'sound' },
    { label: 'On, muted', value: 'muted' },
    { label: 'Off', value: 'off' },
  ];
  settingItem(
    'Trailer previews',
    `${(TRAILER_OPTIONS.find((o) => o.value === settings.trailerPreviews) || TRAILER_OPTIONS[0]).label}. ` +
      'Resting on a title on Home for a few seconds plays its trailer from YouTube behind the title card. ' +
      'The Trailer buttons (Home, Discover) work either way.',
    async () => {
      const chosen = await pickerModal('Trailer previews', TRAILER_OPTIONS, { selectedValue: settings.trailerPreviews });
      if (chosen !== null) {
        Storage.setSettings({ trailerPreviews: chosen });
        router.refresh();
      }
    }
  );

  // Cast & more
  settingItem('Cast & more', castSummary(settings), () => router.push('castmore'), { attrs: { 'data-setting': 'cast-more' } });

  // Skip intro and credits
  settingItem('Skip intro and credits', skipSummary(settings), () => router.push('skip'), { attrs: { 'data-setting': 'skip' } });

  // Which rows appear on Home, and in what order.
  settingItem(
    'Home catalogs',
    'Choose which rows appear on Home and in what order.',
    () => router.push('home-catalogs'),
    { attrs: { 'data-setting': 'home-catalogs' } }
  );

  // Audio output (native libmpv player only)
  if (nativeMpvAvailable()) {
    const devices = (await window.shell.mpv.get('audio-device-list')) || [];
    const deviceLabel = (name) => {
      if (!name || name === 'auto') return 'System default (PipeWire/PulseAudio)';
      const d = devices.find((x) => x.name === name);
      return d ? `${d.description} — ${d.name}` : name;
    };
    settingItem('Audio output device', deviceLabel(settings.audioDevice), async () => {
      const options = [{ label: deviceLabel('auto'), value: 'auto' }];
      devices.filter((d) => d.name !== 'auto').forEach((d) => {
        options.push({ label: d.description || d.name, sub: d.name, value: d.name });
      });
      const chosen = await pickerModal('Audio output device', options, { selectedValue: settings.audioDevice || 'auto' });
      if (chosen !== null) {
        Storage.setSettings({ audioDevice: chosen });
        toast('Applies from the next video you play');
        router.refresh();
      }
    });

    const preset = PASSTHROUGH_PRESETS.find((p) => p.value === (settings.audioPassthrough || '')) || PASSTHROUGH_PRESETS[0];
    settingItem(
      'Surround passthrough (Dolby / DTS bitstream)',
      `${preset.label}. Sends the encoded audio to your TV/soundbar untouched. ` +
        'Most reliable with an HDMI ALSA device (alsa/hdmi:…) selected above; volume is then controlled on the soundbar.',
      async () => {
        const chosen = await pickerModal('Surround passthrough',
          PASSTHROUGH_PRESETS.map((p) => ({ label: p.label, value: p.value })),
          { selectedValue: preset.value });
        if (chosen !== null) {
          Storage.setSettings({ audioPassthrough: chosen });
          toast('Applies from the next video you play');
          router.refresh();
        }
      }
    );

    if (await pauseBurstsSupported(window.shell.mpv)) {
      const modes = [
        { label: 'Close the audio', value: 'close',
          sub: 'Nothing can loop; your receiver takes a moment to pick the sound back up after you press play' },
        { label: 'Dolby/DTS pause signal (experimental)', value: 'bursts',
          sub: 'Sends the standard "paused" signal so the receiver stays locked and resumes instantly' },
      ];
      const mode = modes.find((m) => m.value === settings.passthroughPause) || modes[0];
      settingItem(
        'Passthrough pause',
        `${mode.label}. What the soundbar/receiver gets while a Dolby/DTS bitstream is paused or buffering.`,
        async () => {
          const chosen = await pickerModal('Passthrough pause', modes, { selectedValue: mode.value });
          if (chosen !== null) {
            Storage.setSettings({ passthroughPause: chosen });
            toast('Applies from the next video you play');
            router.refresh();
          }
        },
        { attrs: { 'data-setting': 'passthrough-pause' } }
      );
    }
  }

  // HDR video (native shell only)
  if (window.shell?.setHdrMode) {
    const mode = HDR_MODES.find((m) => m.value === settings.hdrMode) || HDR_MODES[0];
    settingItem(
      'HDR video',
      `${mode.label}. Automatic sends HDR10 and HLG titles as HDR when the desktop runs in HDR; ` +
        'otherwise, and with Off, they are converted to SDR.',
      async () => {
        const chosen = await pickerModal('HDR video', HDR_MODES, { selectedValue: mode.value });
        if (chosen !== null) {
          Storage.setSettings({ hdrMode: chosen });
          toast('Applies from the next video you play');
          router.refresh();
        }
      },
      { attrs: { 'data-setting': 'hdr' } }
    );
  }

  // Dolby Vision (only where the box has the external player)
  if (dolbyVisionOffered()) {
    const mode = DOLBY_VISION_MODES.find((m) => m.value === settings.dolbyVision) || DOLBY_VISION_MODES[0];
    settingItem(
      'Dolby Vision',
      `${mode.label}. Automatic plays Dolby Vision titles in a player that takes over the whole screen; ` +
        'with Off they are shown like other HDR titles.',
      async () => {
        const chosen = await pickerModal('Dolby Vision', DOLBY_VISION_MODES, { selectedValue: mode.value });
        if (chosen !== null) {
          Storage.setSettings({ dolbyVision: chosen });
          toast('Applies from the next video you play');
          router.refresh();
        }
      },
      { attrs: { 'data-setting': 'dolby-vision' } }
    );

    // Found by trying: Left and Right step through the values in the row itself, OK lists them.
    const delays = DOLBY_VISION_DELAYS.map((d) => d.value);
    const delay = () => Storage.getSettings().dolbyVisionDelay;
    const describe = () => `${delay()} ms. Left and Right change it. For when the sound comes before the picture ` +
      'in Dolby Vision titles that take over the whole screen.';
    const setDelay = (value) => {
      Storage.setSettings({ dolbyVisionDelay: value });
      applyDolbyVisionDelay(Storage.getSettings());
      item.querySelector('.li-sub').textContent = describe();
    };
    const item = settingItem('Dolby Vision sound delay', describe(), async () => {
      const chosen = await pickerModal('Dolby Vision sound delay', DOLBY_VISION_DELAYS, { selectedValue: delay() });
      if (chosen !== null) setDelay(chosen);
    }, { attrs: { 'data-setting': 'dolby-vision-delay' } });
    item.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!step) return;
      const next = delays[delays.indexOf(delay()) + step];
      // At 0 a new press of Left goes to the menu, as from any other row.
      if (next === undefined && step < 0 && !e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      if (next !== undefined) setDelay(next);
    });
  }

  // Home Assistant (native shell only)
  if (haAvailable()) {
    const item = settingItem('Home Assistant', '', () => router.push('homeassistant'), { attrs: { 'data-setting': 'home-assistant' } });
    const sub = item.querySelector('.li-sub');
    const describe = (status) => {
      const s = Storage.getSettings();
      sub.textContent = s.haEnabled
        ? `${statusText(status, s)}. Sends what you watch to your own MQTT broker.`
        : 'Off. When on, sends what you watch (title, position, poster) to your own MQTT broker, and lets Home Assistant pause or stop playback.';
    };
    describe(await window.shell.homeAssistant.status());
    // Live status while this screen exists; a re-rendered screen subscribes anew.
    const off = window.shell.homeAssistant.onStatus((status) => {
      if (item.isConnected) item._shown = true;
      else if (item._shown) { off(); return; }
      describe(status);
    });
  }

  // Clear watch history
  settingItem('Clear watch history', 'Removes all Continue Watching / Library progress', async () => {
    if (await confirmModal('Clear all watch progress?', { okLabel: 'Clear', danger: true })) {
      localStorage.removeItem('stv.library');
      toast('Watch history cleared');
      router.refresh();
    }
  });

  // Update now (native shell; the box's updater does the work)
  if (window.shell?.update) {
    const version = window.shell.version;
    const idle = `${version ? `Version ${version}. ` : ''}Checks for a new release and installs it now. ` +
      'The new version starts the next time the app is opened.';
    let busy = false;
    const item = settingItem('Update Stremio TV', idle, async () => {
      if (busy) return;
      busy = true;
      const sub = item.querySelector('.li-sub');
      const run = async (force) => {
        sub.textContent = force ? 'Installing the latest release again…' : 'Checking for a new release…';
        const result = await window.shell.update(force);
        sub.textContent = idle;
        return result;
      };
      let result = await run(false);
      // Already the newest: offer to install it again anyway.
      if (result.state === 'current' &&
          await confirmModal(`Stremio TV ${result.detail} is already the newest release.`, { okLabel: 'Install it again', cancelLabel: 'Close' })) {
        result = await run(true);
      }
      if (result.state === 'installed') {
        toast(`Stremio TV ${result.detail} is installed. It starts the next time the app is opened.`, 'info', 8000);
      } else if (result.state === 'unavailable') {
        toast('Updates are not set up on this box. Run the auto-update install command from the README once.', 'error', 8000);
      } else if (result.state === 'failed') {
        toast(result.detail || 'The update failed.', 'error', 8000);
      }
      busy = false;
    }, { attrs: { 'data-setting': 'update' } });
  }

  // About + exit
  settingItem('About', 'Stremio TV — a remote-first Stremio client for Plasma Bigscreen. Addon-protocol compatible (AIOStreams, Cinemeta, …).', () => {});
  settingItem('Exit Stremio TV', 'Close the app and return to the Bigscreen launcher', async () => {
    if (await confirmModal('Exit Stremio TV?', { okLabel: 'Exit' })) {
      if (window.shell?.quit) window.shell.quit();
      else window.close();
    }
  });

  return root;
}
