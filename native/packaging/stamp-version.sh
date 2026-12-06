#!/bin/sh
# Writes a release's version into what gets built: CMake's PROJECT_VERSION
# and the newest <release> of the metainfo (the version Flatpak reports).
# CI runs this in the build job only; the result is never committed.
#   sh native/packaging/stamp-version.sh 1.2.3 [YYYY-MM-DD]
set -eu
version="${1:-}"
date="${2:-$(date -u +%F)}"
# expr matches the whole string: a second line cannot slip through as it can with grep.
if ! expr "X$version" : 'X[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*$' > /dev/null; then
    echo "usage: $0 MAJOR.MINOR.PATCH [YYYY-MM-DD]" >&2
    exit 2
fi
dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
cmake="$dir/../CMakeLists.txt"
meta="$dir/io.github.shreyasajj.StremioTV.metainfo.xml"

sed -E "s/^(project\(StremioTVNative VERSION )[0-9.]+/\1$version/" "$cmake" > "$cmake.tmp"
mv "$cmake.tmp" "$cmake"
grep -q "^project(StremioTVNative VERSION $version " "$cmake"

# This version's entry first, once.
awk -v version="$version" -v date="$date" '
    index($0, "<release version=\"" version "\"") { next }
    { print }
    /<releases>/ { print "    <release version=\"" version "\" date=\"" date "\"/>" }
' "$meta" > "$meta.tmp"
mv "$meta.tmp" "$meta"
grep -A1 '<releases>' "$meta" | grep -q "<release version=\"$version\" date=\"$date\"/>"
echo "Stamped $version ($date)"
