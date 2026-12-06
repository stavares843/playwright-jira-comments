import path = require('node:path');
import type JiraCommentsReporter = require('../../dist/index');

export const ROOT = path.join(__dirname, '..', '..', 'tests', 'fake-project');

interface FakeResult {
  status: string;
  duration?: number;
  errors?: { message?: string; stack?: string; value?: string }[];
  attachments?: { name: string; contentType: string; path?: string; body?: Uint8Array }[];
  annotations?: { type: string; description?: string }[];
}

/** Shaped like a Playwright TestCase, enough for the reporter. */
export function makeTest({
  title,
  describes = [],
  project = 'chromium',
  file = 'checkout.spec.ts',
  line = 10,
  annotations = [],
  tags = [],
  expectedStatus = 'passed',
  results = [{ status: 'passed' }],
}: {
  title: string;
  describes?: string[];
  project?: string;
  file?: string;
  line?: number;
  annotations?: { type: string; description?: string }[];
  tags?: string[];
  expectedStatus?: string;
  results?: FakeResult[];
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

export type FakeTest = ReturnType<typeof makeTest>;

/** Run a reporter over fake tests the way Playwright would. */
export async function runReporter(reporter: JiraCommentsReporter, tests: FakeTest[], { duration = 5000, status, startTime, shard = null, projectSuites }: {
  duration?: number;
  status?: string;
  startTime?: Date;
  shard?: { current: number; total: number } | null;
  projectSuites?: string[];
} = {}) {
  const suite: { allTests: () => FakeTest[]; suites?: { title: string; project: () => { name: string } }[] } = { allTests: () => tests };
  // A merged report has one project suite per project per shard report.
  if (projectSuites) suite.suites = projectSuites.map((name) => ({ title: name, project: () => ({ name }) }));
  // The fakes carry only what the reporter reads, not whole Playwright objects.
  reporter.onBegin({ rootDir: ROOT, shard } as never, suite as never);
  return reporter.onEnd({
    status: status || (tests.some((t) => t.outcome() === 'unexpected') ? 'failed' : 'passed'),
    duration,
    startTime: startTime || new Date(),
  } as never);
}

// The smallest valid PNG: a 1x1 transparent pixel.
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

