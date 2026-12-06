// node --test test/unit/run-level.test.js
const test = require('node:test');
const assert = require('node:assert');
const { relabel } = require('../lib/junit-rows.js');

const REPORT = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<testsuites>',
  '\t<testsuite name="remote-control UI flow" time="0.1" tests="2" failures="1">',
  '\t\t<testcase name="a works" time="0.1" classname="test" file="/w/repo/test/lib/flow.js"/>',
  '\t\t<testcase name="b fails" time="0.1" classname="test" file="/w/repo/test/lib/flow.js" failure="b">',
  '\t\t\t<failure type="testCodeFailure" message="b">',
  'Error: b',
  '    at check (/w/repo/test/lib/flow.js:13:9)',
  '\t\t\t</failure>',
  '\t\t</testcase>',
  '\t</testsuite>',
  '\t<testcase name="plain test" time="0.1" classname="test" file="/w/repo/test/unit/x.test.js"/>',
  '\t<testsuite name="native shell end to end" time="0.1" tests="1">',
  '\t\t<testcase name="app starts" time="0.1" classname="test"/>',
  '\t\t<testsuite name="nested group" time="0.1" tests="1">',
  '\t\t\t<testcase name="inner" time="0.1" classname="test"/>',
  '\t\t</testsuite>',
  '\t\t<testcase name="after the group" time="0.1" classname="test"/>',
  '\t</testsuite>',
  '\t<testcase name="top level" time="0.1" classname="test"/>',
  '</testsuites>',
].join('\n');

const cases = (xml) => xml.split('\n').filter((l) => /<testcase /.test(l));

test('strips flow.js file attributes', () => {
  const out = relabel(REPORT);
  assert.ok(!out.includes('test/lib/flow.js"'), 'no testcase names flow.js as its file');
  // The stack trace inside the failure is test output, not an attribute: it stays.
  assert.ok(out.includes('at check (/w/repo/test/lib/flow.js:13:9)'));
});

test('keeps file attributes of ordinary tests', () => {
  const plain = cases(relabel(REPORT)).find((l) => l.includes('name="plain test"'));
  assert.ok(plain.includes(' file="/w/repo/test/unit/x.test.js"'), plain);
  assert.ok(plain.includes(' classname="test"'), 'a case outside every suite keeps its classname');
});

test('replaces classname "test" by the enclosing suite name', () => {
  const byName = Object.fromEntries(cases(relabel(REPORT))
    .map((l) => [/name="([^"]*)"/.exec(l)[1], /classname="([^"]*)"/.exec(l)[1]]));
  assert.deepStrictEqual(byName, {
    'a works': 'remote-control UI flow',
    'b fails': 'remote-control UI flow',
    'plain test': 'test',
    'app starts': 'native shell end to end',
    inner: 'nested group',
    'after the group': 'native shell end to end',
    'top level': 'test',
  });
});

test('leaves other classnames and self-closing suites alone', () => {
  const xml = [
    '<testsuites>',
    '\t<testsuite name="empty" tests="0"/>',
    '\t<testsuite name="outer" tests="1">',
    '\t\t<testcase name="x" classname="tst_pure"/>',
    '\t\t<testcase name="y" classname="test"/>',
    '\t</testsuite>',
    '</testsuites>',
  ].join('\n');
  const out = relabel(xml);
  assert.ok(out.includes('<testcase name="x" classname="tst_pure"/>'));
  assert.ok(out.includes('<testcase name="y" classname="outer"/>'), 'the self-closing suite was not left open');
});

test('leaves well-formed XML', () => {
  const out = relabel(REPORT);
  const count = (re) => (out.match(re) || []).length;
  assert.strictEqual(count(/<testsuite /g), count(/<\/testsuite>/g));
  assert.strictEqual(count(/<testcase /g), cases(REPORT).length);
  assert.strictEqual(out.split('\n').length, REPORT.split('\n').length);
});
