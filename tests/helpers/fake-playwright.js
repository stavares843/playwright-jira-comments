'use strict';

const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'fake-project');

/**
 * Build an object shaped like a Playwright TestCase, enough for the reporter.
 */
function makeTest({
  title,
  describes = [],
  project = 'chromium',
  file = 'checkout.spec.ts',
  line = 10,
  annotations = [],
  tags = [],
  expectedStatus = 'passed',
  results = [{ status: 'passed' }],
}) {
  const fullResults = results.map((r, i) => ({
    status: r.status,
    duration: r.duration === undefined ? 1200 : r.duration,
    retry: i,
    errors: r.errors || [],
    attachments: r.attachments || [],
    annotations: r.annotations || [],
  }));
  return {
    title,
    tags,
    annotations,
    expectedStatus,
    location: { file: path.join(ROOT, file), line, column: 5 },
    results: fullResults,
    titlePath: () => ['', project, file, ...describes, title],
    outcome() {
      const last = fullResults[fullResults.length - 1];
      if (!last || last.status === 'skipped') return 'skipped';
      if (last.status === expectedStatus) {
        return fullResults.length > 1 ? 'flaky' : 'expected';
      }
      return 'unexpected';
    },
  };
}

/**
 * Run a reporter over a list of fake tests the way Playwright would.
 */
async function runReporter(reporter, tests, { duration = 5000 } = {}) {
  const suite = { allTests: () => tests };
  reporter.onBegin({ rootDir: ROOT }, suite);
  return reporter.onEnd({ status: tests.some((t) => t.outcome() === 'unexpected') ? 'failed' : 'passed', duration });
}

// The smallest valid PNG: a 1x1 transparent pixel.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

module.exports = { makeTest, runReporter, PNG, ROOT };
