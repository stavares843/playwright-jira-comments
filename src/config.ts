import { DEFAULT_KEY_PATTERN, compileKeyMatchers } from './keys';
import type { Config, Env, Options } from './types';

export const DEFAULTS: Record<string, unknown> = {
  baseUrl: undefined,
  keyPattern: DEFAULT_KEY_PATTERN,
  projects: undefined,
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
  totalTimeout: 120_000,
  maxAttempts: 3,
  maxRetryWait: 30_000,
  retryBaseDelay: 1000,
  attachments: 'append',
  runUrl: undefined,
  expectedShards: undefined,
  commentInShards: true,
};

// Playwright copies reporter options into the JSON and blob reports that CI uploads,
// so credentials are read from the environment only.
export const SECRET_OPTIONS = ['email', 'apiToken', 'personalAccessToken'];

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

export const NO_CREDENTIALS = 'no Jira credentials: set JIRA_EMAIL and JIRA_API_TOKEN (Cloud) or JIRA_PAT (Server/Data Center)';

export type Credentials = { type: 'basic'; email: string; apiToken: string } | { type: 'bearer'; token: string };

/** JIRA_EMAIL with JIRA_API_TOKEN wins over JIRA_PAT; notes are worth printing. */
export function resolveCredentials(env: Env): { credentials?: Credentials; notes: string[]; error?: string } {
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

/** Throw on the first option with a value of the wrong kind. Undefined values are skipped. */
function checkValues(options: object): void {
  const o = options as Record<string, any>;
  if (o.screenshots !== undefined && !['all', 'failed', 'none'].includes(o.screenshots)) {
    throw new Error(`screenshots must be 'all', 'failed' or 'none', got ${JSON.stringify(o.screenshots)}`);
  }
  if (o.attachments !== undefined && !['append', 'replace'].includes(o.attachments)) {
    throw new Error(`attachments must be 'append' or 'replace', got ${JSON.stringify(o.attachments)}`);
  }
  for (const k of ['requestTimeout', 'totalTimeout']) {
    if (o[k] !== undefined && !(typeof o[k] === 'number' && o[k] > 0)) {
      throw new Error(`${k} must be a positive number of milliseconds, got ${JSON.stringify(o[k])}`);
    }
  }
  if (o.commentInShards !== undefined && typeof o.commentInShards !== 'boolean') {
    throw new Error(`commentInShards must be true or false, got ${JSON.stringify(o.commentInShards)}`);
  }
  if (o.expectedShards !== undefined && !(Number.isInteger(o.expectedShards) && o.expectedShards >= 1)) {
    throw new Error(`expectedShards must be a whole number of 1 or more, got ${JSON.stringify(o.expectedShards)}`);
  }
  if (o.maxAttempts !== undefined && !(Number.isInteger(o.maxAttempts) && o.maxAttempts >= 1)) {
    throw new Error(`maxAttempts must be a whole number of 1 or more, got ${JSON.stringify(o.maxAttempts)}`);
  }
  for (const k of ['maxRetryWait', 'retryBaseDelay']) {
    if (o[k] !== undefined && !(typeof o[k] === 'number' && o[k] >= 0)) {
      throw new Error(`${k} must be a number of milliseconds, 0 or more, got ${JSON.stringify(o[k])}`);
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
  const fromEnv: Record<string, unknown> = {
    baseUrl: env.JIRA_BASE_URL,
    dryRun: envFlag(env.JIRA_DRY_RUN),
    runUrl: githubRunUrl(env),
    expectedShards: env.JIRA_EXPECTED_SHARDS === undefined || env.JIRA_EXPECTED_SHARDS === ''
      ? undefined
      : Number(env.JIRA_EXPECTED_SHARDS),
  };

  const config: Record<string, any> = { ...DEFAULTS };
  for (const source of [fromEnv, options as Record<string, unknown>]) {
    for (const [k, v] of Object.entries(source)) {
      if (v !== undefined && !SECRET_OPTIONS.includes(k)) config[k] = v;
    }
  }

  if (config.baseUrl !== undefined) config.baseUrl = checkBaseUrl(config.baseUrl);

  for (const k of ['requestTimeout', 'totalTimeout', 'screenshots', 'attachments', 'maxAttempts', 'maxRetryWait', 'retryBaseDelay']) {
    if (config[k] === undefined) throw new Error(`${k} must be set, got undefined`);
  }
  checkValues(config);
  return config as Config;
}
