'use strict';

const { DEFAULT_KEY_PATTERN } = require('./keys');

const DEFAULTS = {
  baseUrl: undefined,
  email: undefined,
  apiToken: undefined,
  personalAccessToken: undefined,
  keyPattern: DEFAULT_KEY_PATTERN,
  annotationType: 'jira',
  partialIsFail: true,
  transitions: undefined,
  assignOnFail: undefined,
  screenshots: 'all',
  imageWidth: undefined,
  maxErrorLength: 3000,
  commentHeader: undefined,
  dryRun: false,
  outputDir: 'jira-dry-run',
  onlyOnCI: false,
  failOnJiraError: false,
  requestTimeout: 30_000,
  runUrl: undefined,
};

function envFlag(value) {
  if (value === undefined || value === '') return undefined;
  return !/^(0|false|no|off)$/i.test(value);
}

function githubRunUrl(env) {
  if (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID) {
    return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  }
  return undefined;
}

/**
 * Merge reporter options over environment variables over defaults.
 * Options passed in playwright.config win.
 */
function resolveConfig(options = {}, env = process.env) {
  const fromEnv = {
    baseUrl: env.JIRA_BASE_URL,
    email: env.JIRA_EMAIL,
    apiToken: env.JIRA_API_TOKEN,
    personalAccessToken: env.JIRA_PAT,
    dryRun: envFlag(env.JIRA_DRY_RUN),
    runUrl: githubRunUrl(env),
  };

  const config = { ...DEFAULTS };
  for (const source of [fromEnv, options]) {
    for (const [k, v] of Object.entries(source)) {
      if (v !== undefined) config[k] = v;
    }
  }

  if (!['all', 'failed', 'none'].includes(config.screenshots)) {
    throw new Error(`screenshots must be 'all', 'failed' or 'none', got ${JSON.stringify(config.screenshots)}`);
  }
  return config;
}

module.exports = { resolveConfig, DEFAULTS };
