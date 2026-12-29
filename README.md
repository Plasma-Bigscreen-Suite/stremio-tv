# Stremio TV

A **TV-first Stremio client** built for [KDE Plasma Bigscreen](https://invent.kde.org/plasma/plasma-bigscreen)
and other remote-controlled Linux boxes.

Stremio's official desktop apps (stremio-web / stremio-linux-shell) are designed for a
mouse. This app speaks the same **Stremio addon protocol** — so all your addons,
including **AIOStreams**, work exactly the same — but the whole interface is built for a
remote: arrow keys, OK, and Back are all you need.

![Home: poster rows from your addons](docs/screenshots/home.jpg)

| | |
| --- | --- |
| ![Title page](docs/screenshots/detail.jpg) | ![Search with top matches](docs/screenshots/search.jpg) |
| **Title page** — Play / Resume, seasons and episodes | **Search** — results while you type; → jumps into the matches |
| ![Player controls over the video](docs/screenshots/player.jpg) | |
| **Player** — libmpv video under the remote-friendly controls (test pattern) | |

<sub>Screenshots show public-domain films, with metadata and artwork from Cinemeta.</sub>

## Features

- **Always fullscreen** — a kiosk-style window; if the compositor drops fullscreen it re-enters it.
- **100% arrow-key navigable** — a spatial-navigation engine drives every screen; nothing needs a pointer.
- **Nav rail** — press **Left** from anywhere to reach Search / Home / Discover / For You / Library / Add-ons / Settings / Profile.
- **Full addon support** — install any addon by manifest URL (AIOStreams, Torrentio, Cinemeta, …) or
  **import your addon collection from your Stremio account**.
- **YouTube-TV-style player**:
  - **OK** → play/pause
  - **Left/Right** → seek −10s/+10s; repeated presses accelerate to 30s/60s/120s steps
  - **Up/Down** → show the control row (Pause · Skip · Subtitles · Audio · Speed · Cast & more · Stats · Next episode)
  - **Cast & more** → for movies and episodes, the billed cast shows for a few seconds when a
    title starts and while you pause it, and the button opens a panel on the left with the cast,
    trivia, music and crew while the video keeps playing. It works from the names your add-ons
    already send; photos, roles, biographies and other credits need an optional TMDB key or an
    add-on that serves them (see [docs/cast-and-more.md](docs/cast-and-more.md)). Settings →
    Cast & more turns it off, changes when it shows, and can send the TMDB requests through
    your own MediaFlow or AIOStreams proxy (Get from AIOStreams fills in the key and the proxy
    from your AIOStreams account)
  - **Skip intro / recap / credits** → while one of them plays, a Skip button appears bottom
    right: **OK** skips for the first 8 seconds, after that OK is play/pause again and the
    button waits in the control row (**Back** puts it away). On the credits of an episode that
    has a next one it reads **Next episode**. It reads named chapters in the video file first;
    for series with an IMDb id it also asks [IntroDB](https://introdb.app), sending only the
    IMDb id, season and episode number. Settings → Skip intro and credits turns it off or
    limits it to file chapters (see
    [docs/watched-bars-and-skip-design.md](docs/watched-bars-and-skip-design.md))
  - **Stats** (or the remote's **Info** key) → *Stats for nerds*, a see-through panel over the
    video: resolution, codec, GPU or CPU decoding, dropped frames, connection speed against the
    stream's bitrate, buffer health, stalls, CPU/GPU load, whether it can play through without
    stopping, and a line saying whether buffering is down to the network or the box. A stream
    too big for the connection gets an offer to switch to a smaller one
  - **Back** → hide controls / stop playback (progress is saved)
- **Home in three lanes** — the focused row slides to the middle of the screen with the one above
  still in view; on the first row (Continue Watching) the title card is back above it. Focused
  posters grow with a short animation, on Home and Discover alike.
- **Home catalogs** — choose which rows appear on Home and in what order: **Continue Watching**,
  the genre rows and every catalog from your addons (**Settings → Home catalogs**). With nothing
  chosen, Home keeps the old order (Continue Watching, the first eight catalogs, then the genre
  rows); a chosen row list is shown in full. Turning a catalog off also turns off the genre rows
  it provides. Once rows are chosen, a newly installed addon's catalogs stay off Home until they
  are turned on; the rows of an addon that is removed come back when it is installed again.
- **Trailers** — rest on a title on Home for a few seconds and its trailer plays behind the title
  card (on lower rows the rows slide down to make room, and back when you move on). A **Trailer**
  button in the title card plays it full screen; any key returns. In Discover, **OK** on a title
  asks: **Play** (the default), **Play trailer** or **Details**. Previews play with sound, muted
  or not at all (**Settings → Trailer previews**).
- **Continue Watching** — progress is stored locally; resume from Home, Library, or the title page.
  Resume goes straight back into the stream you were watching; **Other streams** next to it
  picks a different one (and comes up by itself if that stream is gone).
- **Profiles** — each profile has its own Continue Watching, library, ratings and search history.
  Pick one from the **Profile** entry in the nav rail; with more than one profile (or a locked
  one) the app asks **Who's watching?** at start-up. A profile can be locked with a **PIN of four
  arrow presses** on the remote (**Manage profiles**). The PIN keeps other people in the house
  out of a profile; it is not encryption. **Guest** saves nothing: no watch progress, no ratings,
  no search history.
- **For You** — recommendations from what the profile watched and how it rated it. **Like** or
  **Dislike** a title on its page; For You weighs the genres of what you finished, liked or
  disliked and ranks catalog titles you haven't seen. Pick a genre chip to see only that genre.
  Everything is worked out on the box. Guest has no For You.
- **Makes room for other apps** — switching to another app pauses playback and closes the audio
  device, so the app in front has the speakers, Dolby/DTS passthrough included. A program that
  needs only the sound, such as a cast, can ask for the device too
  ([docs/bigscreen-bridge.md](docs/bigscreen-bridge.md)).
- **Subtitles** — embedded tracks plus subtitle addons (e.g. OpenSubtitles), with adjustable size.
- **Search built for the remote** — the on-screen keyboard sits next to a **Top matches** list
  that updates as you type: press **Right** to move into it and **OK** to open a title, no need
  to press Done. Full result rows sit below. With an empty query you get your **recent
  searches** (OK runs one again). Press any letter on any screen (physical/HDMI-CEC keyboard)
  to land in Search with it typed; **Backspace deletes**, and you can **paste** with Ctrl+V or
  the keyboard's Paste key — handy for long AIOStreams URLs.
- **Series support** — season picker, episode list, auto "next episode" (binge groups auto-pick the same source).
  Every episode you played keeps its own progress bar in the season list: full once you watched
  it to the end (90 %, or into the credits), otherwise up to where you stopped.
- **Home Assistant** — optional: shows what is playing in Home Assistant and lets it pause, play or stop (see below).
- **Shows up as a media player** — desktop tools that speak MPRIS (the Plasma media controls, `playerctl`, Plasma Ambient) see what is playing and can pause, resume, seek and stop it.

## Install

Stremio TV is a native Qt 6 app with embedded **libmpv** playback. Download the Flatpak
for your box from the [Releases page](https://github.com/shreyasajj/stremio-tv/releases)
(`x86_64` for most mini PCs, `aarch64` for ARM boards), then:

```bash
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install --user ./stremio-tv-x86_64.flatpak
flatpak run io.github.shreyasajj.StremioTV
```

It shows up in the app launcher as **Stremio TV** (a tile in Plasma Bigscreen). Runs on
Linux with Plasma Bigscreen or any Wayland/X11 desktop; the app is always fullscreen.
To build from source, see [native/README.md](native/README.md).

### Automatic updates

A bundle installed this way does not update by itself. To have the box follow new releases:

```bash
curl -fsSL https://raw.githubusercontent.com/Plasma-Bigscreen-Suite/stremio-tv/main/native/packaging/auto-update/install.sh | sh
```

This installs a small updater in `~/.local/bin` and a systemd user timer that runs it once a
day and ten minutes after start-up. It compares the installed version with the latest release,
downloads the bundle for the box, checks it against the release's `SHA256SUMS` and installs
it. Playback is not interrupted: the new version starts the next time the app is opened.
To update right away, open **Settings → Update Stremio TV** in the app, or run
`stremio-tv-update` on the box. If the newest release is already installed, the app offers to
install it again; `stremio-tv-update --force` does the same from a terminal. The app only leaves
a request in its own cache folder, which the updater watches: it gets no extra permission.
`journalctl --user -u stremio-tv-update` shows what the updater did, and the install script with
`--remove` turns it off. If the release checksum is
unavailable or incorrect, the updater leaves the installed version in place and retries on
the next timer run. Rerun the install command above to replace an older updater script; one
installed before the Settings row existed does not answer it.

## First start & AIOStreams

1. On first start the app installs the default **Cinemeta** (catalogs/metadata) and
   **OpenSubtitles** addons.
2. Open **Add-ons** in the left nav rail → **Add addon by URL** → enter your AIOStreams manifest
   URL (the `https://…/manifest.json` link from your AIOStreams configuration page —
   `stremio://` links work too).
   Or use **Import from Stremio account** to pull everything you already have configured.
3. Pick anything from Home/Discover/Search → **Play** → choose an AIOStreams result.

Debrid/direct HTTP streams play natively. **Raw torrent streams** (`infoHash` results,
e.g. Torrentio without debrid) need Stremio's streaming server: run it somewhere
(`stremio-service` provides it on port 11470) and set its URL in **Settings → Streaming
server URL** (e.g. `http://127.0.0.1:11470`).

## Remote / key mapping

| Key                                   | Action                                    |
| ------------------------------------- | ----------------------------------------- |
| Arrow keys                            | Move focus / seek (in player)             |
| Enter / OK / Select                   | Activate / play-pause                     |
| Esc / Backspace / Back                | Go back / hide player controls / exit app |
| Play-Pause / Stop / FF / RW media keys| Player control from anywhere              |
| Info / I                              | Stats for nerds (in player)               |

Most TV remotes (HDMI-CEC via `cec-ctl`, Bluetooth remotes, air mice) present these as
regular keyboard keys, which is all the app listens for.

## Focus & power behavior

- **Losing focus pauses playback.** If you switch to another app (or the window is
  hidden), the video pauses immediately — no decoding, no stream downloading, no audio
  behind whatever is now on screen. It stays paused when you come back; press **OK** to
  resume from the paused overlay.
- **The screen stays awake only while playing.** A power-save blocker is held during
  playback and released the moment you pause or stop, so the box can blank/sleep normally
  otherwise.

## Do I need the Stremio streaming server (backend)?

**Usually no.** In official Stremio, the UI and playback are separate pieces (the
streaming-server backend downloads/serves the stream, and on desktop an external player
process plays it) — which is why a crashed frontend there can leave audio playing.
Stremio TV has no such split: the video plays inside the app's own window, in the same
process tree. If the app closes or crashes, playback dies with it, and losing focus
pauses it (see above). There is no separate service to install, start, or leak resources.

The one thing the backend provides that this app doesn't is a **torrent engine**. Streams
that are direct HTTP links — everything AIOStreams/debrid returns — play natively. Only
if you want addons that return raw torrent `infoHash` results (e.g. Torrentio without
debrid) do you need Stremio's streaming server running somewhere, with its URL set in
**Settings → Streaming server URL**.

## Codec notes

Playback goes through libmpv/FFmpeg: H.264, HEVC, AV1, VP9 and the rest, in MKV, MP4,
HLS or DASH, with VAAPI hardware decoding where the box supports it. Audio track
switching works in single-file MKVs, and **Settings → Surround passthrough** can send
Dolby/DTS untouched to a TV or soundbar.

## Home Assistant

Stremio TV can tell Home Assistant what is playing and take play/pause/stop from it, over
MQTT with HA's **MQTT Discovery**: a **Stremio TV** device appears in HA on its own, no
custom integration needed. It needs an MQTT broker; most HA setups already have one (the
**Mosquitto broker** add-on). It is **off by default**; when on, it sends what you watch to
your own broker on your network, and nowhere else.

**Set it up** in **Settings → Home Assistant**, either way:

- **Set up with phone** — the TV shows a QR code (and the same link as text). Scan it, and a
  small form opens on your phone: enter the broker address, port (`1883`), username and
  password. The address is pre-filled with your HA host when the TV finds it on the network.
  The TV connects and shows *Connected* or the broker's error on both screens. The page only
  exists while that TV screen is open, needs the one-time code in the link, works on your
  home network only, and closes after 5 minutes or once connected.
- **Enter manually** — type the same four fields with the on-screen keyboard (the Paste key
  and a physical keyboard work too).

Both end in a connection test, and each field can be changed on its own later, as can the
**box name** (default `living_room`, used in the topics). A dedicated broker login (e.g. a
`stremio-tv` user; with the Mosquitto add-on, a non-admin HA user) is easiest to revoke.

**What shows up in HA:**

| Entity | What |
| --- | --- |
| `sensor.stremio_tv_state` | `playing` / `paused` / `idle`; unavailable when the app is not running |
| `sensor.stremio_tv_title` | movie or series name; attributes `episode` (e.g. S01E02), `type`, `imdb_id` |
| `sensor.stremio_tv_position`, `sensor.stremio_tv_duration` | seconds |
| `sensor.stremio_tv_progress` | % watched |
| `image.stremio_tv_poster` | the poster, for a picture card |
| `button.stremio_tv_play_pause`, `button.stremio_tv_stop`, `button.stremio_tv_skip_forward` | control (skip = +30 s) |

The state is updated on every play/pause/seek and every 15 s while playing, as retained
JSON on `stremio_tv/<box>/state`. `stremio_tv/<box>/availability` is `online`, and the
broker switches it to `offline` itself if the app quits or crashes. Commands go to
`stremio_tv/<box>/command`: `play`, `pause`, `toggle`, `stop`, `seek:+30`, `seek:-30`.

Example: pause the movie when the doorbell rings.

```yaml
- alias: Doorbell pauses the movie
  triggers:
    - trigger: state
      entity_id: binary_sensor.doorbell
      to: "on"
  conditions:
    - condition: state
      entity_id: sensor.stremio_tv_state
      state: playing
  actions:
    - action: mqtt.publish
      data:
        topic: stremio_tv/living_room/command
        payload: pause
```

More examples and the design are in [docs/home-assistant-brainstorm.md](docs/home-assistant-brainstorm.md).

## Development & tests

The UI is plain HTML/CSS/JS in `ui/`; the native shell (`native/`) hosts it in a Qt
WebEngine view over libmpv. A source build loads `ui/` directly, so UI edits only need an
app restart (see [native/README.md](native/README.md)).

```bash
npm ci                    # test tooling (playwright-core, c8, ESLint)
npm run serve             # serve the UI at http://127.0.0.1:8099/ui/index.html
npm run mock-addon        # local offline test addon on http://127.0.0.1:7010
npm run lint              # ESLint over ui/js, native/bridge.js and test/
npm run test:unit         # pure modules in Node (test/unit)
npm run test:component    # headless Chromium drives the UI with arrow keys, against the mock
                          # addon and a simulated native shell (test/component; SHOTS=1 for screenshots)
npm run test:addons       # live addon-protocol smoke test against Cinemeta (needs internet)
```

Each level runs `node --test` under c8 and writes JUnit XML to `test-results/<level>` and
line coverage to `coverage/<level>`. The component tests need a Chromium binary
(`CHROMIUM_PATH`). The native shell has the same three levels, run in Docker by
`native/dev/run-tests.sh <level>`: `unit` is `native/tests/tst_pure` (the shell's pure
functions), `component` is every other Qt Test program in `native/tests` (one class each
against a private D-Bus, local sockets, a real or fake MQTT broker, libmpv without a window),
and `integration` (the default) is the end-to-end test of the real app (Qt, libmpv, Wayland,
PulseAudio, and the Home Assistant link against a real Mosquitto broker). `-e COVERAGE=ON` also
measures the C++:

```bash
docker build -t stremio-tv-native-dev native/dev
docker run --rm --shm-size=2g -v "$PWD":/src -w /src -e SHOTS=1 stremio-tv-native-dev sh native/dev/run-tests.sh unit
docker run --rm --shm-size=2g -v "$PWD":/src -w /src -e SHOTS=1 stremio-tv-native-dev sh native/dev/run-tests.sh component
docker run --rm --shm-size=2g -v "$PWD":/src -w /src -e SHOTS=1 stremio-tv-native-dev sh native/dev/run-tests.sh
```

CI (`.github/workflows/ci.yml`, built on [shreyasajj/ci](https://github.com/shreyasajj/ci))
runs all three levels, each with `sh test/ci-level.sh <level>`: the web UI's tests of that level
on the runner, then the native shell's in the dev container. The shared workflow builds that
image before each level with a layer cache (`image-context`) and the script uses it (`CI_IMAGE`);
outside CI the script builds it itself. Each level job keeps the screenshots the tests take
(`test/shots/*.png`) as the artifact `files-<level>`. The report gives their combined
line coverage of `ui/js`, `native/bridge.js` and the C++ in `native/`. Not measured: `native/qml/Main.qml` (no coverage tool reads QML),
`native/third_party` and the tests themselves. The coverage build compiles the shell's own
C++ with `-fno-exceptions` (it throws nothing), so gcov does not count exception clean-up as
lines.

### Releases

Every push to `main` that passes CI is released as the next `vX.Y.Z`, with the version worked
out from the conventional commit messages since the last tag (`feat:` raises the minor, a
breaking change (`feat!:`) the major, anything else the patch). The release carries
`stremio-tv-x86_64.flatpak`, `stremio-tv-aarch64.flatpak` and `SHA256SUMS`; the version is
stamped into the bundle at build time (`native/packaging/stamp-version.sh`) and never
committed, so `package.json` stays at `0.0.0`. If a release build fails, nothing is published:
open the failed run and use "Re-run failed jobs".

Project layout: `native/` is the Qt shell; `ui/` holds `js/nav.js` (spatial navigation),
`js/addons.js` (addon protocol client), `js/player.js` (player + overlay),
`js/mpv-video.js` (libmpv as a `<video>`-like element), `js/homeassistant.js` (Home
Assistant glue), `js/screens/*` (screens) and `js/stremio-api.js` (account login/addon
import).

## Bigscreen Bridge native control

The `bigscreen-bridge` branch adds a UI/player control endpoint over the local
session bus, with single-instance launch and acknowledged movie/series/episode
navigation. It shares the existing Qt/libmpv player and saved progress; the MQTT
integration remains independent and backward compatible. See
[interface, build commands and tests](docs/bigscreen-bridge.md).

## License and third-party notices

The application source is MIT-licensed; see [LICENSE](LICENSE). Bundled fonts,
vendored code and linked libraries retain their own terms. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), including the GPL-enabled FFmpeg
build and the pinned libmpv source/patch used by the Flatpak. The native install
keeps the application, Nayuki and Inter notices under `share/licenses/stremio-tv`.
