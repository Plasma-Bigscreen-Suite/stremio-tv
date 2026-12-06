// Runs one test level the way CI does: node --test under c8, JUnit XML into
// CI_RESULTS_DIR and Cobertura into CI_COVERAGE_DIR (test-results/<level>
// and coverage/<level> when they are not set).
//   node test/run-level.js unit|component|integration
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { relabel } = require('./lib/junit-rows.js');

const ROOT = path.join(__dirname, '..');
const level = process.argv[2];
const dir = path.join(__dirname, level || '');
if (!['unit', 'component', 'integration'].includes(level) || !fs.existsSync(dir)) {
  console.error('usage: node test/run-level.js unit|component|integration');
  process.exit(2);
}

const results = process.env.CI_RESULTS_DIR || path.join(ROOT, 'test-results', level);
const coverage = process.env.CI_COVERAGE_DIR || path.join(ROOT, 'coverage', level);
// c8's raw V8 files must stay out of the coverage directory.
const temp = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), `c8-${level}-`));
fs.mkdirSync(results, { recursive: true });

const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort()
  .map((f) => path.join('test', level, f));
const junit = path.join(results, 'junit.xml');
const run = spawnSync(process.execPath, [
  require.resolve('c8/bin/c8.js'),
  '--all', '--include=ui/js/**', '--include=native/bridge.js',
  '--reporter=cobertura', '--reporter=text',
  `--reports-dir=${coverage}`, `--temp-directory=${temp}`,
  process.execPath, '--test',
  // The browser tests share the mock addon's port.
  '--test-concurrency=1',
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  '--test-reporter=junit', `--test-reporter-destination=${junit}`,
  ...files,
], { cwd: ROOT, stdio: 'inherit' });
fs.rmSync(temp, { recursive: true, force: true });
// One report row per flow, not one for test/lib/flow.js (see junit-rows.js).
if (fs.existsSync(junit)) fs.writeFileSync(junit, relabel(fs.readFileSync(junit, 'utf8')));
process.exit(run.status ?? 1);
