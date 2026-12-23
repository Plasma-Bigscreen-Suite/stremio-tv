# Watched bars per episode, and a Skip button: design

Status: built, except the AIOStreams source (see "AIOStreams: tried, not included"). Two independent features that share one document; either can ship
without the other.

## Why

1. **Watched bars.** In a season list only one episode ever shows a progress bar. The library
   keeps one record per title (`stv.library`, keyed `type:id`), and each save replaces the last,
   so starting episode 4 erases what was known about episodes 1 to 3
   (`ui/js/storage.js`, `ui/js/screens/detail.js` `episodeCard`). The season list should show at a
   glance what has been watched, the way YouTube puts a bar under every thumbnail.
2. **Skip button.** There is no way to jump past an intro, a recap or the end credits.

## Goals

- Every episode that was played keeps its own bar in the season list.
- An episode watched to the end, or nearly, shows a full bar; one that was only started shows a
  bar up to where it stopped.
- While an intro, recap or credits segment is playing, a Skip button appears and one press of OK
  jumps past it.
- One switch in Settings turns Skip off entirely; with it off, nothing is looked up.

## Non-goals

- Recovering what was watched before this change. That data was never saved. Episodes are not
  marked as watched by guessing (for example "everything before the current episode").
- Skipping by itself with no button press.
- Submitting timestamps to any database.
- Syncing watched state to AIOStreams or anywhere else.
- A Home Assistant command for Skip.

## Anti-goals

- A Skip button that jumps to the wrong place. A segment that looks wrong is dropped, and no
  button is shown.
- Anything that sends a stream URL, an add-on URL or a sign-in to a timestamp service.
- A slower or less reliable start of playback. Lookups run in the background and every failure is
  quiet.

## Part 1: watched bars

### Data

A new per-profile store, `watched`, next to `library`:

```
stv.watched            (main profile; stv.p.<id>.watched for the others)
{ "<type>:<id>": { "<videoId>": { time, duration, at } } }
```

- Written by the player's existing `saveProgress` (every 5 s and on close), in the same call that
  writes the library record. Nothing is written before 10 s of playback, matching the rule the
  Continue Watching row already uses.
- `watched` joins `PROFILE_DATA`, so deleting a profile deletes it. The guest profile writes
  nothing, as today.
- "Remove watch progress" on a title page also removes that title's `watched` record.
- The library record is unchanged, so Continue Watching, Resume and recommendations behave as
  before.

### What the bar shows

| Position | Bar |
| --- | --- |
| At or past 90 % of the duration, or at or past the start of a known credits segment | Full |
| Anything less | Proportional, never narrower than 4 % so it stays visible |
| Never played, or under 10 s | None |

90 % is this document's call: credits usually take the last 5 to 10 % and most people stop there.
It is one constant.

Once an episode is full it stays full. Playing it again from the start does not shrink the bar;
only "Remove watch progress" clears it.

### Where

The season list on the title page (`episodeCard`), using the existing `progressBar` strip. The
Continue Watching cards already have a bar and keep it.

## Part 2: Skip button

### Approaches considered

| Approach | Trade-off | Decision |
| --- | --- | --- |
| Chapter markers in the file | Exact for that file, no network. Many files have none. | Used first, always |
| IntroDB directly from the TV | No key, no setup. One request per episode goes to a third party. TV series by IMDb id only. | Default online source |
| AIOStreams' skip markers (its Jellyfin-style API) | Merges IntroDB, AniSkip and PublicMetaDB on the user's own server, with caching. Needs an address and a sign-in, and the request shape is undocumented. | Wanted as a pickable source; left out after testing (see "AIOStreams: tried, not included") |
| A fixed jump ("+85 s") | Always available, never exact. | Dropped |

Chosen by the user: file chapters first, then IntroDB directly, with AIOStreams as a source that
can be picked instead. The AIOStreams source did not survive testing against a real instance.

### Where segments come from

Sources are tried in this order, and the first one that yields a segment of a given kind wins for
that kind:

1. **File chapters** (native shell only). `chapter-list` is added to the properties
   `native/mpvcontroller.cpp` observes. A chapter whose title matches one of these is a segment
   that runs to the start of the next chapter (or to the end of the file):
   - intro: `intro`, `opening`, `op`, `title sequence`, `theme`
   - recap: `recap`, `previously`
   - credits: `credits`, `ending`, `ed`, `outro`, `end credits`

   Matching is on whole words, case-insensitive. The browser `<video>` fallback has no chapters.
2. **The online source chosen in Settings**:
   - **IntroDB** (default): `GET https://api.introdb.app/segments?imdb_id=<tt…>&season=<n>&episode=<n>`.
     Checked on 2026-12-23: no key needed; the answer carries `intro`, `recap` and `outro`, each
     `{ start_ms, end_ms }` or `null`. Only asked for series episodes with an IMDb id.

Every segment is checked before use and dropped if it fails: start and end are numbers, end is
more than 5 s after start, and it lies inside the video's duration. Results are held in memory for
the session (a small cache, like `castprovider.js`); nothing is stored.

### What the viewer sees

```
 ┌───────────────────────────────────────────────┐
 │                                               │
 │                  (video)                      │
 │                                               │
 │                              ┌─────────────┐  │
 │                              │ Skip intro ▸│  │
 │                              └─────────────┘  │
 └───────────────────────────────────────────────┘
```

- The button appears bottom right when playback enters a segment and goes when it leaves it. Its
  label is "Skip intro", "Skip recap" or "Skip credits".
- For the first 8 s it has focus: OK skips. After that it stays on screen without focus until the
  segment ends, and OK is play/pause again. It is also a button in the control row for as long as
  the segment lasts, so it can always be reached with Up/Down.
- Skip seeks to the end of the segment. On a credits segment with a next episode, the button reads
  "Next episode" and does what the existing Next button does.
- Scrubbing into a segment shows the button again. Back hides it for that segment.
- It never shows over the control overlay's own buttons, the Cast & more panel or a dialog.

### Settings

A "Skip intro and credits" entry in Settings opening its own screen, on the pattern of Cast & more:

| Setting | Values | Default |
| --- | --- | --- |
| `skipEnabled` | on / off | on |
| `skipSource` | IntroDB / File chapters only | IntroDB |

The screen says in one line what
is sent where: the title's IMDb id, season and episode number, to the chosen service. With the
feature off, or with "File chapters only", nothing leaves the box.

### AIOStreams: tried, not included

Tested on 2026-12-23 against the user's instance (2.39.2) with a real sign-in.

What works: `POST <address>/jellyfin/Users/AuthenticateByName` with `{ "Username", "Pw" }` and
`Authorization: MediaBrowser Client="…", Device="…", DeviceId="…", Version="…"` returns an
`AccessToken`; the instance answers cross-origin requests. A series can be found
(`/Search/Hints?searchTerm=…`), and its id carries the IMDb number
(`tt0944947` → `a121020000000e6b33ffffffff000000`, `0e6b33` being 944947).

What does not: an episode cannot be reached from an IMDb id with a season and episode number.
The series item comes back as `aiostreams: { noMeta: true }` with no seasons and no episodes
(`/Shows/{id}/Seasons`, `/Shows/{id}/Episodes`, `/Items?ParentId=` are all empty), no layout for an
episode id could be found, `AnyProviderIdEquals` is ignored, and `GET /MediaSegments/{id}` answers
`200` with no items for anything it does not recognise. Building episode ids by hand would rest on
an undocumented internal format.

So this version has no AIOStreams source: no setting, no code. It can be revisited if AIOStreams
documents a lookup by IMDb id, season and episode, or exposes segments through the add-on protocol.

### Calls made in this document (not decided by the user)

- 90 % counts as watched; a full bar stays full.
- No guessing of what was watched before this change.
- AniSkip is not asked directly: it needs a MyAnimeList id the app does not have. Anime with an
  IMDb id is covered as far as IntroDB knows it; other anime only through chapters in the file.
- The button holds focus for 8 s, then gives OK back to play/pause.
- "Skip credits" becomes "Next episode" when there is one.
- Skip is on by default, with IntroDB as the source.

## Code touched

- `ui/js/storage.js`: the `watched` store; new settings defaults.
- `ui/js/player.js`: write `watched`; own the Skip button and its focus rules.
- `ui/js/screens/detail.js`: bars from `watched`.
- New `ui/js/skipsegments.js` (pure: chapter matching, answer parsing, checks) and
  `ui/js/skipprovider.js` (network, cache), split the way `castinfo.js` / `castprovider.js` are.
- New `ui/js/screens/skip.js`, plus its entry in `ui/js/screens/settings.js`.
- `ui/js/mpv-video.js` and `native/mpvcontroller.cpp`: observe `chapter-list`.
- `ui/css`: the button.

## Tests

- **Unit:** the `watched` store (per profile, guest writes nothing, removal, profile delete); the
  full/partial rule; chapter-title matching; parsing and rejecting IntroDB answers.
- **Component:** the season list shows a full bar, a partial bar and none; the button appears and
  goes with the position, skips on OK, hands OK back after 8 s, becomes "Next episode"; the
  settings screen; nothing is requested when the feature is off. The mock add-on serves the
  timestamp answers, and the fake native shell reports a chapter list.
- **Integration:** a test file with named chapters played by the real binary shows the button.
- The coverage gate still only goes up, with no exclusions.
