// Names the rows of Node's JUnit report after the flow that ran them.
//
// The report groups test cases by their `file` attribute, else their `classname`, else the
// enclosing suite. A check of a flow (test/lib/flow.js) is a subtest created inside flow.js, so
// Node records flow.js as its file, and some Node versions write classname="test" for every
// case. Both would put every check of every flow into one row. relabel() drops the flow.js file
// attribute and replaces classname="test" by the name of the enclosing <testsuite>.
//
// Node's reporter writes one element per line, so this works line by line.

const FLOW_FILE = / file="[^"]*[\\/]test[\\/]lib[\\/]flow\.js"/;

function relabel(xml) {
  const suites = [];
  return xml.split('\n').map((line) => {
    const open = /^\s*<testsuite (?:[^>]*\s)?name="([^"]*)"[^>]*?(\/?)>/.exec(line);
    if (open) {
      if (!open[2]) suites.push(open[1]);
      return line;
    }
    if (/^\s*<\/testsuite>/.test(line)) {
      suites.pop();
      return line;
    }
    if (!/^\s*<testcase /.test(line)) return line;
    let out = line.replace(FLOW_FILE, '');
    const suite = suites[suites.length - 1];
    if (suite !== undefined) out = out.replace(/ classname="test"/, ` classname="${suite}"`);
    return out;
  }).join('\n');
}

module.exports = { relabel };
