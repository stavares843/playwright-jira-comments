'use strict';

const { DEFAULT_KEY_PATTERN } = require('./keys');

const DEFAULTS = {
  baseUrl: undefined,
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

// Playwright copies reporter options into other reporters' output (the JSON
// report and blob reports keep the whole config), so a secret passed as an
// option ends up in files that get uploaded as CI artifacts. Credentials are
// read from the environment only.
const SECRET_OPTIONS = ['email', 'apiToken', 'personalAccessToken'];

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

/** The secret options that were passed and will be ignored. */
function secretOptionsPassed(options = {}) {
  return SECRET_OPTIONS.filter((k) => options[k] !== undefined);
}

/**
 * Pick the credentials from the environment.
 *
 * JIRA_EMAIL plus JIRA_API_TOKEN (Basic auth) wins when both are set.
 * Otherwise JIRA_PAT (Bearer). Returns { credentials, notes } where notes are
 * messages worth printing, or { error } when nothing usable is set.
 */
function resolveCredentials(env) {
  const email = env.JIRA_EMAIL || undefined;
  const apiToken = env.JIRA_API_TOKEN || undefined;
  const pat = env.JIRA_PAT || undefined;
  const notes = [];
  if (email && apiToken) {
    if (pat) notes.push('JIRA_EMAIL and JIRA_API_TOKEN are set, so JIRA_PAT is not used.');
    return { credentials: { type: 'basic', email, apiToken }, notes };
  }
  if (pat) {
    if (email || apiToken) notes.push(`${email ? 'JIRA_EMAIL' : 'JIRA_API_TOKEN'} is set without ${email ? 'JIRA_API_TOKEN' : 'JIRA_EMAIL'}, so JIRA_PAT is used.`);
    return { credentials: { type: 'bearer', token: pat }, notes };
  }
  if (email || apiToken) {
    return { error: `no Jira credentials: ${email ? 'JIRA_EMAIL' : 'JIRA_API_TOKEN'} is set but ${email ? 'JIRA_API_TOKEN' : 'JIRA_EMAIL'} is not`, notes };
  }
  return { error: 'no Jira credentials: set JIRA_EMAIL and JIRA_API_TOKEN (Cloud) or JIRA_PAT (Server/Data Center)', notes };
}

/**
 * Merge reporter options over environment variables over defaults. Options
 * passed in playwright.config win, except credentials, which come only from
 * the environment.
 */
function resolveConfig(options = {}, env = process.env) {
  const fromEnv = {
    baseUrl: env.JIRA_BASE_URL,
    dryRun: envFlag(env.JIRA_DRY_RUN),
    runUrl: githubRunUrl(env),
  };

  const config = { ...DEFAULTS };
  for (const source of [fromEnv, options]) {
    for (const [k, v] of Object.entries(source)) {
      if (v !== undefined && !SECRET_OPTIONS.includes(k)) config[k] = v;
    }
  }

  if (!['all', 'failed', 'none'].includes(config.screenshots)) {
    throw new Error(`screenshots must be 'all', 'failed' or 'none', got ${JSON.stringify(config.screenshots)}`);
  }
  return config;
}

module.exports = { resolveConfig, resolveCredentials, secretOptionsPassed, DEFAULTS, SECRET_OPTIONS, envFlag };
