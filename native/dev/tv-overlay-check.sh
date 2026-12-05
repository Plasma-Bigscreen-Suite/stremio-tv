#!/bin/sh
# Shows that a passive overlay (a layer-shell window that takes no keyboard focus) does not
# disturb Stremio TV's playback. It records Stremio TV's MPRIS PlaybackStatus and Position once
# a second before, during and after the overlay, and judges the samples.
#
# It only reads D-Bus properties and shows one small window for DURING seconds. Run it in the
# desktop session, with something playing in Stremio TV:
#   sh native/dev/tv-overlay-check.sh | tee overlay-check.log
#
# Settings (environment): BEFORE, DURING, AFTER (seconds, default 3, 8, 3); OVERLAY_CMD (the
# overlay to show, default: passive-overlay.qml next to this script, through qml6/qml);
# STREMIO_TV_APP_ID (default io.github.shreyasajj.StremioTV).
#
# Exit codes: 0 PASS (playing throughout, position always advancing); 1 FAIL; 2 nothing is
# playing; 3 INCONCLUSIVE (no overlay could be shown, or it was gone before the end).
set -eu

DEST=org.mpris.MediaPlayer2.${STREMIO_TV_APP_ID:-io.github.shreyasajj.StremioTV}
BEFORE=${BEFORE:-3}
DURING=${DURING:-8}
AFTER=${AFTER:-3}
here=$(cd "$(dirname "$0")" && pwd)

prop() {
    dbus-send --session --print-reply --reply-timeout=2000 --dest="$DEST" /org/mpris/MediaPlayer2 \
        org.freedesktop.DBus.Properties.Get string:org.mpris.MediaPlayer2.Player string:"$1" 2>/dev/null \
        | sed -n 's/^ *variant *[a-z0-9]* *"\{0,1\}\([^"]*\)"\{0,1\}$/\1/p'
}

status=$(prop PlaybackStatus)
if [ "$status" != Playing ]; then
    echo "not playing (${status:-no MPRIS player}): start playback in Stremio TV first"
    exit 2
fi

if [ -z "${OVERLAY_CMD:-}" ]; then
    qml=
    for candidate in qml6 qml /usr/lib/qt6/bin/qml; do
        if command -v "$candidate" >/dev/null 2>&1; then
            qml=$(command -v "$candidate")
            break
        fi
    done
    if [ -z "$qml" ]; then
        echo "no qml runtime found: set OVERLAY_CMD to a command that shows a passive overlay"
        exit 3
    fi
    OVERLAY_CMD="env QT_QPA_PLATFORM=wayland '$qml' '$here/passive-overlay.qml'"
fi

log=$(mktemp)
overlay=
cleanup() {
    if [ -n "$overlay" ]; then kill "$overlay" 2>/dev/null || true; fi
    rm -f "$log"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# sample PHASE COUNT: one line per second, "phase second status position_us".
sample() {
    i=1
    while [ "$i" -le "$2" ]; do
        s=$(prop PlaybackStatus)
        p=$(prop Position)
        line="$1 $i ${s:--} ${p:--}"
        echo "$line"
        echo "$line" >> "$log"
        sleep 1
        i=$((i + 1))
    done
}

start=$(date +%s)
echo "phase second status position_us"
sample before "$BEFORE"
sh -c "exec $OVERLAY_CMD" &
overlay=$!
sample during "$DURING"
alive=no
if kill -0 "$overlay" 2>/dev/null; then alive=yes; fi
kill "$overlay" 2>/dev/null || true
wait "$overlay" 2>/dev/null || true
overlay=
sample after "$AFTER"
elapsed=$(($(date +%s) - start))

need=$((BEFORE + DURING + AFTER - 3))
verdict=$(awk -v need="$need" '
    { if ($3 != "Playing") bad = 1
      if ($4 !~ /^[0-9]+$/) bad = 1
      else { if (n && $4 + 0 <= last) bad = 1; if (!n) first = $4 + 0; last = $4 + 0; n++ } }
    END { advance = (last - first) / 1000000
          printf "%s %.1f\n", (bad || advance < need) ? "FAIL" : "PASS", advance }' "$log")
result=${verdict% *}
advance=${verdict#* }

if [ "$alive" != yes ]; then
    echo "RESULT: INCONCLUSIVE (the overlay was not running at the end of the during phase; advance $advance s in $elapsed s)"
    exit 3
fi
echo "RESULT: $result (position advanced $advance s in $elapsed s)"
if [ "$result" = PASS ]; then exit 0; fi
exit 1
