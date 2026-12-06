// Used only by tests/playwright.test.js. The reporter reads JIRA_BASE_URL and
// the credentials from the environment that test sets, pointing at a local mock.
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: '*.pw.js',
  outputDir: process.env.PW_OUTPUT_DIR,
  workers: 1,
  retries: 0,
  reporter: [[path.join(__dirname, '..', '..', 'lib', 'index.js'), { transitions: { pass: 'Passed QA', fail: 'Back to dev' } }]],
  use: { screenshot: 'only-on-failure' },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
