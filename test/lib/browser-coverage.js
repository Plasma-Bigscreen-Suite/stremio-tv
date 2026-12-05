// Keeps the JavaScript coverage Chromium measured (precise, block level) in
// the files Node writes for NODE_V8_COVERAGE, so `c8` reports what ran in the
// browser together with what ran in Node. Under `c8 node --test …` the
// variable is set; without it nothing is written.
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..', '..');
let seq = 0;

// The native shell injects one script: qwebchannel.js, a newline, bridge.js
// and this sourceURL line (ShellBridge::injectScript). Its coverage is cut
// down to the part that is native/bridge.js.
const BRIDGE_URL = 'stremio-tv-bridge.js';
const BRIDGE_SUFFIX = `\n//# sourceURL=${BRIDGE_URL}\n`;
const BRIDGE_FILE = path.join(ROOT, 'native', 'bridge.js');

// functions: V8 function coverage of the whole script; the first function is
// the script itself, spanning [0, script length). Ranges are moved by the
// offset of bridge.js and clipped to it; functions outside it are dropped.
function bridgeFunctions(functions) {
  const length = fs.readFileSync(BRIDGE_FILE, 'utf8').length;
  const total = functions[0]?.ranges[0]?.endOffset;
  const start = total - BRIDGE_SUFFIX.length - length;
  if (!(start >= 0)) return null;
  const out = [];
  for (const fn of functions) {
    const ranges = fn.ranges
      .map((r) => ({ ...r, startOffset: Math.max(0, r.startOffset - start), endOffset: Math.min(length, r.endOffset - start) }))
      .filter((r) => r.endOffset > r.startOffset);
    // A function whose own extent is outside bridge.js is not part of it.
    const [own] = fn.ranges;
    if (fn !== functions[0] && (own.endOffset <= start || own.startOffset >= start + length)) continue;
    if (ranges.length) out.push({ ...fn, ranges });
  }
  return out;
}

// http://127.0.0.1:<port>/ui/js/x.js (the test's static server) and
// file:///…/ui/js/x.js (the native shell) -> file URL of the source, or null
// for anything that is not a file of this repository.
function sourceUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  let file;
  if (parsed.protocol === 'file:') file = decodeURIComponent(parsed.pathname);
  else if (parsed.hostname === '127.0.0.1') file = path.join(ROOT, decodeURIComponent(parsed.pathname));
  else return null;
  file = path.normalize(file);
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file)) return null;
  return pathToFileURL(file).href;
}

// entries: [{ url, functions }] as Profiler.takePreciseCoverage returns them.
function saveCoverage(entries) {
  const dir = process.env.NODE_V8_COVERAGE;
  if (!dir) return 0;
  // A page that was reloaded reports a script once per load. A coverage file
  // holds each URL once, so the loads go to separate files.
  const files = [];
  for (const entry of entries) {
    let url, functions = entry.functions;
    if (entry.url === BRIDGE_URL) {
      url = pathToFileURL(BRIDGE_FILE).href;
      functions = bridgeFunctions(functions);
    } else {
      url = sourceUrl(entry.url);
    }
    if (!url || !functions) continue;
    let file = files.find((f) => !f.has(url));
    if (!file) files.push(file = new Map());
    file.set(url, { scriptId: String(entry.scriptId || 0), url, functions });
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) {
    const name = `coverage-browser-${process.pid}-${Date.now()}-${++seq}.json`;
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ result: [...file.values()] }));
  }
  return files.length;
}

module.exports = { saveCoverage, sourceUrl, bridgeFunctions, BRIDGE_SUFFIX };
