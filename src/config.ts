import { DEFAULT_KEY_PATTERN, compileKeyMatchers } from './keys';
import type { Config, Env, Options } from './types';

const DEFAULTS = {
  keyPattern: DEFAULT_KEY_PATTERN,
  annotationType: 'jira',
  partialIsFail: true,
  screenshots: 'all',
  maxErrorLength: 3000,
  dryRun: false,
  outputDir: 'jira-dry-run',
  onlyOnCI: false,
  failOnJiraError: false,
  requestTimeout: 30_000,
  totalTimeout: 120_000,
  maxAttempts: 3,
  maxRetryWait: 30_000,
  retryBaseDelay: 1000,
  attachments: 'append',
  commentInShards: true,
} satisfies Config;

// Playwright copies reporter options into the JSON and blob reports that CI uploads,
// so credentials are read from the environment only.
const SECRET_OPTIONS = ['email', 'apiToken', 'personalAccessToken'];

export function envFlag(value: string | undefined): boolean | undefined {
  if (value === undefined || value === '') return undefined;
  return !/^(0|false|no|off)$/i.test(value);
}

function githubRunUrl(env: Env): string | undefined {
  if (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID) {
    return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  }
  return undefined;
}

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** baseUrl without a trailing slash. Messages never repeat the value: it may hold a secret. */
export function checkBaseUrl(value: unknown): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error('baseUrl is not a valid URL');
  }
  if (url.username || url.password) {
    throw new Error('baseUrl must not contain a user name or password; put credentials in JIRA_EMAIL and JIRA_API_TOKEN, or JIRA_PAT');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`baseUrl must start with https:// (got ${url.protocol}//)`);
  }
  if (url.search || url.hash) {
    throw new Error('baseUrl must not have a query string or a fragment');
  }
  return String(value).trim().replace(/\/+$/, '');
}

/** True when baseUrl sends credentials in clear text to a host other than this machine. */
export function isInsecureBaseUrl(baseUrl: string): boolean {
  const url = new URL(baseUrl);
  return url.protocol === 'http:' && !LOOPBACK.test(url.hostname);
}

/** Mask user info in URLs and the credential variables' values before a message is printed. */
export function redact(message: unknown, env: Env = process.env): string {
  let out = String(message).replace(/(\/\/)[^/\s@]+@/g, '$1***@');
  for (const name of ['JIRA_API_TOKEN', 'JIRA_PAT']) {
    const secret = env[name];
    if (secret && secret.length >= 4) out = out.split(secret).join('***');
  }
  return out;
}

/** The secret options that were passed and will be ignored. */
export function secretOptionsPassed(options: object = {}): string[] {
  return SECRET_OPTIONS.filter((k) => (options as Record<string, unknown>)[k] !== undefined);
}

const NO_CREDENTIALS = 'no Jira credentials: set JIRA_EMAIL and JIRA_API_TOKEN (Cloud) or JIRA_PAT (Server/Data Center)';

export type Credentials = { type: 'basic'; email: string; apiToken: string } | { type: 'bearer'; token: string };

/** JIRA_EMAIL with JIRA_API_TOKEN wins over JIRA_PAT; notes are worth printing. */
export function resolveCredentials(env: Env): ({ credentials: Credentials } | { error: string }) & { notes: string[] } {
  const email = env.JIRA_EMAIL || undefined;
  const apiToken = env.JIRA_API_TOKEN || undefined;
  const pat = env.JIRA_PAT || undefined;
  const notes: string[] = [];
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
  return { error: NO_CREDENTIALS, notes };
}

const SCREENSHOTS: readonly unknown[] = ['all', 'failed', 'none'];
const ATTACHMENTS: readonly unknown[] = ['append', 'replace'];

function isWholeAtLeastOne(v: unknown): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

/** Throw on the first option with a value of the wrong kind. Undefined values are skipped. */
function checkValues(options: object): void {
  const o = options as Record<string, unknown>;
  if (o.screenshots !== undefined && !SCREENSHOTS.includes(o.screenshots)) {
    throw new Error(`screenshots must be 'all', 'failed' or 'none', got ${JSON.stringify(o.screenshots)}`);
  }
  if (o.attachments !== undefined && !ATTACHMENTS.includes(o.attachments)) {
    throw new Error(`attachments must be 'append' or 'replace', got ${JSON.stringify(o.attachments)}`);
  }
  for (const k of ['requestTimeout', 'totalTimeout']) {
    const v = o[k];
    if (v !== undefined && !(typeof v === 'number' && v > 0)) {
      throw new Error(`${k} must be a positive number of milliseconds, got ${JSON.stringify(v)}`);
    }
  }
  if (o.commentInShards !== undefined && typeof o.commentInShards !== 'boolean') {
    throw new Error(`commentInShards must be true or false, got ${JSON.stringify(o.commentInShards)}`);
  }
  if (o.expectedShards !== undefined && !isWholeAtLeastOne(o.expectedShards)) {
    throw new Error(`expectedShards must be a whole number of 1 or more, got ${JSON.stringify(o.expectedShards)}`);
  }
  if (o.maxAttempts !== undefined && !isWholeAtLeastOne(o.maxAttempts)) {
    throw new Error(`maxAttempts must be a whole number of 1 or more, got ${JSON.stringify(o.maxAttempts)}`);
  }
  for (const k of ['maxRetryWait', 'retryBaseDelay']) {
    const v = o[k];
    if (v !== undefined && !(typeof v === 'number' && v >= 0)) {
      throw new Error(`${k} must be a number of milliseconds, 0 or more, got ${JSON.stringify(v)}`);
    }
  }
}

/** Check what does not depend on the environment, so a config typo stops the run at startup. */
export function validateOptions(options: Options = {}): void {
  checkValues(options);
  compileKeyMatchers(options.keyPattern, { projects: options.projects });
  if (options.baseUrl !== undefined) checkBaseUrl(options.baseUrl);
}

/** Options over environment over defaults; credentials come only from the environment. */
export function resolveConfig(options: Options = {}, env: Env = process.env): Config {
  const fromEnv: Options = {
    baseUrl: env.JIRA_BASE_URL,
    dryRun: envFlag(env.JIRA_DRY_RUN),
    runUrl: githubRunUrl(env),
    expectedShards: env.JIRA_EXPECTED_SHARDS === undefined || env.JIRA_EXPECTED_SHARDS === ''
      ? undefined
      : Number(env.JIRA_EXPECTED_SHARDS),
  };

  const config: Config = { ...DEFAULTS, ...setOptions(fromEnv), ...setOptions(options) };

  if (config.baseUrl !== undefined) config.baseUrl = checkBaseUrl(config.baseUrl);

  checkValues(config);
  return config;
}

/** The options that have a value, leaving out the secret ones. */
function setOptions(source: Options): Options {
  return Object.fromEntries(Object.entries(source).filter(([k, v]) => v !== undefined && !SECRET_OPTIONS.includes(k)));
}
