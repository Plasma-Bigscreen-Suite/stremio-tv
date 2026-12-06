### 0.9.0
- **Profiles.** Each profile has its own Continue Watching, library, ratings and search history. Open **Profile** in the nav rail to switch or add one; what you had before stays with the first profile. With more than one profile the app asks **Who's watching?** when it starts.
- **PIN lock with the arrow keys.** In **Manage profiles** a profile can be locked with four arrow presses on the remote. It keeps the rest of the house out of a profile; it is not encryption.
- **Guest.** A profile that saves nothing: no watch progress, no ratings, no search history.
- **For You.** A new tab with titles picked from what the profile watched and how it rated them. **Like** or **Dislike** a title on its page; pick a genre chip to see only that genre. Everything is worked out on the box. Guest has no For You.
- **Other apps get the speakers.** Switching to another app pauses playback and now closes the audio device, Dolby/DTS passthrough included, so the app in front has sound.
- **Resume goes straight back into the stream you were watching.** **Other streams**, next to Resume on Home and on the title page, picks a different one, and comes up by itself when the old stream is gone.
- **Discover: OK asks what to do.** **Play** (the default), **Play trailer** or **Details**, instead of a Trailer button under the poster.
- **Episode pictures everywhere.** An episode whose picture is missing or broken now gets the standard one for that episode, or the show's backdrop. Seasons that are only announced, with no air dates, are no longer listed.
- Right on the last season no longer jumps into the episode list.
- **Automatic updates (optional).** One command sets the box up to install new releases by itself, once a day; see *Automatic updates* in the README. Releases now list SHA-256 checksums.
- **Seen by the desktop's media controls.** Stremio TV is now an MPRIS player: the Plasma media controls and other tools show the title, the episode and the position, and can pause, resume, seek and stop.

---

### 0.8.1
- **Built-in player updated to mpv 0.42.0.** Among its fixes, Dolby TrueHD passthrough recovers cleanly after seeking. The Dolby/DTS pause signal from 0.8.0 is carried over to it, and is now also proposed to the mpv project ([mpv#18771](https://github.com/mpv-player/mpv/pull/18771)).

---

### 0.8.0
- **Dolby/DTS pause signal (experimental).** New in *Settings → Passthrough pause*: instead of closing the audio while a Dolby/DTS bitstream is paused or buffering, the app can send the standard "paused" signal (IEC 61937 pause bursts, as Kodi does). Your receiver then stays locked and goes quiet, with no loop and no wait for the sound to come back when you press play. It's off by default while it's being tried on more receivers; if yours clicks, drops out or loops with it, switch back to **Close the audio**.
- The app's built-in mpv now carries a small patch that adds this. We'll offer it to the mpv project too.

---

### 0.7.1
- **No more looping audio on pause with Dolby passthrough over PipeWire.** With *Surround passthrough* on and the default audio device, pausing could replay the last half second of sound over and over. The audio output is now closed while paused and reopened when you press play. Your receiver may take a moment to pick the sound back up. Short buffering hiccups leave it alone; a stall that lasts more than 2 seconds closes it too.
- **"This stream is too big for your connection."** When a stream keeps stopping to buffer, the player compares your download speed with the stream's bitrate. If no reasonable wait would let it play through, it offers once to find a smaller stream. The stream list then shows the largest file size your connection plays smoothly, and the new stream starts where you were.
- **Stats for nerds** has a new *Plays through* line: whether the stream keeps up with your connection, and if not, how long you'd have to wait or that it never will.

---

### 0.7.0
- **No more beeping while buffering or paused.** On some HDMI setups (and receivers playing Dolby/DTS passthrough) pausing, or the video stopping to buffer, left a harsh beep looping until playback resumed. The audio output now gets silence instead.
- **Stats for nerds.** Press **Stats** in the player controls, or the remote's **Info** key, for a see-through panel over the video. It shows resolution and codec, whether the GPU or the CPU is decoding, dropped frames, connection speed next to the bitrate the stream needs, buffer health and connection graphs, stalls, and CPU/GPU load. A line at the top says what's wrong: a network that's too slow, a decoder or GPU that can't keep up, or "playing smoothly". The video keeps playing and the remote works as usual while it's open. It stays on for the next video until you turn it off.
- Your Stremio account is no longer remembered after importing addons. You sign in only for the import, and a sign-in saved by 0.6.1 or earlier is ended when the app starts.

---

### 0.6.1
- **Smoother row changes.** Moving up or down on Home now glides the rows into place instead of jumping, and the title card fades out in step.
- **Trailers on every Home row.** Rest on a title in any row and, once its trailer starts, the rows slide down so the title card can show it above your row. Move on and they slide back.
- **Trailer buttons.** The Home title card has a **Trailer** button next to Play and Details, and in Discover the focused poster shows one (press Down to reach it). Both play the trailer full screen with sound; any key brings you back. Discover no longer starts trailers by itself.

---

### 0.6.0
- **Trailer previews.** Rest on a title for a few seconds and its trailer plays. On Home's first row it plays behind the title card and keeps playing while you're on Play or Details; elsewhere on Home and in Discover it fills the screen behind the title's name. Any key brings the screen back (OK also opens the title). Choose with sound, muted or off in **Settings → Trailer previews**.
- **Rows that stay in the middle.** On Home the row you're on now slides to the middle of the screen, with the one above it still in view, all the way to the last row. On the first row (Continue Watching) the title card is back above it, with Play and Details right over the row.
- **Animated focus.** The focused poster grows bigger, with a short zoom as you move between titles, on Home, Discover, Library and Search. It starts a few seconds after launch, which keeps clear of the web view crash fixed in 0.3.1.
- Down on the last row of Home, or at the end of Discover, no longer jumps to the nav rail.

---

### 0.5.0
- **More of Home at once.** Move down past the first row and the title card at the top fades away; the rows slide up so three of them fill the screen. Go back up to the first row and the title card returns. Posters on Home are a little smaller so the three rows fit.
- **New rows on Home.** New Releases (this year's movies and series from Cinemeta) now load instead of being skipped, and there are genre rows for Drama, Comedy, Action, Thriller and Sci-Fi.
- **Next episode dates.** Series show when their next episode airs (e.g. "Next episode S2 E3 · Friday, Nov 6") on the title page and the Home title card, and as a badge on Continue Watching.
- Fix focus leaving the nav rail: pressing Left on the rail could jump back into a row and scroll it, and Up/Down at its ends could drop into the content. The rail now holds focus until you press Right.

---

### 0.4.0
- **Home Assistant.** Optional, off by default: Stremio TV can show what is playing in Home Assistant (state, title and episode, position, duration, % watched, poster) and take play/pause, stop and skip ±30 s from it. It uses your own MQTT broker (e.g. the Mosquitto add-on) with MQTT Discovery, so a "Stremio TV" device appears in HA by itself, and HA shows it offline the moment the app quits or crashes.
- Set it up in **Settings → Home Assistant**: scan a QR code and type the broker login on your phone (the broker address is filled in when Home Assistant is found on your network), or enter it with the on-screen keyboard. Both end in a connection test. See the README for the entities and an example automation.

---

### 0.3.1
- Fix the screen occasionally reloading by itself while browsing. Focusing a poster or episode card could crash the web view on some systems, mostly with software rendering; card focus now changes instantly instead of animating.
- The native Qt + libmpv app is now the only build: the old Electron version and its install script are gone. Install from the Flatpak bundles on this page.

---

### 0.3.0
- **New look.** Redesigned for the 10-foot screen in the style of current streaming apps: near-black background, one accent colour, the Inter font (bundled), larger rounded cards, and a 5% TV-safe margin.
- **Home hero.** The focused title's backdrop, logo, year · runtime · rating · genres and synopsis fill the top of Home and follow focus along the rows. Play and Details are one press Up.
- **Poster rows.** Focused posters grow with a soft glow, and the title shows only on the focused card. Continue Watching uses wide backdrop cards with a progress bar and time left.
- **Slim nav rail.** Icons only; labels slide in when it has focus, and Left always lands on the current screen's item. All icons are now drawn as SVG, so nothing shows up as an empty box on TV boxes without emoji fonts (this fixes the Library icon).
- **Title page.** Full-screen backdrop, logo, fact chips and Play/Resume. Series get season chips and episode cards with thumbnail, runtime, air date and progress; Play starts S1 E1 when there's nothing to resume.
- **Search.** Top matches you can reach from the keyboard with →, and your recent searches while the query is empty.
- Search, Discover, Library, Settings, Add-ons, dialogs and the player controls restyled to match. Posters load lazily, and animations stay light for low-power boxes.

---

### 0.2.3
- Fix the video not showing while it plays (audio and the clock ran, but the stream picker stayed on screen). The UI's last frame was never cleared once the page went see-through; the web view now stays opaque until playback starts.
- Fix the video being drawn upside down.
- Diagnostics for TV boxes, no rebuild needed: `STREMIO_TV_MPV_LOG=v` for verbose mpv logs, `STREMIO_TV_MPV_OPTIONS="hwdec=no"` to override mpv options. The log now names the GPU and, for each video, the decoder in use.
- The end-to-end test now checks real picture content and real audio output (PulseAudio in the test container).

---

### 0.2.2
- Fix video playing hidden behind the stream-selection dialogs.
- Stop duplicate addon searches from being fired.
- Remote navigation and addon/stream list UI tweaks.

---

### 0.2.1
- First release built from `main`. The app itself is unchanged from 0.2.0.
- Releases are now published only for tags on `main`, after the end-to-end, UI and Flatpak checks pass.
- Dependabot now keeps npm and GitHub Actions dependencies up to date, auto-merging minor and patch updates once CI passes.

---

First release of the **native Stremio TV shell**. It uses the same remote-first UI as before, but plays video through embedded **libmpv** in a native Qt 6 Wayland window instead of Chromium's `<video>`.

### What's new compared with the Electron build
- **Codecs:** H.264, HEVC, AV1, VP9 and anything else FFmpeg handles. MKV, HLS and DASH play natively, with VAAPI hardware decoding where available.
- **Audio tracks:** real track switching in single-file MKVs. The audio menu shows codec and channels, and **what actually reaches the TV**, e.g. `EAC3 bitstream passthrough`.
- **Surround passthrough (experimental):** *Settings → Surround passthrough* sends AC3, E-AC3 (incl. Atmos), DTS, TrueHD and DTS-HD to the TV or soundbar untouched. Pick the HDMI ALSA device in *Settings → Audio output device* for the most reliable result. Not yet validated on real TV/soundbar hardware.
- **Subtitles:** embedded tracks and subtitle addons, rendered by mpv with full ASS styling.
- Same behaviour as before: always fullscreen, pauses on focus loss, keeps the screen awake only while playing.

### Install (Flatpak)
Download the bundle for your box (`x86_64` for most mini PCs, `aarch64` for ARM boards), then:

```bash
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install --user ./stremio-tv-x86_64.flatpak
flatpak run io.github.shreyasajj.StremioTV
```

Flatpak pulls the KDE 6.10 runtime and the QtWebEngine base from Flathub on first install. The app then appears in the Plasma Bigscreen launcher.

Your addons and watch progress from the Electron build are **not** carried over: the native shell keeps its own storage. Re-add addons via *Add-ons → Import from Stremio account*.
