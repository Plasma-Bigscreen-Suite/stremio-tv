#!/bin/sh
# Keeps the Stremio TV Flatpak up to date from the project's GitHub releases.
#
#   sh install.sh             install the updater and a daily timer (per user)
#   sh install.sh --remove    take both away again
#
# The updater compares the installed version with the latest release, downloads
# the bundle for this machine, checks it against the release's SHA256SUMS and
# installs it. A running app keeps playing; the new version starts next time.
# Settings → Update Stremio TV in the app asks for a run by leaving a request
# file in the app's own cache folder, which a path unit here watches.
set -eu

BIN="$HOME/.local/bin/stremio-tv-update"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

if [ "${1:-}" = "--remove" ]; then
  systemctl --user disable --now stremio-tv-update.timer stremio-tv-update.path 2>/dev/null || true
  rm -f "$BIN" "$UNITS/stremio-tv-update.service" "$UNITS/stremio-tv-update.timer" "$UNITS/stremio-tv-update.path"
  systemctl --user daemon-reload 2>/dev/null || true
  echo "Stremio TV auto-update removed."
  exit 0
fi

mkdir -p "$(dirname "$BIN")" "$UNITS"

cat > "$BIN" <<'UPDATER'
#!/bin/sh
# Installed by native/packaging/auto-update/install.sh. Run by hand to update now;
# with --force the latest release is installed again even when the version matches.
set -eu

APP=io.github.shreyasajj.StremioTV
REPO="${STREMIO_TV_REPO:-Plasma-Bigscreen-Suite/stremio-tv}"
BASE="https://github.com/$REPO/releases"

force=0
[ "${1:-}" = "--force" ] && force=1

# A request from the app (Settings → Update Stremio TV): "check" or "force".
# The answer goes back as one line, "<current|installed|failed> <detail>".
STATE="$HOME/.var/app/$APP/cache"
asked=0
reported=0
work=
if [ -f "$STATE/stremio-tv-update.request" ]; then
  asked=1
  grep -qx force "$STATE/stremio-tv-update.request" && force=1
  rm -f "$STATE/stremio-tv-update.status" "$STATE/stremio-tv-update.request"
fi
report() {
  reported=1
  [ "$asked" = 1 ] || return 0
  printf '%s %s\n' "$1" "$2" > "$STATE/stremio-tv-update.status.tmp"
  mv -f "$STATE/stremio-tv-update.status.tmp" "$STATE/stremio-tv-update.status"
}
fail() {
  echo "$1" >&2
  report failed "$1"
  exit 1
}
finish() {
  [ -z "$work" ] || rm -rf "$work"
  [ "$reported" = 1 ] || report failed "The update did not finish."
}
trap finish EXIT

if flatpak info --user "$APP" >/dev/null 2>&1; then
  scope=--user
elif flatpak info --system "$APP" >/dev/null 2>&1; then
  scope=--system
else
  fail "Stremio TV is not installed as a Flatpak; nothing to update."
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
  *) fail "Could not read the latest release (got '$tag')." ;;
esac

newest=$(printf '%s\n%s\n' "$installed" "$latest" | sort -V | tail -n 1)
if [ "$force" = 0 ] && [ -n "$installed" ] && { [ "$installed" = "$latest" ] || [ "$newest" = "$installed" ]; }; then
  echo "Stremio TV $installed is up to date (latest release: $latest)."
  report current "$installed"
  exit 0
fi

work=$(mktemp -d)
bundle="stremio-tv-$arch.flatpak"
echo "Updating Stremio TV ${installed:-?} -> $latest"
curl -fsSL --retry 3 -o "$work/$bundle" "$BASE/download/$tag/$bundle" || fail "Could not download $bundle."

if ! curl -fsSL --retry 3 -o "$work/SHA256SUMS" "$BASE/download/$tag/SHA256SUMS"; then
  fail "Cannot verify $bundle without SHA256SUMS; leaving the installed version in place."
fi
expected=$(awk -v name="$bundle" '$2 == name || $2 == "*" name { print $1 }' "$work/SHA256SUMS")
actual=$(sha256sum "$work/$bundle")
if [ "$expected" != "${actual%% *}" ]; then
  fail "Missing or incorrect checksum for $bundle; leaving the installed version in place."
fi

flatpak install "$scope" --noninteractive --or-update --bundle "$work/$bundle" || fail "Flatpak could not install $bundle."
report installed "$latest"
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

# The app cannot start a service from inside its sandbox; it leaves a request
# in its own cache folder and this unit runs the updater when one appears.
cat > "$UNITS/stremio-tv-update.path" <<'UNIT'
[Unit]
Description=Update Stremio TV when the app asks for it

[Path]
PathExists=%h/.var/app/io.github.shreyasajj.StremioTV/cache/stremio-tv-update.request
Unit=stremio-tv-update.service

[Install]
WantedBy=paths.target
UNIT

systemctl --user daemon-reload
systemctl --user enable --now stremio-tv-update.timer stremio-tv-update.path
echo "Stremio TV auto-update installed: checks daily and 10 minutes after start-up."
echo "Update now: $BIN (or Settings → Update Stremio TV in the app)    Log: journalctl --user -u stremio-tv-update"
