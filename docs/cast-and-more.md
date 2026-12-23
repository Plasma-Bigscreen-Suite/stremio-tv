# Cast & more

While a movie or episode plays, the player can show who is in it: a short Cast preview when
playback starts or pauses, and a Cast & more panel (player button, left side) with the cast,
a biography and other credits per actor, trivia, music and crew. Settings live under
Settings > Cast & more.

Everything described as "optional" below is off until you configure it. Nothing in this feature
records audio, captures frames or uploads anything about what you are watching.

## What works with no configuration

- Cast names from the title's metadata. Cinemeta sends `cast` (names), `director`, `writer` and
  `links` (entries whose `category` is `Cast`, `Directors` or `Writers`). Other meta add-ons may
  send objects (`{ name, character, photo, id, bio, credits }`); these are read too. Category
  names are matched without regard to case; `Actor` and `Actors` count as cast.
- Billing order is kept and repeats are removed (by id when there is one, otherwise by name
  ignoring case, accents and extra spaces).
- Labels never claim more than is known. A movie says "Cast". A series episode says
  "Episode cast" only when the exact episode (matched by its video id) carries its own cast,
  otherwise "Series cast".
- Photos, roles, biographies and credits appear only when the metadata supplies them. Missing or
  unusable parts are left out; when there is no cast at all the player behaves as before.

## What a TMDB key adds (optional)

With a key, the player can also fetch headshots, roles, crew, biographies and "Also in" credits
from [The Movie Database](https://www.themoviedb.org/). Set it in Settings > Cast & more > TMDB
API key. Either credential from your TMDB account's API settings works:

- the v3 "API Key" (32 hex characters), sent as the `api_key` query parameter, or
- the v4 "API Read Access Token" (a long `eyJ...` string), sent as `Authorization: Bearer ...`.

There is no shared key; the app ships without one. TMDB's terms (see below) are for
non-commercial use unless you have a separate agreement.

What is requested (all `GET https://api.themoviedb.org/3/...`, only when a key is set and the
title has an IMDb id):

| Purpose | Request |
| --- | --- |
| Movie id | `meta.moviedb_id` when the meta carries it, else `/find/{imdb_id}?external_source=imdb_id` |
| Movie cast and crew | `/movie/{id}/credits` |
| Series id | `/find/{imdb_id}?external_source=imdb_id` (`tv_results`) |
| Episode cast and crew | `/tv/{id}/season/{s}/episode/{e}/credits` (season and episode from the exact matched video) |
| Series cast (fallback) | `/tv/{id}/aggregate_credits` |
| An actor's profile, only when you open it | `/person/{id}?append_to_response=combined_credits` |

At most three requests per title (plus one per actor you open). People and titles are matched by
IMDb id and TMDB id only, never by searching for a name. Images are loaded from
`https://image.tmdb.org/t/p/{size}{path}`. Answers are cached in memory for the session (a
small bounded cache) and nothing from TMDB is written to disk, which stays within TMDB's
six-month cache limit.

### Sending the TMDB requests through a proxy (optional)

By default the device asks TMDB itself, so TMDB sees the device's IP address. Settings > Cast &
more > Send TMDB requests can route every TMDB lookup and every TMDB image through a proxy you
run, so TMDB sees the proxy's address instead:

| Choice | Needs | A request becomes |
| --- | --- | --- |
| MediaFlow proxy | its address and its `API_PASSWORD` | `{address}/proxy/stream?d={TMDB URL}&api_password={password}` (a v4 token rides along as `h_authorization`) |
| AIOStreams proxy | the server's address, and a user and password from its `AIOSTREAMS_AUTH` setting | `{address}/api/v1/proxy/u.{base64url sign-in}.{base64url request}` |

- A proxy that is picked but missing a part is never bypassed: until it is complete, nothing is
  asked of TMDB at all (add-on data still shows).
- If the proxy is down or rejects the password, the lookups fail quietly, as they do when TMDB
  is unreachable; the app does not fall back to asking TMDB directly.
- The proxy password is kept in the app's settings on the device and is part of each address
  sent to the proxy, photos included. Use `https` for a proxy that is not on your own network.
- Only requests the app makes to TMDB are proxied. Requests to add-ons, and image addresses an
  add-on sends, are not.

### Filling both in from an AIOStreams account

Settings > Cast & more > Get from AIOStreams fills in the TMDB key and the proxy in one step,
for people who already keep both in their AIOStreams configuration. The account is the one
named by an installed AIOStreams add-on (`.../stremio/{uuid}/.../manifest.json`). The app asks
for that configuration's password, sends `GET {server}/api/v1/user` with the account id and
password as Basic auth, and takes from the answer:

- `tmdbApiKey`, else `tmdbAccessToken`, as the TMDB key;
- `proxy`, when enabled: the built-in proxy (`id: builtin`, credentials `user:password`) becomes
  the AIOStreams proxy at that server, and a MediaFlow proxy (`id: mediaflow`) becomes the
  MediaFlow proxy at its public address. Other proxies are left alone.

The password is used for that one request and is not stored. The password inside the add-on
address cannot be used instead: the server refuses its encrypted form here. The account API
sends no CORS headers, so the request is made by the shell (`window.shell.proxyFetch` with
`headers`), not by the page. The code lives in `ui/js/aioimport.js`.

The address shapes come from each project's source (`mediaflow_proxy/routes/proxy.py` and
`main.py`; AIOStreams `packages/server/src/routes/api/proxy.ts` and
`packages/core/src/proxy/token.ts`). The code lives in `ui/js/castproxy.js`.

### Attribution

TMDB requires this notice wherever its data is used; the UI shows it next to the TMDB key setting
and wherever TMDB data is presented:

> This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.

(Exported as `TMDB_ATTRIBUTION` from `ui/js/castprovider.js`. Any TMDB logo used must be less
prominent than the app's own marks.)

### What was checked against TMDB's documentation

Read on developer.themoviedb.org: application authentication
(`/docs/authentication-application`: v3 `api_key` query parameter; API Read Access Token in the
`Authorization` header), rate limiting (`/docs/rate-limiting`: roughly 40 requests per second,
back off on 429), image basics (`/docs/image-basics`: base `https://image.tmdb.org/t/p/`, then a
size, then the file path), and the reference pages for find-by-id (`/3/find/{external_id}` with
`external_source=imdb_id`; `movie_results`, `tv_results`), movie credits, TV episode credits
(`cast`, `guest_stars`, `crew`), TV aggregate credits (`roles[].character`, `jobs[].job`) and
person details with `append_to_response`. The terms of use at
`https://www.themoviedb.org/api-terms-of-use` give the attribution wording above, require that
the logo be less prominent than the app's, limit caching to six months and exclude commercial
use. The image base URL is fixed in the code instead of being read from `/configuration`, to
save a request; the page documents it as the prefix for all images. The terms can change, so
check them before relying on this.

## Privacy

- Add-ons that declare the `castinfo` resource are asked for `castinfo/{type}/{id}.json`,
  where the id is the title or episode id (the same id the add-on already receives for streams
  and subtitles).
- TMDB, when a key is set, receives the requests in the table above and the IP address of the
  device, like any web request. With a proxy set (see above) it receives the proxy's address
  instead, and the proxy receives the requests.
- The stream URL, the file name, audio and video frames are never sent anywhere. No requests are
  made on playback clock ticks. With the feature switched off, or with no `castinfo` add-on and
  no key, no request is made at all.
- Text and images from add-ons and TMDB are drawn as plain text; only `http` and `https` URLs
  are used.

## The `castinfo` add-on resource

An add-on can provide trivia, timed music and richer cast data by declaring a resource named
`castinfo` in its manifest, like any other resource:

```json
{ "resources": ["castinfo"], "types": ["movie", "series"], "idPrefixes": ["tt"] }
```

or `{ "name": "castinfo", "types": ["movie", "series"], "idPrefixes": ["tt"] }`.

Request: `GET {base}/castinfo/{type}/{id}.json`. The `id` is the video id for an episode
(`tt1234567:1:4`) and the title id for a movie. Every add-on that declares the resource for that
type and id is asked once, with a timeout; failures are ignored.

### Movie example (all names, titles and facts here are made up)

```json
{
  "castinfo": {
    "id": "tt0000001",
    "cast": [
      { "id": "nm0000001", "name": "Ada Example", "character": "Captain Nobody",
        "photo": "https://img.example/ada.jpg",
        "bio": "A fictional actor used in documentation.",
        "credits": [
          { "id": "tt0000002", "type": "movie", "title": "The Imaginary Heist", "year": 2014,
            "poster": "https://img.example/heist.jpg" }
        ] },
      { "name": "Ben Sample", "character": "The Cook" }
    ],
    "crew": [
      { "id": "nm0000003", "name": "Dee Rector", "job": "Director" },
      { "name": "Wes Writer", "job": "Screenplay" }
    ],
    "trivia": [
      { "title": "Car park", "text": "The bridge scene was staged in an empty car park.",
        "source": "Made-up Weekly", "sourceUrl": "https://news.example/car-park", "spoiler": false },
      { "text": "The ending was reshot twice.", "spoiler": true }
    ],
    "music": {
      "edition": { "name": "Theatrical cut", "runtime": 6924 },
      "tracks": [
        { "title": "Opening Theme", "artist": "The Examples", "album": "Imaginary Original Score",
          "artwork": "https://img.example/score.jpg", "start": 12.5, "end": 205 },
        { "title": "Chase", "artist": "The Examples", "start": 2209, "end": 2437.25 }
      ]
    }
  }
}
```

### Episode example

```json
{
  "castinfo": {
    "id": "tt0000010:1:4",
    "scope": "episode",
    "cast": [
      { "name": "Ada Example", "character": "Cmdr Nobody" },
      { "name": "Guest Person", "character": "The Visitor" }
    ],
    "trivia": [ { "text": "This episode was written in a weekend." } ],
    "music": {
      "edition": { "runtime": 2640 },
      "tracks": [ { "title": "Visitor Theme", "start": 61, "end": 140 } ]
    }
  }
}
```

### Fields and rules

- `id` (string): the id that was requested. Cue timing is trusted only when it equals the
  requested id exactly.
- `scope` (`"episode"` or `"series"`, optional): `"episode"` makes the cast label "Episode cast",
  only when `id` matches the requested episode exactly. Without it, a series shows "Series
  cast". Never mark a series-wide list as `"episode"`.
- `cast[]`: `name` (required), `id`, `character`, `photo`, `bio`, `credits[]`. A credit has
  `title` (required), `id`, `type` (`"movie"` or `"series"`), `year`, `poster`. Billing order is
  the list order.
- `crew[]`: `name` and `job` (both required), `id`, `photo`. Directors are listed first, then
  writers, then the rest.
- `trivia[]`: `text` (required), `title`, `source`, `sourceUrl`, `spoiler`. Only `"spoiler": true`
  (the boolean) hides the item behind a reveal.
- `music.tracks[]`: `title` (required), `artist`, `album`, `artwork`, `start`, `end`.
- **Cue time units: seconds** (numbers, fractions allowed) from the start of the file, as played.
  A cue is active while `start <= t < end`. Cues need finite numbers with `0 <= start < end`;
  an invalid cue is dropped but its track stays in the list.
- **Edition matching**: `music.edition.runtime` is the length in seconds of the cut the cues
  were made for. The cues are used for "Now playing" only when `id` matches exactly and the
  runtime is within 3 seconds of the duration the player reports. Otherwise the same tracks are
  shown as an untimed "Soundtrack" list, because cues for another cut would be wrong.
- URLs (`photo`, `poster`, `artwork`, `sourceUrl`) must be `http` or `https`, at most 2000
  characters; anything else is ignored.
- Limits: names, titles and artists 120 characters; trivia text 1200; biographies 2000; at most
  60 people, 40 crew, 40 trivia items, 100 tracks, 30 credits per person. Longer text is
  truncated and extra items are dropped. Invalid entries are dropped without an error.
- Do not invent facts. Sample content belongs in test fixtures, never in production data.

When more than one source knows a title, the title's own metadata sets the billing order, then
an add-on's `castinfo`, then TMDB. A later source fills gaps (photos, roles) for people already
listed: by id, or by name when one side has only the name. The people it bills beyond those
follow, except that a name already listed under a different id is not listed a second time,
and nobody is added to an episode's own cast. Trivia and music come from add-ons only.

## Captions

While the control bar is up, captions are raised above it; while the panel is open they move
to the right of it. With libmpv this is done with mpv's `sub-margin-y`, `sub-align-x` and
`sub-margin-x`, and mpv's own values are put back afterwards. Styled ASS subtitles place
themselves and are not moved; a long right-aligned line can still reach under the panel.
