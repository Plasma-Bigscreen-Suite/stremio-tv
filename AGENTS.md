# Stremio TV: notes for agents

A TV-first Stremio client: one Qt 6 C++ process (`native/`: libmpv item, Qt WebEngine view,
QWebChannel objects, the D-Bus control interface) hosting a plain HTML/CSS/JS UI (`ui/`). Shipped
as a Flatpak. See `README.md` and `native/README.md`.

## Rules

- Use conventional commit messages (`feat:`, `fix:`, `docs:` ...); they drive releases.
- Never mention Claude, Claude Code or Anthropic in commits, pull requests, code or docs. Do not add
  `Co-Authored-By` lines or "Generated with" lines.
- Third-party actions are pinned to a full commit SHA and run on node24.
- Reporting stays read-only: report jobs read and comment, they never change the repository.
- The CI workflows come from `shreyasajj/ci` at `@latest`. Change shared behaviour there, not here.
- Versions are never committed: the release's version comes from the tag and is stamped into the
  build by `native/packaging/stamp-version.sh`. The release assets keep their names
  (`stremio-tv-x86_64.flatpak`, `stremio-tv-aarch64.flatpak`, `SHA256SUMS`): the updater
  downloads them by name.

## Tests

- `test/unit`: pure modules in Node, no browser, no network, no processes.
- `test/component`: the web UI in headless Chromium against the mock addon
  (`test/lib/mock-addon.js`) and, for the libmpv path, a simulated native shell
  (`test/lib/fake-native-shell.js`).
- `test/integration`: the real binary on a headless Wayland compositor in the dev container
  (`native/dev`), driven over the DevTools protocol, D-Bus and MQTT.
- `node test/run-level.js <level>` runs a level as CI does. Coverage is line coverage of `ui/js`,
  `native/bridge.js` and the C++ in `native/` (not `Main.qml`, not `native/third_party`), combined
  over the three levels; the gate in `.github/workflows/ci.yml` only goes up.
- No blanket coverage exclusions. One is allowed only for code that cannot run in CI (real
  hardware), with its reason next to it.
