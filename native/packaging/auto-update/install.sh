#!/bin/sh
# Keeps the Stremio TV Flatpak up to date from the project's GitHub releases.
#
#   sh install.sh             install the updater and a daily timer (per user)
#   sh install.sh --remove    take both away again
#
# The updater compares the installed version with the latest release, downloads
# the bundle for this machine, checks it against the release's SHA256SUMS and
# installs it. A running app keeps playing; the new version starts next time.
set -eu

BIN="$HOME/.local/bin/stremio-tv-update"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

if [ "${1:-}" = "--remove" ]; then
  systemctl --user disable --now stremio-tv-update.timer 2>/dev/null || true
  rm -f "$BIN" "$UNITS/stremio-tv-update.service" "$UNITS/stremio-tv-update.timer"
  systemctl --user daemon-reload 2>/dev/null || true
  echo "Stremio TV auto-update removed."
  exit 0
fi

mkdir -p "$(dirname "$BIN")" "$UNITS"

cat > "$BIN" <<'UPDATER'
#!/bin/sh
# Installed by native/packaging/auto-update/install.sh. Run by hand to update now.
set -eu

APP=io.github.shreyasajj.StremioTV
REPO="${STREMIO_TV_REPO:-Plasma-Bigscreen-Suite/stremio-tv}"
BASE="https://github.com/$REPO/releases"

if flatpak info --user "$APP" >/dev/null 2>&1; then
  scope=--user
elif flatpak info --system "$APP" >/dev/null 2>&1; then
  scope=--system
else
  echo "Stremio TV is not installed as a Flatpak; nothing to update." >&2
  exit 1
fi

installed=$(flatpak info "$scope" "$APP" | sed -n 's/^ *Version: *//p' | head -n 1)
case "$(flatpak info "$scope" "$APP" | sed -n 's/^ *Arch: *//p' | head -n 1)" in
  aarch64) arch=aarch64 ;;
  *) arch=x86_64 ;;
esac

# /releases/latest redirects to /releases/tag/<tag>.
tag=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$BASE/latest" | sed -n 's|.*/releases/tag/||p')
latest=${tag#v}
case "$latest" in
  [0-9]*.[0-9]*) ;;
  *) echo "Could not read the latest release (got '$tag')." >&2; exit 1 ;;
esac

newest=$(printf '%s\n%s\n' "$installed" "$latest" | sort -V | tail -n 1)
if [ -n "$installed" ] && { [ "$installed" = "$latest" ] || [ "$newest" = "$installed" ]; }; then
  echo "Stremio TV $installed is up to date (latest release: $latest)."
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bundle="stremio-tv-$arch.flatpak"
echo "Updating Stremio TV ${installed:-?} -> $latest"
curl -fsSL --retry 3 -o "$work/$bundle" "$BASE/download/$tag/$bundle"

if ! curl -fsSL --retry 3 -o "$work/SHA256SUMS" "$BASE/download/$tag/SHA256SUMS"; then
  echo "Cannot verify $bundle without SHA256SUMS; leaving the installed version in place." >&2
  exit 1
fi
expected=$(awk -v name="$bundle" '$2 == name || $2 == "*" name { print $1 }' "$work/SHA256SUMS")
actual=$(sha256sum "$work/$bundle")
if [ "$expected" != "${actual%% *}" ]; then
  echo "Missing or incorrect checksum for $bundle; leaving the installed version in place." >&2
  exit 1
fi

flatpak install "$scope" --noninteractive --or-update --bundle "$work/$bundle"
echo "Stremio TV $latest installed. It starts the next time the app is opened."
UPDATER
chmod +x "$BIN"

cat > "$UNITS/stremio-tv-update.service" <<UNIT
[Unit]
Description=Update the Stremio TV Flatpak from its latest release
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=$BIN
UNIT

cat > "$UNITS/stremio-tv-update.timer" <<'UNIT'
[Unit]
Description=Check daily for a new Stremio TV release

[Timer]
OnStartupSec=10min
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
UNIT

systemctl --user daemon-reload
systemctl --user enable --now stremio-tv-update.timer
echo "Stremio TV auto-update installed: checks daily and 10 minutes after start-up."
echo "Update now: $BIN    Log: journalctl --user -u stremio-tv-update"
