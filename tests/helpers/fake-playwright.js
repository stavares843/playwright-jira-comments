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
    // The same rules as Playwright's TestCase.outcome().
    outcome() {
      const ran = fullResults.filter((r) => r.status !== 'interrupted');
      if (ran.every((r) => r.status === 'skipped')) return 'skipped';
      const failures = ran.filter((r) => r.status !== expectedStatus);
      if (!failures.length) return 'expected';
      if (failures.length === ran.length) return 'unexpected';
      return 'flaky';
    },
  };
}

/**
 * Run a reporter over a list of fake tests the way Playwright would.
 */
async function runReporter(reporter, tests, { duration = 5000, status, startTime, shard = null, projectSuites } = {}) {
  const suite = { allTests: () => tests };
  // The root suite's project suites, by project name. A merged report has
  // one per project per shard report.
  if (projectSuites) suite.suites = projectSuites.map((name) => ({ title: name, project: () => ({ name }) }));
  reporter.onBegin({ rootDir: ROOT, shard }, suite);
  return reporter.onEnd({
    status: status || (tests.some((t) => t.outcome() === 'unexpected') ? 'failed' : 'passed'),
    duration,
    startTime: startTime || new Date(),
  });
}

// The smallest valid PNG: a 1x1 transparent pixel.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

module.exports = { makeTest, runReporter, PNG, ROOT };
