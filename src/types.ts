/** A transition id ('31' or 31) or a transition or status name ('Ready for Release'). */
export type Transition = string | number;

export type Verdict = 'PASS' | 'FAIL';

export interface Counts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  notRun: number;
  flaky: number;
}

export interface Options {
  /** Jira site URL, such as https://example.atlassian.net. Falls back to JIRA_BASE_URL. Must not contain credentials. */
  baseUrl?: string;
  /** What an issue key looks like. Default /[A-Z][A-Z0-9_]+-\d+/. */
  keyPattern?: RegExp | string;
  /** Allow-list of project keys, such as ['PROJ']. Keys of other projects are ignored. */
  projects?: string[];
  /** The annotation type that carries issue keys. Default 'jira'. */
  annotationType?: string;
  /** A skipped test makes its issue FAIL. Default true. */
  partialIsFail?: boolean;
  /** Transition to run after commenting, by verdict. */
  transitions?: { pass?: Transition; fail?: Transition };
  /** Reassign a failing issue: { accountId } on Cloud, { name } on Server/Data Center. */
  assignOnFail?: { accountId: string } | { name: string };
  /** Which image attachments to upload. Default 'all'. */
  screenshots?: 'all' | 'failed' | 'none';
  /**
   * 'append' (default) keeps every earlier screenshot on the issue. 'replace'
   * first deletes the screenshots this reporter uploaded before for the same tests.
   */
  attachments?: 'append' | 'replace';
  /** Embed images at this width instead of as thumbnails. */
  imageWidth?: number;
  /** Longest error message shown before it is cut. Default 3000. */
  maxErrorLength?: number;
  /** Wiki markup above the summary line. Default 'h3. Playwright results'. */
  commentHeader?: string | ((info: { key: string; verdict: Verdict; counts: Counts }) => string);
  /**
   * In the merge-reports step: how many shard reports should be merged. When the
   * count differs, issues are not transitioned or reassigned. Falls back to JIRA_EXPECTED_SHARDS.
   */
  expectedShards?: number;
  /**
   * Post comments when running inside one shard (--shard=1/3). Set false when the reporter
   * also runs in the merge-reports step, so each issue gets one comment. Default true.
   */
  commentInShards?: boolean;
  /** Link to the CI run. Detected on GitHub Actions. */
  runUrl?: string;
  /** Write comments to disk and call nothing. Falls back to JIRA_DRY_RUN. */
  dryRun?: boolean;
  /** Where a dry run writes. Default 'jira-dry-run'. */
  outputDir?: string;
  /** Do nothing unless CI is set to a true value. Default false. */
  onlyOnCI?: boolean;
  /** Mark the Playwright run failed if anything sent to Jira fails. Default false. */
  failOnJiraError?: boolean;
  /** Milliseconds per Jira request. Default 30000. */
  requestTimeout?: number;
  /** Milliseconds for all Jira calls of the run together. Default 120000. */
  totalTimeout?: number;
  /** Tries per Jira call on a 429 or 5xx answer, the first included. 1 turns retries off. Default 3. */
  maxAttempts?: number;
  /** Milliseconds one call may spend waiting between retries, in total. Default 30000. */
  maxRetryWait?: number;
  /** Milliseconds before the first retry when there is no Retry-After; doubled for each retry. Default 1000. */
  retryBaseDelay?: number;
}

/** Options after resolveConfig: defaults filled in and checked. */
export interface Config extends Options {
  keyPattern: RegExp | string;
  annotationType: string;
  partialIsFail: boolean;
  screenshots: 'all' | 'failed' | 'none';
  attachments: 'append' | 'replace';
  maxErrorLength: number;
  dryRun: boolean;
  outputDir: string;
  onlyOnCI: boolean;
  failOnJiraError: boolean;
  requestTimeout: number;
  totalTimeout: number;
  maxAttempts: number;
  maxRetryWait: number;
  retryBaseDelay: number;
  commentInShards: boolean;
}

export type Env = Record<string, string | undefined>;
