#!/bin/sh
# Build the native shell and run one test level inside the dev container. From the repo root:
#   docker build -t stremio-tv-native-dev native/dev
#   docker run --rm --shm-size=2g -v "$PWD":/src -w /src -e SHOTS=1 stremio-tv-native-dev sh native/dev/run-tests.sh [level]
# Levels:
#   unit         tst_pure: the shell's pure functions
#   component    every other tst_* program: one class against fake peers (private bus,
#                local sockets, a real or fake MQTT broker, libmpv without a window)
#   integration  (default) the real binary on headless Weston, driven by
#                test/integration through node test/run-level.js
# The build is made once (STREMIO_TV_BUILD, default /tmp/stremio-tv-build) and reused by the
# next level. COVERAGE=ON builds with gcov counters and writes the C++ line coverage of this
# level as Cobertura XML (CI_COVERAGE_DIR, or coverage/<level>); Qt Test results go to
# CI_RESULTS_DIR (or test-results/<level>) as JUnit XML.
set -e
# The application and the component tests own session-bus names. CI runners need their own
# bus, independent of any host desktop session.
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    exec dbus-run-session -- sh "$0" "$@"
fi
LEVEL="${1:-integration}"
case "$LEVEL" in
    unit|component|integration) ;;
    *) echo "usage: run-tests.sh [unit|component|integration]" >&2; exit 2 ;;
esac
BUILD="${STREMIO_TV_BUILD:-/tmp/stremio-tv-build}"
COVERAGE="${COVERAGE:-OFF}"
RESULTS="${CI_RESULTS_DIR:-test-results/$LEVEL}"
mkdir -p "$RESULTS"
cmake -S native -B "$BUILD" -G Ninja -DCMAKE_BUILD_TYPE=RelWithDebInfo \
  -DSTREMIO_TV_COVERAGE="$COVERAGE" -DSTREMIO_TV_TESTS=ON >/dev/null
cmake --build "$BUILD"
# Each level measures only what it ran.
if [ "$COVERAGE" = ON ]; then
    find "$BUILD" -name '*.gcda' -delete
fi
export LANG=C.UTF-8

# run_qtest PROGRAM: one Qt Test program, JUnit into $RESULTS, plain text on stdout. Those that
# draw with OpenGL need a compositor: Qt's offscreen platform has none.
run_qtest() {
    name=$(basename "$1")
    echo "=== $name"
    case "$name" in
        tst_picturewindow|tst_playerui)
            (
                . "$(dirname "$0")/weston-env.sh"
                status=0
                "$1" -o "$RESULTS/$name.xml,junitxml" -o -,txt || status=$?
                kill "$WESTON_PID" && wait "$WESTON_PID" || true
                exit "$status"
            ) ;;
        *) QT_QPA_PLATFORM=offscreen "$1" -o "$RESULTS/$name.xml,junitxml" -o -,txt ;;
    esac
}

status=0
case "$LEVEL" in
    unit)
        run_qtest "$BUILD/tests/tst_pure" || status=$?
        ;;
    component)
        found=0
        for program in "$BUILD"/tests/tst_*; do
            [ -f "$program" ] && [ -x "$program" ] || continue
            [ "$(basename "$program")" = tst_pure ] && continue
            found=1
            run_qtest "$program" || status=1
        done
        if [ "$found" = 0 ]; then echo "no component test programs" >&2; status=1; fi
        ;;
    integration)
        . "$(dirname "$0")/weston-env.sh"
        NATIVE_BIN="$BUILD/stremio-tv-native" node test/run-level.js integration || status=$?
        ;;
esac

if [ "$COVERAGE" = ON ]; then
    out="${CI_COVERAGE_DIR:-coverage/$LEVEL}"
    mkdir -p "$out"
    # The shell's own sources: not Qt's generated code in the build directory, not the
    # bundled QR code library, not the tests. The moc output is skipped before gcov runs: it
    # names its headers by a path gcov cannot open.
    gcovr --root . --object-directory "$BUILD" --gcov-exclude-directories '.*_autogen' \
      --filter 'native/' --exclude 'native/third_party/' --exclude 'native/tests/' \
      --cobertura "$out/native.xml" --txt - || status=$?
fi
exit "$status"
