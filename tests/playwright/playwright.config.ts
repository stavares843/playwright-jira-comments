// Used only by tests/playwright.test.ts. The reporter reads JIRA_BASE_URL and
// the credentials from the environment that test sets, pointing at a local mock.
import * as path from 'node:path';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: __dirname,
  testMatch: '*.pw.ts',
  outputDir: process.env.PW_OUTPUT_DIR,
  workers: 1,
  retries: 0,
  reporter: [[path.join(__dirname, '..', '..', 'dist', 'index.js'), { transitions: { pass: 'Passed QA', fail: 'Back to dev' } }]],
  use: { screenshot: 'only-on-failure' },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
