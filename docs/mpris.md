# MPRIS player

Stremio TV is an [MPRIS](https://specifications.freedesktop.org/mpris-spec/latest/) media
player on the session bus, so desktop tools (the Plasma media controls, `playerctl`, Plasma
Ambient) see what is playing and can pause, resume, seek and stop it.

- Bus name: `org.mpris.MediaPlayer2.io.github.shreyasajj.StremioTV`
- Object: `/org/mpris/MediaPlayer2`
- Interfaces: `org.mpris.MediaPlayer2` and `org.mpris.MediaPlayer2.Player`
- Code: `native/mpris.h`, `native/mpris.cpp`; checks: `test/lib/mpris-checks.js` (run by the
  native end-to-end test)

## What it publishes

`PlaybackStatus` is `Playing` or `Paused` while the player is open and in that state, and
`Stopped` otherwise: nothing open, the player buffering a new stream, or the web UI not ready
(starting or reloading). `Stopped` always comes with empty `Metadata` and `Position` 0.

`Metadata`:

| Key | Type | Value |
| --- | --- | --- |
| `mpris:trackid` | `o` | `/io/github/shreyasajj/StremioTV/Track/<sha1>`, from the title, its Stremio ID and the episode's video ID; a new episode gets a new ID |
| `mpris:length` | `x` | the duration in microseconds, when known |
| `xesam:title` | `s` | a film: its title. An episode: its label, e.g. `S02E02 — Episode 2` |
| `xesam:album` | `s` | episodes only: the series title |
| `xesam:discNumber` | `i` | episodes only: the season number, when the addon gives a whole number (season 0 included) |
| `xesam:trackNumber` | `i` | episodes only: the episode number, under the same condition |
| `mpris:artUrl` | `s` | the poster, when it is an `http(s)` address |

There is no `xesam:url`: stream addresses can carry provider credentials.

Properties and methods:

| Member | Behaviour |
| --- | --- |
| `CanControl` | always `true` |
| `CanPlay`, `CanPause` | `true` while not `Stopped` |
| `CanSeek` | `true` while not `Stopped` and the duration is known |
| `Play`, `Pause`, `Stop` | the player's own play, pause and close; nothing while `Stopped` |
| `PlayPause` | `Playing` pauses, `Paused` plays, nothing while `Stopped` |
| `Seek(offset)` | relative, in microseconds; before the start goes to 0, past the end to one second before the end |
| `SetPosition(track, position)` | only for the current `mpris:trackid` and `0 <= position <= mpris:length`; ignored otherwise |
| `Seeked` | sent after every seek while not `Stopped`, whoever asked for it (remote, control hook or MPRIS), with the position reached |
| `Position` | read live from the player when asked (microseconds); never in `PropertiesChanged` |
| `Rate` | the player's speed (the speed menu changes it), announced in `PropertiesChanged` |
| `MinimumRate`, `MaximumRate`, `Volume` | `1.0`; `Rate` and `Volume` are read-only, and setting them answers `org.freedesktop.DBus.Error.PropertyReadOnly` |
| `CanGoNext`, `CanGoPrevious` | `false`; `Next` and `Previous` do nothing |
| `OpenUri` | does nothing: the application never opens an address handed to it |
| `Identity` | `Stremio TV` |
| `DesktopEntry` | `io.github.shreyasajj.StremioTV` |
| `CanRaise`, `Raise` | `true`; brings the window to the front, like the control hook's `focus` |
| `CanQuit`, `Quit` | `false`; `Quit` does nothing (kiosk) |
| `HasTrackList`, `SupportedUriSchemes`, `SupportedMimeTypes` | `false`, empty, empty |

`PropertiesChanged` is sent only when `PlaybackStatus`, `Metadata`, `Rate` or one of the `Can*`
properties really changes, not on the 15-second progress update.

## Flatpak

No extra permission. Flatpak's default session-bus policy lets an application own
`org.mpris.MediaPlayer2.<its app id>` without `--own-name`
([sandbox permissions, "D-Bus access"](https://docs.flatpak.org/en/latest/sandbox-permissions.html);
[flatpak-context.c](https://github.com/flatpak/flatpak/blob/1.14.10/common/flatpak-context.c#L2384)),
and the bus name is built from the app id the application is compiled with. Verified on the
test bus of the Docker end-to-end test; on an installed Flatpak see "Checking by hand" below.

## One source of truth

- Status and metadata are the state the web UI already publishes to the control hook
  (`get_state`'s `media`).
- The position is read from libmpv (or the external player) at the moment it is asked for. With nothing loaded in libmpv
  it falls back to the published position.
- Every control goes through the control hook's renderer command path (`BridgeControl`, then
  `ui/js/bridgecontrol.js`, then the player's command handler), so the player's own pause and
  audio-release logic decides: `Pause` may keep the sound output open (the control hook's
  `release_audio` closes it). A control that arrives while another command is still running,
  or while the UI is not ready, is dropped; MPRIS methods have no result to report it in.

## Losing focus

Unchanged behaviour, documented here: when the window loses focus (`Main.qml`
`onActiveChanged` -> `shell.windowBlur`), the player pauses and lets go of the audio device. It
stays paused when focus returns; the user presses OK. MPRIS shows `Paused` meanwhile, and an
MPRIS `Play` resumes it (also while another application is in front, exactly as the control
hook's `play` does).

A passive overlay (a layer-shell surface that takes no keyboard focus) does not deactivate the
window, so nothing pauses. For a surface that takes the keyboard, section 5 of the suite's
contracts applies: the component calls the bridge's `Begin` (the bridge pauses through the
control hook and keeps a receipt) or `Guard` (the bridge notes what was playing; Stremio TV
pauses itself on deactivation) **before** it maps the surface, and `End` **after** it has given
focus back. The bridge then sends `play` through the control hook, only if its receipt still
exists, the content is the same, the player is still paused and no other interruption holds it.
The resume arrives through the control hook, not through MPRIS, because the bridge prefers the
hook (next section).

While a Dolby Vision film has the whole display (`native/README.md`, "Dolby Vision through the
external player") the window has no focus and nothing pauses for it. MPRIS shows the same player
with the same track; `Position` comes from the external player.

## With Bigscreen Bridge

The bridge matches this player to Stremio TV by `DesktopEntry` (and `Identity`) and ignores it
while the control hook is ready: its diagnostics list the MPRIS player with
`superseded_by: "app:stremio"`, and nothing is paused, resumed or counted twice. While the
application starts or the page reloads the hook is not ready; in exactly that window the MPRIS
player is `Stopped` with nothing to control.

## With Plasma Ambient

Ambient treats every MPRIS player that is not a music player as video. A `Playing` Stremio TV
now keeps it from starting on idle.

## State keys

The state the UI hands to the control hook (`get_state`'s `media`) has two more keys for an
episode whose addon gives whole numbers: `season` and `episode_number`. They are not sent to
Home Assistant: the MQTT payload is unchanged.

## Checking by hand

```sh
busctl --user list | grep MediaPlayer2
busctl --user introspect org.mpris.MediaPlayer2.io.github.shreyasajj.StremioTV /org/mpris/MediaPlayer2
playerctl -p io.github.shreyasajj.StremioTV status    # where playerctl is installed
playerctl -p io.github.shreyasajj.StremioTV metadata
```

### The television check

`native/dev/tv-overlay-check.sh` shows that a passive overlay does not disturb playback. Start
something in Stremio TV, then, in the desktop session:

```sh
sh native/dev/tv-overlay-check.sh | tee overlay-check.log
```

It samples `PlaybackStatus` and `Position` once a second for 3 seconds, shows a small
layer-shell overlay (`native/dev/passive-overlay.qml`, top layer, no keyboard, no pointer input)
for 8 seconds while sampling, and samples 3 more seconds after closing it. It only reads D-Bus
properties. Results:

- `RESULT: PASS` (exit 0): playing in every sample, the position always advancing.
- `RESULT: FAIL` (exit 1): a sample was not `Playing`, or the position stood still or went back.
- `not playing ...` (exit 2): nothing was playing when it started.
- `RESULT: INCONCLUSIVE` (exit 3): the overlay was not running at the end of its phase (or no
  `qml6`/`qml` runtime was found), so the samples prove nothing.

`BEFORE`, `DURING` and `AFTER` change the phase lengths (seconds). `OVERLAY_CMD` replaces the
overlay with any command that shows one, for example another component's passive overlay; the
script starts it, checks it is still running at the end of `DURING`, and stops it.
