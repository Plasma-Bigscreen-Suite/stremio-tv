# Native Stremio TV shell (Qt 6 + libmpv)

The remote-first web UI (`../ui`), hosted in a native
Qt 6 window (Wayland or X11) with **embedded libmpv** for playback:

```
QQuickWindow (fullscreen, OpenGL)
├── MpvVideo        libmpv frames rendered into the scene graph
└── WebEngineView   the UI, transparent while a video plays
       └─ QWebChannel: window.shell  (bridge.js ↔ ShellBridge, MpvController)
```

`ui/js/mpv-video.js` makes mpv look like an HTML `<video>` element, so
`player.js` drives it with the same code it uses for `<video>` in the
browser-based UI tests.

| File | Role |
| --- | --- |
| `mpvcontroller.*` | libmpv core: commands, options, observed properties → UI |
| `mpvitem.*` | `MpvVideo` QML item: OpenGL render of the mpv frames |
| `videooutput.*` | decides per file where the video is drawn, the window or an HDR surface, and moves mpv's render context there |
| `hdrsurface.*` | the HDR surface: a 10-bit BT.2020 PQ Wayland subsurface beneath the window, with its own render thread |
| `mpvrenderer.h` | which of libmpv's two renderers a render context draws with |
| `dynamicrange.*` | what a stream is (SDR, HDR10, HLG, Dolby Vision profile) and the luminances the HDR surface is described with |
| `filmprobe.*` | looks into a stream that is not playing (tracks, chapters, Dolby Vision profile), for the next episode |
| `externalplayer.*` | Dolby Vision through the external player: stands in for libmpv behind `MpvController` while that has the display |
| `exclusivedisplay.*` | client of `org.bigscreen.ExclusiveDisplay`, the session service that hands over the display |
| `dvplayerlink.*` | the connection to the external player's control socket |
| `playerui.*` | the page's own controls over a film in the external player: when the page is drawn off-screen, who has the remote's keys, and what happens when one side falls silent |
| `picturewindow.*`, `viewswitch.*` | a window that is never shown, its parts read back without waiting for the GPU; how the page's view gets there and back |
| `pagelayers.*`, `picturechannel.h` | `shell.picture`: what the page reports about its layers, matched with the picture it speaks of |
| `playeroverlays.*`, `sealedimage.*` | the pictures the external player has of the page: only what differs is sent |
| `remotekeys.*`, `filmpace.*` | the remote's keys as key events; whether the film's pictures still come in time |
| `shellbridge.*` | `window.shell`: subtitle fetch, clipboard, quit, screensaver inhibit, update request |
| `mpris.*` | MPRIS player on the session bus: state from the UI, position from libmpv, controls through the control hook's renderer path |
| `homeassistant.*` | `shell.homeAssistant`: MQTT link to Home Assistant (libmosquitto), discovery, last will, commands |
| `embedreferrer.*` | names the app to YouTube's embedded player (trailer previews), which refuses to play for a `file://` page |
| `phonesetup.*` | the "Set up with phone" page on the LAN, its QR code and the mDNS lookup of Home Assistant |
| `third_party/qrcodegen` | Nayuki's QR Code generator (MIT) |
| `third_party/wayland-protocols` | the color-management and viewporter protocols (MIT) |
| `bridge.js` | injected into the page; builds `window.shell` over QWebChannel |
| `Main.qml` | window, video item, web view, persistent profile |

## Build & run from source (KDE neon / Debian / Ubuntu 24.10+)

```bash
sudo apt install build-essential cmake ninja-build pkg-config libmpv-dev libmosquitto-dev libwayland-dev \
  qt6-base-dev qt6-base-private-dev qt6-declarative-dev qt6-webengine-dev qt6-webchannel-dev \
  qml6-module-qtquick qml6-module-qtquick-window qml6-module-qtwebengine \
  qml6-module-qtwebchannel qt6-wayland
cmake -S native -B native/build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build native/build
./native/build/stremio-tv-native            # fullscreen
STREMIO_TV_WINDOWED=1 ./native/build/stremio-tv-native   # windowed, for development
```

Qt 6.6 or newer is required. A source build loads the UI straight from `../ui`, so
UI edits only need an app restart.

## Flatpak

```bash
flatpak-builder --user --install --force-clean --install-deps-from=flathub \
  build-dir native/packaging/flatpak/io.github.shreyasajj.StremioTV.yml
flatpak run io.github.shreyasajj.StremioTV
```

CI (`.github/workflows/ci.yml`) builds the x86_64 bundle for every pull
request (the `package` check). Every push to `main` that passes the tests is released as the next
`vX.Y.Z` with the x86_64 and aarch64 bundles and `SHA256SUMS` attached.

## Tests

Three levels, each run by `native/dev/run-tests.sh <level>` inside the dev container:

- `unit`: `native/tests/tst_pure.cpp`, the shell's pure functions (LAN address choice, mDNS
  parsing, MQTT settings, mpv node conversion).
- `component`: the other `native/tests/tst_*.cpp` programs, one class each against fake
  peers: the D-Bus endpoint on a private bus, the phone setup page over 127.0.0.1, the Home
  Assistant link against a real Mosquitto and a fake broker, the shell bridge with a fake
  screensaver, libmpv with `vo=null`, the video item in a window between two screens of different
  scale (on Xvfb, for its OpenGL), the HDR surface on a small compositor inside the test
  (`fakecompositor.h`), and Dolby Vision against a display service and an external player that
  speak the real protocols (`fakedisplay.h`; the integration level runs them as `fake-display`).
- `integration` (default): `test/integration/native.test.js` launches the real binary on
  headless Weston, attaches over Chromium's remote debugging protocol, and drives it with
  remote keys against the mock addon. It checks playback through mpv's own properties:
  playing, pause, seek, the addon subtitle loaded, resume, and that the page goes
  transparent. With `SHOTS=1` it saves composited window grabs, video included.

The Qt Test programs are built with `-DSTREMIO_TV_TESTS=ON` (never in the Flatpak). Tests that
need a network of their own (a public-range address, multicast) skip outside CI;
`STREMIO_TV_TEST_STRICT=1` turns those skips into failures.

```bash
# anywhere with Docker: headless Weston + software GL
docker build -t stremio-tv-native-dev native/dev
docker run --rm --shm-size=2g -v "$PWD":/src -w /src -e SHOTS=1 stremio-tv-native-dev sh native/dev/run-tests.sh [unit|component]
# or on the box itself, after building
NATIVE_BIN=native/build/stremio-tv-native npm run test:integration
```

## HDR video

HDR10 and HLG streams are shown as HDR when *Settings → HDR video* is **Automatic** (default),
the app runs on Wayland and the compositor offers `wp_color_manager_v1` with parametric BT.2020 PQ
descriptions (KWin does; HDR has to be on for the display to get HDR). SDR streams, and
everything where one of these is missing, are drawn in the window as before.

- The window stays an SDR surface. The video is on a `wl_subsurface` beneath it, in the output's
  own pixels and 10 bits per colour; the window is transparent where the page is.
- mpv converts to BT.2020 PQ (HLG too, so there is one path to get right) up to the stream's
  mastering peak or the display's, whichever is lower. The compositor is told that peak, so
  highlights are compressed once.
- libmpv has one render context at a time. A file starts in the window; once its first decoded
  frame says HDR the context moves: video track off, contexts swapped, track back on, a seek to
  where it was. This happens paused, before anything is shown, and costs a network stream one more
  request.
- If any step fails, the title plays in the window as SDR. *Stats* in the player shows the
  output or the reason; the log has the same (`HDR surface: ...`).
- Dolby Vision: profiles with an HDR10 or HLG picture underneath (7, 8) show that. Profiles 5
  and 10 need their metadata applied, which only libmpv's `gpu-next` renderer does: the surface
  is drawn with it for these two. Everything else, the window included, is drawn with `gpu`
  (`mpvrenderer.h`); the two compress highlights differently. The output is ordinary PQ, not a
  Dolby Vision signal to the TV.
- The render API has `gpu-next` since client API 2.7, which no mpv release has yet: the Flatpak
  pins a commit. On an older libmpv profiles 5 and 10 stay in the window. There their colours are
  wrong, as they are with *HDR video* off or without HDR.

## Dolby Vision through the external player

A desktop cannot send Dolby Vision to the TV. `dvplayer`, a separate program, can, when it has the
whole display to itself; the session service `org.bigscreen.ExclusiveDisplay` hands the display
over and takes it back. Where that service is not installed nothing here is ever used and there is
no setting for it.

| Title | Service | *Settings → Dolby Vision* | Played by |
| --- | --- | --- | --- |
| not Dolby Vision | any | any | libmpv; the service is not asked |
| Dolby Vision, not from an `http(s)` address | any | any | libmpv; the service is not asked |
| Dolby Vision | not installed | (not shown) | libmpv |
| Dolby Vision | there | Off | libmpv; the service is not asked |
| Dolby Vision | there | Automatic (default) | the external player |
| Dolby Vision | refuses, or the player fails | Automatic | libmpv, where the film was, with a line on the screen (none for `Unsupported`) |

- What counts is the stream's own Dolby Vision configuration record, as mpv reports it
  (`dolby-vision-profile`), never a file name. libmpv opens the file and is held in its
  `on_preloaded` hook, before anything is decoded, until the display is ours or refused.
- `ExternalPlayer` stands in for libmpv behind `MpvController`: commands, options, properties and
  events of the page, MPRIS and the control hook go through it and mean what they always do. The
  page knows one thing more, `exclusive-display`: while it is true the window's focus and
  visibility say nothing about the film. All playback logic stays in the page.
- The external player reads the remote. What it does itself (play, seek, Back) arrives as events;
  the keys it has no use for go through the page's normal key handling (`shell.onRemoteKey`).
- The display goes back when the film ends, on Home, when another application asks for it, and
  after a pause of 5 minutes. The film then stays paused in the player; play hands it over again,
  and when another application is done with the desktop the film goes on by itself, unless the
  viewer had paused it.
- The next episode follows without the display going back to the desktop, but only when its own
  stream is known to be Dolby Vision by then. The page finds that stream two minutes before the end,
  or when the credits start, or when *Next episode* is pressed (the film goes on for up to 10 s
  meanwhile), and `ExternalPlayer::prepare()` opens it in a second libmpv up to the same hook.

  | The next stream | The display |
  | --- | --- |
  | has a Dolby Vision configuration record, and the setting is Automatic | stays; the external player gets one more `load` |
  | has none, or is not an `http(s)` address | goes back first, then libmpv plays it |
  | cannot be opened, does not answer within 15 s, or is not known when the film ends | goes back first; the episode starts like any title |
  | is one the viewer has to pick (no stream of the same `bingeGroup`) | goes back first, for the list |
  | *Settings → Dolby Vision* was turned Off, or an add-on's subtitle file moved the film into the window | goes back, or is back already |
  | turns out not to be Dolby Vision in the external player, or fails there | goes back; the episode goes on in the window from its beginning, with a line on the screen |

  The external player keeps the TV in Dolby Vision between the two and shows black meanwhile. After
  the end of a file it does so for 3 s; the page has 2 s of them to open the next film, and without a
  verified one the display goes back at once. Its `display-acquired` comes for every film and
  means nothing here.
- Every `load` says `require_dolby_vision`: the external player looks at the stream itself and
  refuses what is not Dolby Vision (`not-dolby-vision`), also for the first film.
- When the player is cut off (another terminal, the end of the desktop session) the film goes on in
  the window from the last position known, as after any failure.
- The external player opens `http://` and `https://` addresses. A title an add-on names in any other
  way, a file of this machine for one, stays with libmpv.
- *Settings → Dolby Vision sound delay* (0 to 300 ms, shown where *Dolby Vision* is) holds the
  sound back on a TV that is later with this picture than the soundbar is with the sound. It goes
  with every `load` as `audio_delay_ms`, and as a `set` when it is changed during a film; libmpv's
  own sound is never delayed. A player that does not know the member gets the film without it,
  and the log says so once per connection.
- An add-on's subtitle file, which the external player cannot take, moves the film into the
  window. Playback speed and subtitle size have no effect in the external player.
- Surround passthrough is all or nothing there: it is used when the codec of the track that plays
  is among the ones picked in Settings.
- The stream's address can hold credentials. It goes over the player's private socket and into no
  log; of the player's error messages only the code is kept.

## The page's controls over an external film

While the external player has the display, the desktop has no output and the page cannot be seen. The
app can then draw the page off-screen and hand its visible parts (bars, menus, notices) to the
player, which lays them over the film. `docs/dv-player-ui-interface.md` is the agreement with the
page, `docs/dv-player-ui-native-notes.md` has the shell's side.

This is **off unless asked for**. The web view changes windows for it, and the web engine frees its
pictures on the thread of the window that drew them: with Qt's threaded render loop, the default,
that can abort the application. So it needs the single-threaded loop, whose effect on ordinary
playback has yet to be measured on a TV.

With that loop mpv's video output may be waiting for the main thread to draw, so **nothing on the
main thread may wait for the output**: reading `vo-passes` once a second cost 32 to 36 pictures in
10 s. `MpvController` refuses such properties; observe them or use `mpv_get_property_async`.

| Variable | Effect |
| --- | --- |
| `STREMIO_TV_RENDER_LOOP=basic` | Qt Quick draws on one thread (`QSG_RENDER_LOOP`, if set, wins); turns the page's controls on |
| `STREMIO_TV_PLAYER_UI=off` | never, whatever the render loop |
| `STREMIO_TV_PLAYER_UI=on` | also with another render loop; only for trying it out |

- Without a film in the external player, or with a player that does not take pictures, nothing
  differs: that one shows its own controls and the page gets the keys it has no use for.
- The player gives its keys away as long as it hears `alive`, which is sent while the page answers
  and its pictures arrive. Otherwise it takes them back and shows its own controls; once the page is
  well for a while it starts again. After Back was held for 2 s the player keeps them for that film.
- A kind of layer during which the film's pictures come late gets a simpler form for the rest of the
  playback (`calm`); menus and the like may then arrive in slices.

## Audio passthrough (Atmos/DTS) checklist

1. *Settings → Audio output device*: pick the HDMI ALSA device (`alsa/hdmi:CARD=…`).
   This opens the device directly, bypassing PipeWire.
2. *Settings → Surround passthrough*: pick the codecs your receiver accepts.
   TrueHD and DTS-HD need HDMI eARC.
3. Play a title with an E-AC3/Atmos track, open *Audio* in the player. The
   selected track should read `Output: EAC3 bitstream passthrough`. That line is
   mpv's real output format. The soundbar's display is the final word on Atmos.
4. In passthrough, set the volume on the TV or soundbar; the app can't scale a bitstream.
5. *Settings → Passthrough pause* picks what the receiver gets while a bitstream is paused or
   buffering. **Close the audio** (default) closes the output when it goes through PipeWire or
   PulseAudio, where an idle bitstream would loop its last moment. An ALSA device opened directly
   (step 1) does not have that problem: it stays open, fed with silence. **Dolby/DTS
   pause signal** (experimental) sends IEC 61937 pause bursts so the receiver stays locked and
   resumes instantly. That needs `--audio-spdif-pause-bursts`, which our Flatpak's mpv is patched
   with (`packaging/flatpak/patches/`). A build against a stock libmpv doesn't show the setting.
6. Whatever that setting says, the output is closed for another program: when the app loses the
   focus, and when the control hook gets `pause` with `release_audio`
   ([docs/bigscreen-bridge.md](../docs/bigscreen-bridge.md)). Resuming opens it again.

## Environment variables

| Variable | Effect |
| --- | --- |
| `STREMIO_TV_WINDOWED=1` | don't force fullscreen |
| `STREMIO_TV_UI=/path/index.html` | load a different UI build |
| `STREMIO_TV_TEST=1` | enable the screenshot hook used by tests |
| `STREMIO_TV_RENDER_LOOP`, `STREMIO_TV_PLAYER_UI` | see "The page's controls over an external film" |
| `STREMIO_TV_PAUSED_MS=8000` | how long a paused film keeps the display (default five minutes) |
| `STREMIO_TV_HDR_UNTAGGED=1` | with `STREMIO_TV_TEST=1`: use the HDR surface on a compositor without colour management (wrong colours; the tests' compositor has none) |
| `STREMIO_TV_MPV_LOG=v` | more mpv logging (`v`, `debug`, `trace`); default `warn` |
| `STREMIO_TV_MPV_OPTIONS="hwdec=no"` | extra mpv options, comma-separated, applied after the defaults |
| `QTWEBENGINE_REMOTE_DEBUGGING=127.0.0.1:9222` | inspect the UI from Chrome's `chrome://inspect` |
