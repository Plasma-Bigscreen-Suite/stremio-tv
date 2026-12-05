// Keeps the JavaScript coverage Chromium measured (precise, block level) in
// the files Node writes for NODE_V8_COVERAGE, so `c8` reports what ran in the
// browser together with what ran in Node. Under `c8 node --test …` the
// variable is set; without it nothing is written.
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..', '..');
let seq = 0;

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
    const url = sourceUrl(entry.url);
    if (!url) continue;
    let file = files.find((f) => !f.has(url));
    if (!file) files.push(file = new Map());
    file.set(url, { scriptId: String(entry.scriptId || 0), url, functions: entry.functions });
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) {
    const name = `coverage-browser-${process.pid}-${Date.now()}-${++seq}.json`;
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ result: [...file.values()] }));
  }
  return files.length;
}

module.exports = { saveCoverage, sourceUrl };
