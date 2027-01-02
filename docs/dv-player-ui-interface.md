# The player UI over a Dolby Vision film: page and shell

While the external player has the display, the shell draws the page off-screen and hands its visible
parts to that player as overlays. This file is the contract between the page (`ui/js/picture.js`)
and the shell. The page decides what a layer is, where it is, which pixels changed and when they can
be read; the shell reads, uploads, paces and measures.

"Must" is needed for a correct picture. Where the page departs from the design, section 10 says why.

## 1. The channel

A web channel object `picture`, offered to the page as `window.shell.picture`. Without it nothing of
this exists for the page. In `native/bridge.js`:

```js
const picture = channel.objects.picture;
// in window.shell:
picture: picture ? {
  state: () => picture.state,
  onState: listeners(picture.stateChanged),
  onTaken: listeners(picture.taken),
  onResync: listeners(picture.resync),
  onPing: listeners(picture.ping),
  report: (report) => picture.report(report),
  pong: (n, health) => picture.pong(n, health),
} : null,
```

| Member | Direction | Kind | Meaning |
|---|---|---|---|
| `state` | shell to page | property (map), notify `stateChanged` | section 2 |
| `taken(int mark)` | shell to page | signal | the pixels of that report have been read (section 5) |
| `resync()` | shell to page | signal | the shell or the player lost its copies, or no picture with the newest number came: everything is sent again, under a new number |
| `ping(int n)` | shell to page | signal | section 8 |
| `report(map)` | page to shell | method | section 3 |
| `pong(int n, map)` | page to shell | method | section 8 |

The page reads `state` once when it starts, so a page that was reloaded during a film finds its way
back by itself.

## 2. State: what the shell tells

| Member | Type | Meaning |
|---|---|---|
| `on` | bool | the page is drawn off-screen for the film |
| `width`, `height` | int | the film's picture in device pixels: 3840, 2160 |
| `scale` | number | the device pixel ratio the page is drawn at: 2.25 |
| `calm` | list of strings | the kinds of layer (section 4) that get their reduced form; `["all"]` for every one |

- The shell sets `calm` by itself, per kind, when the player reports late frames while that kind shows
  or moves, and may change it at any time. The film's frame rate alone is no reason.
- Any change is announced with `stateChanged`.
- `on` with a `width`, `height` or `scale` that is missing or 0 counts as off.

**Order when the film takes the display** (must):

1. `exclusive-display` true. From here on the page ignores its window's `blur`.
2. The view moves off-screen, is given the focus (a `FocusIn` for the window, `forceActiveFocus()` on
   the view) and has its ratio.
3. `state.on` true.

**Order when the display comes back** (must): the view moves into the window and has the focus again;
`state.on` false; `exclusive-display` false. The page also ignores `blur` while `on` is set, so
`exclusive-display` may turn false first where the display is back before the desktop has an output.
What counts is that `on` stays set until the view has the focus in its window.

When the external player takes its controls back (Back held for 2 s, or its watchdog), the shell sets
`on` false and keeps `exclusive-display`. The film goes on, the page stops reporting.

Between two episodes that keep the display, `on` may stay set. The page then reports an empty list
when the first film's player closes.

## 3. The report

`report` always holds the **whole** state. A newer report replaces the older ones; nothing in an older
report has to be made up for.

```json
{
  "mark": 17,
  "markAt": { "x": 3816, "y": 1016, "cell": 8 },
  "layers": [
    { "id": "top", "kind": "top", "z": -900, "rect": [0, 0, 3840, 579], "opacity": 1, "fade": 200,
      "dirty": [], "check": [], "live": [] },
    { "id": "bottom", "kind": "bottom", "z": -890, "rect": [0, 1297, 3840, 863], "opacity": 1, "fade": 200,
      "dirty": [[165, 1690, 3510, 120]], "check": [], "live": [{ "rect": [1034, 1834, 208, 208], "hz": 0 }] },
    { "id": "scrim", "kind": "scrim", "z": -500, "rect": [0, 0, 3840, 2160], "opacity": 0.78, "fade": 150,
      "color": "#030408" }
  ]
}
```

| Member | Meaning |
|---|---|
| `mark` | 1..65535, then 1 again. The number the picture shows once it holds this report's pixels (section 5) |
| `markAt` | where to read that number, in device pixels |
| `layers` | bottom to top |
| `id` | names one layer for as long as it exists. Opaque: a new id is a new overlay, also where the kind is the same (`menu:1`, `menu:2`) |
| `kind` | what it is, for the shell's policy and for `calm` |
| `z` | fixed per kind, within -1000..-1. Two layers never share one |
| `rect` | `[x, y, w, h]`, device pixels, whole numbers, inside `width` x `height` |
| `opacity` | 0..1, where the layer is to end up |
| `fade` | ms, linear, from the opacity it has now. 0: at once. It counts when `opacity` differs from the last one applied; the same value again changes nothing |
| `dirty` | rectangles to read and upload |
| `check` | rectangles to read and compare with the shell's own copy; only differences are uploaded. Differences of one or two steps of 255 are rounding, not a change. A shell without a copy may ignore them |
| `live` | rectangles that move on their own, without more reports: read them in every picture drawn, until a report lists them no longer. `hz`: at most that often, 0: as often as the film has frames |
| `color` | only on `scrim`: a solid overlay. It has no `dirty`, `check` or `live`, and is never read |

Rules:

- All rectangles are `[x, y, w, h]` in device pixels of the whole picture, not of the layer. They lie
  inside the layer's `rect` and do not overlap each other within one member.
- **A new id starts at opacity 0** and goes to its `opacity` in `fade` ms, beginning when its first
  pixels are there. Its `dirty` covers all of it that can be read.
- **An id that is missing is removed**, at once. A layer that fades out stays in the list, with
  `opacity` 0 and nothing to read, until its fade is over.
- **A changed `rect`** of a known id: a new overlay of the same name in one step, at the opacity the old
  one has. `dirty` covers all of it.
- **One report is one batch** (must): applied to one film frame.
- `opacity` 0 with a `dirty` list is normal: the layer is hidden, and its pixels are kept ready.
- **Read nothing but what `dirty`, `check` and `live` name** (must). Layers lie over each other in the one
  picture: outside of these rectangles a layer's box can hold another layer's pixels, or none
  (section 6).

Pixels are what the off-screen picture holds: premultiplied RGBA, sRGB.

## 4. Layers

| `kind` | What | `z` | In and out, ms | Kept ready while hidden | Reduced form (`calm`) |
|---|---|---|---|---|---|
| `preview` | billed cast, at the start and on a pause | -950 | 350 | no | appears without the slide |
| `top` | title | -900 | 200 | yes | (no motion) |
| `bottom` | seek preview, seek line, buttons | -890 | 200 | yes | buttons and thumb change in one step |
| `centre` | play/pause flash and the loading ring | -800 | its own pixels | no | `live` has `hz` 15 |
| `skip` | Skip intro / recap / credits, Next episode | -700 | 0 | no | changes its look in one step |
| `stats` | Stats for nerds | -600 | 0 | no | (none; slicing it is the shell's) |
| `panel` | Cast & more | -550 | 200 | no | no slide; the list jumps instead of gliding |
| `scrim` | the dimming behind a menu | -500 | 150 in, 0 out | - | (solid) |
| `menu` | a menu or dialog with its shadow | -490 | 180 in, 0 out | no | no growing; the list jumps instead of gliding |
| `toast` | notices | -100 | its own pixels | no | appears in place |

Boxes include shadows and the room an animation needs, so a `rect` is stable while the layer moves. Sizes
at 3841x2160, measured in Chromium with the test data:

| Layer | Device pixels |
|---|---|
| `top` | 3840 x 579 |
| `bottom` | 3840 x 858 |
| the seek line, once a second | 3483 x 92, about 1.3 MB |
| a button that gains or loses the focus | 244 x 251 |
| `menu` with two rows, its shadow included | 2115 x 1222 |

The other sizes depend on their content.

Subtitles are not a layer. The external player draws them below every overlay; the page moves them with
the options it sets today (`sub-margin-y`, `sub-align-x`, `sub-margin-x`, `sub-scale`), which the
shell should pass on.

## 5. Which picture belongs to which report

A report and the picture it speaks of travel by different ways, and either can be first. So the page
draws the report's number into the picture: 16 opaque cells, one below the other, each `cell` x `cell`
device pixels, the highest bit first, white for 1 and black for 0, from (`markAt.x`, `markAt.y`) down.
Read the centre of each cell, threshold 128. Alpha below 255 in any cell: no number, do not read. The
strip lies outside every layer, so it never reaches the television.

For each picture drawn off-screen (must):

1. Read the number, from the same picture as the pixels.
2. Use the newest report with that number. None yet: the picture came first; keep it until the report
   arrives, or wait for the next one.
3. Apply that report: read `dirty` (and `check`), upload, set opacities, remove what is gone.
4. Call `taken(mark)` once the pixels have been read. The upload may come later.

Compare numbers for equality only. Reports with an older number than the one applied are dropped.

Several reports can have one number: those after the first change no pixels, only opacities, removals or a
solid layer. **If the picture with that number has been read already, apply them at once**, without
waiting for a picture. This is how the control bar appears within milliseconds.

`dirty` is repeated in every report until `taken` names a report that held it. A report or a picture
that was skipped costs nothing. Without `taken` the page goes on repeating and, where section 6 applies,
waiting.

## 6. Layers that lie over each other

There is one picture for all layers, and some overlap: a menu over the bars, a notice over the bottom
bar, the Skip button over the (hidden, but drawn) bottom bar. The page keeps them apart:

- Where a layer lies over another one, the page cuts that area out of the lower one while it draws the
  upper. The upper one's pixels are then its own. The lower one's old pixels in that area stay valid in
  the shell's copy and in the player, which is why they must not be read again.
- What changes below an upper layer is reported when the upper one is gone.
- Where the lower one's pixels are needed nevertheless (never read before, or the upper one is
  see-through), the page leaves the upper one out of the picture for one report and puts it back after
  `taken`. The upper layer stays in `layers`, with nothing to read. Nothing of this is seen on
  the television.

The dimming is never drawn into the picture. The shell needs no special case for any of this.

## 7. When nothing is reported

The page is silent while `devicePixelRatio` is not `scale`, or the viewport differs from `width` x `height`
by two CSS pixels or more (1707 x 960 is right for 3840 x 2160 at 2.25, and 1708 x 960 for 1920 x 1080 at
1.125: the window's size and the web engine's viewport are both rounded to whole units). It looks again every 100 ms. Once it is right again everything is reported as new pixels. The shell
should keep the overlays it has meanwhile.

The first report after `on` comes at once, with a number, also where there is no layer yet.

An idle page sends nothing. While a film plays the seek line changes about once a second, also hidden.

## 8. Ping

The shell emits `ping(n)` every 500 ms while `on`. The page answers from its event loop, at once:

```json
pong(n, { "ready": true, "focused": true, "visible": true, "scale": 2.25, "mark": 17 })
```

| Member | Meaning |
|---|---|
| `ready` | the page is in this mode and the ratio and size are right |
| `focused` | `document.hasFocus()`. **False needs action** (must): without the focus Chromium stops matching `:focus`, and no button looks selected. Give the view the focus again |
| `visible` | `document.visibilityState` is `visible` |
| `scale` | the ratio the page sees |
| `mark` | the newest report |

No answer for 1.5 s: stop sending `alive`. That the page answers does not prove that pictures are drawn:
the shell judges that itself, by the number in them.

## 9. Keys

- Key events to the view have to be trusted ones with the DOM names below; the page needs `keydown` only.
- Every key goes to the page by one of two ways, never both: as a key event to the view, or through
  `shell.onRemoteKey(key, repeat)`. Both end in the same handler.
- Names are those the draft maps to (`ArrowUp`, `Enter`, `GoBack`, `MediaPlayPause`, `Info` ...). Back may
  also come as `BrowserBack`, the web engine's own name for it.
- Repeats: `repeat` true for every one after the first. Held Left and Right seek in growing steps; repeats of
  OK and Back are ignored by the page.
- The page gives a held key no meaning and has nothing for the emergency exit. The first press of Back does
  what Back does (hides the controls, closes a menu, leaves the film); what happens after 2 s is the external
  player's.
- Home never comes to the page.

Playback speed: while `exclusive-display` is set, *Speed* answers with a notice and sets nothing.

An add-on's subtitle file: as before, `sub-add` goes to the shell, which moves the film into the window.

## 10. Departures from the design

| Design | Here | Why |
|---|---|---|
| 3.3: the shell cuts each layer's whole box out of the one picture | cuts and turns (section 6), `dirty` as the only thing to read | boxes overlap; each would hold the others' pixels, and would be blended twice |
| 3.3 rule 3: the shell reads whole layers after 300 ms and every 2 s and compares | the page names what can be compared, in `check`: 300 ms after a change and at most every 2 s, for layers that show | only the page knows which part of a box holds that layer's own pixels |
| nothing said about matching reports and pictures | the number in the picture, and `taken` | otherwise pixels are read too early and corrected 300 ms later, in sight |
| `side` for the cast preview and panel | `preview` and `panel` | one lies below the title, the other above the skip button |
| flash and ring on the film's rate, or 15 a second | the same, as `live` with `hz` | no report per frame |
| `Info.motion` | `calm`, per kind | the owner's decision: automatic, and per state |
| cast preview and panel, Stats: later milestones | they are layers now | the page shows them during a film anyway; left out they would end up in the other layers' pixels |
