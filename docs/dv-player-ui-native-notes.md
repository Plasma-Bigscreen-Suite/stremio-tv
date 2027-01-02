# Player UI over a Dolby Vision film: notes of the native side

The contract is `docs/dv-player-ui-interface.md` on the page's branch. This file holds what the
native side needs from it or assumes where it says nothing. What the contract says wins.

## Needed from the page

1. **One report per page frame that holds the whole state**, not a difference: every layer with its
   name, its box in CSS pixels (fractions allowed, relative to the viewport), whether it shows, its
   fade time, its `z`, and for the scrim a colour and an opacity in place of pixels. The shell
   compares it with the last one.
2. **What changed inside a layer**, as boxes in CSS pixels in the same report. None: nothing was
   painted. A report without boxes for a layer that the shell has never read means all of it.
3. **The report comes after the change**, in the animation frame or later. Web channel and picture
   arrive by different ways, so the shell goes on reading a reported box for 300 ms and sends only
   what differs; the page need not wait for its own painting.
4. **For an animation**: a report at its start with the box it will need at most, and one at its end.
   Between the two the shell reads that box in every picture it draws.
5. **An answer to a ping** each 500 ms, from the page's event loop.
6. **`visible` at once.** A layer that is hidden keeps its picture (the page holds it drawn), so
   that showing it costs no pixels.

## What the shell gives

- The film's picture size, ratio and refresh rate, and whether the off-screen mode is on.
- Per layer state that is too slow for the film: `reduced`, by name, until the film ends.
- Keys as trusted key events in the page (`keydown`, `repeat`, `keyup`); not `shell.onRemoteKey`
  while the mode is on.
