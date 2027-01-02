# Player UI over a Dolby Vision film: notes of the native side

The contract is `docs/dv-player-ui-interface.md` on the page's branch, and what it says wins. This
file says how the shell keeps it and what it assumes where the contract leaves room.

## How the shell keeps it

- **Off unless asked for.** The view moves only with Qt Quick's single-threaded render loop
  (`STREMIO_TV_RENDER_LOOP=basic`), or when `STREMIO_TV_PLAYER_UI=on` says so. Otherwise `state.on`
  stays false for good, and the external player shows its own controls.
- **Keys are key events** of the view, trusted ones. `shell.onRemoteKey` is silent while the player
  forwards its keys and works as before otherwise. The shell makes the repeats of held arrows itself
  (600 ms, then every 40 ms): the remote's own keyboard sends none. Back arrives as `BrowserBack`, the
  name the web engine has for that key in the window as well, and not as `GoBack`.
- **A report is one batch** if it changes eight layers or fewer. With more, what is seen goes first.
- **Pixels are compared always**, those in `dirty` too (in `check` up to two steps of 255 count as the same). A repeated or too large `dirty` costs a read
  and no upload.
- **A larger picture that is not seen yet** is uploaded in slices and faded in once it is complete.
- **Slices of something in sight** (Stats) only for a kind in `calm`.
- **Subtitles**: `sub-scale` always reaches the external player; `sub-margin-x`, `sub-margin-y` and
  `sub-align-x` only while it forwards its keys, as its own controls are somewhere else.

## What it assumes

1. **The display can be back before the desktop has an output.** The view cannot move then: in a
   window without an output it would stand still. So `exclusive-display` may turn false a moment
   *before* the view is back and `on` is false, the other way round than in section 2. The page
   ignores `blur` while `on` is set, which covers it.
2. **`resync` also means "I have no picture with your number"**: the newest report has been without
   one for 1.5 s. A report with a new number is the right answer. At most once in 1.5 s.
3. **`ready` false is not a fault.** The page then neither gets the keys nor loses its place: the
   shell waits. Without `alive` the player takes its keys back after its own 1.5 s.
4. **After a fallback `on` turns true again** by itself about a second later, unless Back was held.
   The keys follow when `pong` says `ready` and a first report has been found in a picture.
5. **Between two films that keep the display `on` stays set** and the view stays off-screen. Another
   picture size comes as a new `state`, with `on` true before and after.
6. **`calm` grows one kind at a time** and is empty again with the next hand-over of the display. What
   counts is the rate of the film's own pictures with nothing over them, so a film that had something
   over it from the first second on has nothing to compare with yet, and nothing is called late.

## Measured by the shell, per look (2 s)

Pictures the film got, whether anything was over it, and the bytes sent per kind. Under 95 % of the
film's own rate twice in a row, the kind that sent the most is put into `calm`.
