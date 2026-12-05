#!/bin/sh
# Build the native shell and run its end-to-end test on a headless Wayland
# compositor inside the dev container. From the repo root:
#   docker build -t stremio-tv-native-dev native/dev
#   docker run --rm --shm-size=2g -v "$PWD":/src -w /src -e SHOTS=1 stremio-tv-native-dev sh native/dev/run-tests.sh
# COVERAGE=ON builds with gcov counters and writes the C++ line coverage as
# Cobertura XML next to the JavaScript coverage (CI_COVERAGE_DIR, or
# coverage/integration).
set -e
# The application owns a session-bus name before creating a window. CI runners
# need their own bus, independent of any host desktop session.
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    exec dbus-run-session -- sh "$0" "$@"
fi
BUILD=/tmp/stremio-tv-build
COVERAGE="${COVERAGE:-OFF}"
cmake -S native -B "$BUILD" -G Ninja -DCMAKE_BUILD_TYPE=RelWithDebInfo \
  -DSTREMIO_TV_COVERAGE="$COVERAGE" >/dev/null
cmake --build "$BUILD"
. "$(dirname "$0")/weston-env.sh"
export LANG=C.UTF-8
status=0
NATIVE_BIN="$BUILD/stremio-tv-native" node test/run-level.js integration || status=$?
if [ "$COVERAGE" = ON ]; then
    out="${CI_COVERAGE_DIR:-coverage/integration}"
    mkdir -p "$out"
    # The shell's own sources: not Qt's generated code in the build
    # directory, not the bundled QR code library. The moc output is skipped
    # before gcov runs: it names its headers by a path gcov cannot open.
    gcovr --root . --object-directory "$BUILD" --gcov-exclude-directories '.*_autogen' \
      --filter 'native/' --exclude 'native/third_party/' \
      --cobertura "$out/native.xml" --txt - || status=$?
fi
exit "$status"
