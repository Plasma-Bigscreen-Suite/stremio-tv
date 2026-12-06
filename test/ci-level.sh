#!/bin/sh
# One test level as CI runs it (the shared workflow's unit, component and integration jobs):
# the web UI's tests in Node and Chromium on the runner, then the native shell's tests of the
# same level in the dev container (native/dev). Both write JUnit XML into $CI_RESULTS_DIR and
# Cobertura into $CI_COVERAGE_DIR, each in its own subdirectory.
#   sh test/ci-level.sh unit|component|integration
# The web UI's integration tests drive the native binary, so they run inside the container
# (native/dev/run-tests.sh integration).
set -u
level="${1:-}"
case "$level" in
    unit|component|integration) ;;
    *) echo "usage: test/ci-level.sh unit|component|integration" >&2; exit 2 ;;
esac
: "${CI_RESULTS_DIR:=test-results/$level}" "${CI_COVERAGE_DIR:=coverage/$level}"
temp="${RUNNER_TEMP:-/tmp}"

# In CI the shared workflow has built the image (with a layer cache) and named it CI_IMAGE.
# Otherwise it builds here, while the Node tests run.
image="${CI_IMAGE:-stremio-tv-native-dev}"
build=""
if [ -z "${CI_IMAGE:-}" ]; then
    log="$temp/native-image-$level.log"
    started=$(date +%s)
    docker build -t "$image" native/dev > "$log" 2>&1 &
    build=$!
fi

status=0
if [ "$level" != integration ]; then
    CI_RESULTS_DIR="$CI_RESULTS_DIR/web" CI_COVERAGE_DIR="$CI_COVERAGE_DIR/web" \
        node test/run-level.js "$level" || status=1
fi

if [ -n "$build" ]; then
    if ! wait "$build"; then
        cat "$log"
        echo "::error::the dev image did not build"
        exit 1
    fi
    echo "Dev image ready $(( $(date +%s) - started )) s after the start of this level"
else
    echo "Dev image $image built by the workflow"
fi

# The component tests get a network of their own in a public test range (TEST-NET-3,
# RFC 5737): the phone setup page must refuse a peer outside the home network, and its mDNS
# lookup sends multicast that should reach nothing but the test's own responder.
network=""
if [ "$level" = component ]; then
    docker network inspect stv-public > /dev/null 2>&1 \
        || docker network create --subnet 203.0.113.0/24 stv-public > /dev/null
    network="--network stv-public -e STREMIO_TV_TEST_NETWORK=1"
fi

# The integration level starts the app the way a first start does, and a first start installs
# the default addons (OFFICIAL_ADDONS in ui/js/addons.js) from strem.io. Here their hosts resolve
# to the container itself, so that download fails at once on every run instead of depending on
# whether a server outside the machine answers within the app's timeout. The tests use their mock
# addon.
if [ "$level" = integration ]; then
    network="--add-host v3-cinemeta.strem.io:127.0.0.1 --add-host opensubtitles-v3.strem.io:127.0.0.1"
fi

# The workspace is mounted at its own path so the coverage reports name the files as the
# runner does. Chromium needs more shared memory than Docker's 64 MB default.
mkdir -p "$CI_RESULTS_DIR/native" "$CI_COVERAGE_DIR/native"
# shellcheck disable=SC2086
docker run --rm --shm-size=2g -v "$PWD":"$PWD" -w "$PWD" -v "$temp":"$temp" \
    -e CI_RESULTS_DIR="$CI_RESULTS_DIR/native" -e CI_COVERAGE_DIR="$CI_COVERAGE_DIR/native" \
    -e RUNNER_TEMP="$temp" -e SHOTS=1 -e COVERAGE=ON -e STREMIO_TV_TEST_STRICT=1 \
    -e STREMIO_TV_BUILD="$temp/native-build" $network \
    "$image" sh native/dev/run-tests.sh "$level" || status=1
exit "$status"
