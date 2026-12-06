import fs = require('node:fs');
import path = require('node:path');
import crypto = require('node:crypto');
import type { FullConfig, FullResult, Reporter, Suite } from '@playwright/test/reporter';

import { envFlag, validateOptions, resolveConfig, resolveCredentials, secretOptionsPassed, isInsecureBaseUrl } from './config';
import { mask } from './mask';
import { compileKeyMatchers, issueKeysForTest, authoredTitles } from './keys';
import type { KeyedTest } from './keys';
import { fitComment, stripAnsi, SHOT_REASONS } from './markup';
import type { CommentOptions, CommentTest, Omitted, Screenshot } from './markup';
import { JiraClient, JiraError, findTransition, isTransitionId, sameName } from './jira-client';
import { messageOf } from './errors';
import type * as T from './types';

interface PwAttachment {
  name: string;
  contentType: string;
  path?: string;
  body?: Uint8Array;
}

interface PwResult {
  status: string;
  duration: number;
  annotations?: { type: string; description?: string }[];
  attachments?: PwAttachment[];
  errors?: PwError[];
  error?: PwError;
}

interface PwError {
  message?: string;
  stack?: string;
  value?: string;
}

/** The parts of a Playwright TestCase this reporter reads. */
interface PwTest extends KeyedTest {
  id?: string;
  results?: PwResult[];
  outcome?: () => string;
  expectedStatus?: string;
  location?: { file: string; line: number; column: number };
}

interface PwSuite {
  allTests(): PwTest[];
  suites?: { title: string; project?: () => { name: string } | undefined }[];
}

type Category = 'passed' | 'failed' | 'skipped' | 'notRun';

interface Classified {
  category: Category;
  status: string;
  retries: number;
  flaky: boolean;
  interrupted: boolean;
  expectedFailure?: boolean;
  result: PwResult | undefined;
}

type Entry = Classified & { test: PwTest };

/** Where a screenshot's bytes are: in memory, or in a file. */
type ShotSource = { body: Uint8Array; path?: string } | { body?: undefined; path: string };

/** uploadAs is the planned filename; filename is cleared when the screenshot does not reach Jira. */
type Upload = Screenshot & ShotSource & { name: string; uploadAs: string };

interface Prepared {
  key: string;
  verdict: T.Verdict;
  counts: T.Counts;
  tests: CommentTest[];
  run: { startTime: Date | number | string; duration: number | undefined; url: string | undefined };
  uploads: Upload[];
  notes: string[];
  holdBack: string[];
  prefixes: string[];
  omitted?: Omitted;
}

const NAME = 'playwright-jira-comments';

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

function slugify(text: unknown): string {
  const slug = String(text)
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug || 'screenshot';
}

/** A filename prefix stable across runs, from the title path, so attachments: 'replace' can find old uploads. */
function attachmentPrefix(test: PwTest): string {
  const id = typeof test.titlePath === 'function' ? test.titlePath().join('\u001f') : String(test.id || test.title);
  return `pwjc-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 10)}-`;
}

function newRunId(): string {
  return `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

/**
 * Sort a test by Playwright's own outcome, so flaky and test.fail() count as Playwright counts them.
 * An interrupted attempt is no evidence, so a test with no other attempt is notRun.
 */
function classify(test: PwTest): Classified {
  const all = test.results || [];
  const completed = all.filter((r) => r.status !== 'interrupted');
  const interrupted = completed.length < all.length;
  const last = completed[completed.length - 1];
  if (!last) {
    return {
      category: 'notRun',
      status: all.length ? 'interrupted' : 'did not run',
      retries: 0,
      flaky: false,
      interrupted,
      result: undefined,
    };
  }

  const outcome = typeof test.outcome === 'function' ? test.outcome() : undefined;
  const status = last.status;
  const retries = completed.length - 1;
  let category: Category;
  if (outcome === 'skipped' || (!outcome && status === 'skipped')) category = 'skipped';
  else if (outcome === 'expected' || outcome === 'flaky' || (!outcome && status === 'passed')) category = 'passed';
  else category = 'failed';

  return {
    category,
    status,
    retries,
    flaky: outcome === 'flaky',
    interrupted,
    expectedFailure: category === 'passed' && test.expectedStatus === 'failed',
    result: last,
  };
}

const STOPPED_EARLY: Record<string, string> = {
  interrupted: 'the run was interrupted before it finished',
  timedout: 'the run hit its global timeout before it finished',
};

class JiraCommentsReporter implements Reporter {
  /** @internal */
  private declare options: T.Options;
  /** @internal */
  private declare rootSuite: PwSuite | undefined;
  /** @internal */
  private declare playwrightConfig: FullConfig | undefined;
  /** @internal */
  private declare startTime: Date;

  /** @internal */
  declare static default: typeof JiraCommentsReporter;
  /** @internal */
  declare static JiraCommentsReporter: typeof JiraCommentsReporter;

  constructor(options: T.Options = {}) {
    try {
      validateOptions(options);
    } catch (err: unknown) {
      throw new Error(`[${NAME}] invalid option: ${mask(messageOf(err))}`);
    }
    this.options = options;
    this.rootSuite = undefined;
    this.playwrightConfig = undefined;
    this.startTime = new Date();
    const secrets = secretOptionsPassed(options);
    if (secrets.length) {
      this.warn(`${secrets.join(', ')} ${secrets.length === 1 ? 'was' : 'were'} passed as reporter option${secrets.length === 1 ? '' : 's'} and ${secrets.length === 1 ? 'is' : 'are'} ignored. `
        + 'Playwright copies reporter options into other reporters\' output, such as the JSON and blob reports, so credentials are read only from '
        + 'JIRA_EMAIL, JIRA_API_TOKEN and JIRA_PAT. Remove the option from playwright.config and rotate the token if that output was shared.');
    }
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: FullConfig, suite: Suite): void {
    this.playwrightConfig = config;
    this.rootSuite = suite;
    this.startTime = new Date();
  }

  /** @internal */
  private log(message: string): void {
    console.log(`[${NAME}] ${mask(message)}`);
  }

  /** @internal */
  private warn(message: string): void {
    console.warn(`[${NAME}] WARNING: ${mask(message)}`);
  }

  async onEnd(fullResult: FullResult): Promise<{ status?: FullResult['status'] } | undefined> {
    let config: T.Config;
    try {
      config = resolveConfig(this.options);
    } catch (err: unknown) {
      this.warn(`invalid configuration: ${messageOf(err)}`);
      return this.options.failOnJiraError ? { status: 'failed' } : undefined;
    }

    if (config.onlyOnCI && !envFlag(process.env.CI)) {
      this.log('onlyOnCI is set and CI is not, so nothing is sent to Jira.');
      return undefined;
    }

    const problems: string[] = [];
    try {
      await this.report(config, fullResult, problems);
    } catch (err: unknown) {
      problems.push(messageOf(err));
      this.warn(`could not report to Jira: ${messageOf(err)}`);
    }

    if (problems.length && config.failOnJiraError) {
      this.warn(`failOnJiraError is set; marking the run as failed (${problems.length} Jira problem${problems.length === 1 ? '' : 's'}).`);
      return { status: 'failed' };
    }
    return undefined;
  }

  /** @internal One walk over the tests: whether any ran, finished tests by issue key, and ignored annotations. */
  private collect(config: T.Config): { ran: boolean; issues: Map<string, Entry[]>; ignored: Set<string> } {
    const matchers = compileKeyMatchers(config.keyPattern, { projects: config.projects });
    const issues = new Map<string, Entry[]>();
    const ignored = new Set<string>();
    const onIgnoredAnnotation = (description: string): unknown => ignored.add(String(description));
    let ran = false;
    for (const test of this.rootSuite ? this.rootSuite.allTests() : []) {
      if ((test.results || []).length) ran = true;
      const c = classify(test);
      const keys = issueKeysForTest(test, c.result, { matchers, annotationType: config.annotationType, onIgnoredAnnotation });
      for (const key of keys) {
        if (!issues.has(key)) issues.set(key, []);
        issues.get(key)!.push({ test, ...c });
      }
    }
    return { ran, issues, ignored };
  }

  /** @internal */
  private async report(config: T.Config, fullResult: FullResult, problems: string[]): Promise<void> {
    const { ran, issues, ignored } = this.collect(config);
    if (!ran) {
      this.log('no test ran (for example with --list, or a shard with no tests); nothing is sent to Jira.');
      return;
    }

    const missing = this.missingShards(config);
    if (missing && hasActions(config)) {
      this.warn(`${missing}: comments are posted, but issues are not transitioned or reassigned.`);
    }

    const shard = this.shard();
    if (shard && !config.commentInShards) {
      this.log(`running in shard ${shard.current} of ${shard.total} with commentInShards: false; nothing is sent. `
        + 'The merge-reports step reports the whole run.');
      return;
    }
    if (shard && hasActions(config)) {
      this.log(`running in shard ${shard.current} of ${shard.total}: comments are posted, but issues are not transitioned or reassigned. `
        + 'Run this reporter in the merge-reports step instead to judge each issue on the whole run.');
    }

    for (const description of ignored) {
      const shown = description.length > 80 ? `${description.slice(0, 80)}...` : description;
      this.warn(`a "${config.annotationType}" annotation is not a list of issue keys and was ignored: "${shown}"`);
    }
    if (!issues.size) {
      this.log('no tests are linked to a Jira issue; nothing to send.');
      return;
    }

    let client: JiraClient | undefined;
    if (!config.dryRun) {
      client = this.createClient(config, problems);
      if (!client) return;
    }

    const runId = newRunId();
    // Issues with at least one test that ran, in order; reached counts those already started.
    const reportable = [...issues].filter(([, es]) => es.some((e) => e.category !== 'notRun')).map(([k]) => k);
    let reached = 0;
    // The calls each issue makes after its uploads, to keep time for them.
    const perIssue = 1 + (config.transitions ? 3 : 0) + (config.assignOnFail ? 1 : 0);
    for (const [key, entries] of issues) {
      if (client && client.stopped) {
        const msg = `Jira calls stopped (${client.stopped}); not reported: ${reportable.slice(reached).join(', ')}`;
        problems.push(msg);
        this.warn(msg);
        break;
      }
      if (reportable[reached] !== key) {
        this.log(`${key}: none of its tests ran; nothing is sent for it.`);
        continue;
      }
      const callsLeft = (reportable.length - reached) * perIssue;
      reached++;
      try {
        if (config.dryRun) {
          await this.reportIssueDryRun(config, fullResult, key, entries, runId);
        } else {
          await this.reportIssue(client!, config, fullResult, key, entries, runId, problems, callsLeft);
        }
      } catch (err: unknown) {
        problems.push(`${key}: ${messageOf(err)}`);
        this.warn(`${key}: ${messageOf(err)}`);
      }
    }
  }

  /** @internal A client for config.baseUrl and the environment's credentials, or undefined after noting why not. */
  private createClient(config: T.Config, problems: string[]): JiraClient | undefined {
    if (!config.baseUrl) {
      const msg = 'no Jira baseUrl (set the baseUrl option or JIRA_BASE_URL); results were not sent.';
      problems.push(msg);
      this.warn(msg);
      return undefined;
    }
    if (isInsecureBaseUrl(config.baseUrl)) {
      this.warn('baseUrl uses http://, so the Jira credentials are sent unencrypted. Use https://.');
    }
    const resolved = resolveCredentials(process.env);
    for (const n of resolved.notes) this.log(n);
    if ('error' in resolved) {
      problems.push(resolved.error);
      this.warn(`${resolved.error}; results were not sent.`);
      return undefined;
    }
    return new JiraClient({ ...config, baseUrl: config.baseUrl, credentials: resolved.credentials, deadline: Date.now() + config.totalTimeout });
  }

  /** @internal Work out the verdict, the rows and the screenshots to upload for one issue. */
  private prepareIssue(config: T.Config, fullResult: FullResult | undefined, key: string, entries: Entry[], runId: string): Prepared {
    const counts: T.Counts = { total: entries.length, passed: 0, failed: 0, skipped: 0, notRun: 0, flaky: 0 };
    for (const e of entries) {
      counts[e.category]++;
      if (e.flaky) counts.flaky++;
    }
    const verdict = verdictFor(config, counts);
    const holdBack = this.holdBackReasons(config, fullResult, counts);

    const projects = new Set(entries.map((e) => projectName(e.test)));
    const rootDir = (this.playwrightConfig && this.playwrightConfig.rootDir) || process.cwd();

    const uploads: Upload[] = [];
    const tests = entries.map((e): CommentTest => {
      const titles = authoredTitles(e.test).join(' › ');
      const project = projectName(e.test);
      const title = projects.size > 1 && project ? `[${project}] ${titles}` : titles;
      const errors = e.category === 'failed' && e.result
        ? errorMessages(e.result)
        : [];
      const location = e.test.location
        ? `${path.relative(rootDir, e.test.location.file) || e.test.location.file}:${e.test.location.line}`
        : undefined;

      const screenshots = screenshotsFor(config, e, runId, uploads.length);
      uploads.push(...screenshots);

      return {
        title,
        status: e.status,
        category: e.category,
        duration: e.result ? e.result.duration : 0,
        retries: e.retries,
        interrupted: e.interrupted,
        flaky: e.flaky,
        expectedFailure: e.expectedFailure,
        errors,
        location: errors.length ? location : undefined,
        screenshots,
      };
    });

    const run = {
      startTime: (fullResult && fullResult.startTime) || this.startTime,
      duration: fullResult && fullResult.duration,
      url: config.runUrl || undefined,
    };
    const notes = holdBack.length
      ? [`Incomplete results: ${holdBack.join(', and ')}.${hasActions(config) ? ' The issue was not transitioned or reassigned.' : ''}`]
      : [];
    const prefixes = [...new Set(entries.map((e) => attachmentPrefix(e.test)))];
    return { key, verdict, counts, tests, run, uploads, notes, holdBack, prefixes };
  }

  /** @internal Reasons not to transition or reassign: the evidence is incomplete. */
  private holdBackReasons(config: T.Config, fullResult: FullResult | undefined, counts: T.Counts): string[] {
    const holdBack: string[] = [];
    const stopped = fullResult && STOPPED_EARLY[fullResult.status];
    if (stopped) holdBack.push(stopped);
    const shard = this.shard();
    if (shard) holdBack.push(`this is shard ${shard.current} of ${shard.total}, which saw only part of the run`);
    const missing = this.missingShards(config);
    if (missing) holdBack.push(missing);
    if (counts.notRun) holdBack.push(`${counts.notRun} linked ${counts.notRun === 1 ? 'test' : 'tests'} did not run`);
    return holdBack;
  }

  /** @internal Move the issue, unless a rerun finds it already where the transition leads. Returns what was done. */
  private async transition(client: JiraClient, key: string, wanted: T.Transition): Promise<string> {
    const want = String(wanted).trim();
    const isId = isTransitionId(want);
    const current = await client.getStatus(key);
    const already = `already in "${current}", no transition needed`;
    if (!isId && sameName(current, want)) return already;

    const available = await client.getTransitions(key);
    const t = findTransition(available, want);
    if (t && t.to && sameName(t.to.name, current)) return already;
    if (!t) {
      const names = available.map((x) => `"${String(x.name).trim()}" (${x.id})`).join(', ') || 'none';
      const what = isId ? `transition ${want} is not available` : `no transition named "${want}" is available`;
      const hint = isId ? '; if the issue is already where that transition leads, give the target status name instead of the id so reruns are a no-op' : '';
      throw new Error(`${what} from "${current}"; available: ${names}${hint}`);
    }
    await client.doTransition(key, t.id);
    return `transitioned via ${String(t.name).trim()} (${t.id})`;
  }

  /** @internal Shard reports merged: a merged report keeps one project object per shard per name. */
  private mergedReports(): number | undefined {
    const suites = this.rootSuite && this.rootSuite.suites;
    if (!Array.isArray(suites) || !suites.length) return undefined;
    const perName = new Map<string, number>();
    for (const s of suites) {
      const project = typeof s.project === 'function' ? s.project() : undefined;
      const name = project ? project.name : s.title;
      perName.set(name, (perName.get(name) || 0) + 1);
    }
    return Math.max(...perName.values());
  }

  /** @internal A reason to hold back transitions when the merge did not have exactly expectedShards reports. */
  private missingShards(config: T.Config): string | undefined {
    if (!config.expectedShards || this.shard()) return undefined;
    const merged = this.mergedReports();
    if (merged === undefined) return `expectedShards is ${config.expectedShards}, and how many shard reports were merged cannot be told`;
    if (merged !== config.expectedShards) return `${merged} of ${config.expectedShards} expected shard reports were merged`;
    return undefined;
  }

  /** @internal { current, total } when this process runs one shard of several. */
  private shard(): { current: number; total: number } | undefined {
    const shard = this.playwrightConfig && this.playwrightConfig.shard;
    return shard && shard.total > 1 ? shard : undefined;
  }

  /** @internal The transition to run for this issue, or undefined for none. */
  private wantedTransition(config: T.Config, prepared: Prepared): T.Transition | undefined {
    if (prepared.holdBack.length || !config.transitions) return undefined;
    const wanted = prepared.verdict === 'PASS' ? config.transitions.pass : config.transitions.fail;
    return wanted === undefined || wanted === null || wanted === '' ? undefined : wanted;
  }

  /** @internal The assignee to set for this issue, or undefined for none. */
  private wantedAssignee(config: T.Config, prepared: Prepared): T.Options['assignOnFail'] {
    if (prepared.holdBack.length || prepared.verdict !== 'FAIL' || !config.assignOnFail) return undefined;
    return config.assignOnFail;
  }

  /** @internal Drop the rows that do not fit Jira's size limit, and their uploads, before anything is uploaded. */
  private fitRows(config: T.Config, prepared: Prepared): void {
    const fitted = fitComment(prepared, { ...commentOptions(config, prepared), reserveForNotes: true });
    if (fitted.tests !== prepared.tests) {
      const kept = new Set(fitted.tests.flatMap((t) => t.screenshots || []));
      prepared.uploads = prepared.uploads.filter((u) => kept.has(u));
      prepared.tests = fitted.tests;
    }
    prepared.omitted = fitted.omitted;
  }

  /** @internal Fit before anything is uploaded, so screenshots of rows that do not fit never are. */
  private prepareAndFit(config: T.Config, fullResult: FullResult, key: string, entries: Entry[], runId: string): Prepared {
    const prepared = this.prepareIssue(config, fullResult, key, entries, runId);
    this.fitRows(config, prepared);
    return prepared;
  }

  /** @internal The comment after the uploads; it never drops a row, as its screenshots are in Jira by then. */
  private finalText(config: T.Config, prepared: Prepared): string {
    return fitComment(prepared, { ...commentOptions(config, prepared), keepRows: true }).text;
  }

  /** @internal callsLeft: calls still to make after the uploads; uploads stop when those would not fit before totalTimeout. */
  private async reportIssue(
    client: JiraClient, config: T.Config, fullResult: FullResult, key: string, entries: Entry[], runId: string, problems: string[], callsLeft = 1,
  ): Promise<void> {
    const prepared = this.prepareAndFit(config, fullResult, key, entries, runId);
    const note = (msg: string): void => {
      problems.push(`${key}: ${msg}`);
      this.warn(`${key}: ${msg}`);
    };

    let removed: number | undefined;
    if (config.attachments === 'replace') {
      removed = await this.removeOldAttachments(client, key, prepared.prefixes, note);
    }

    const { uploaded, skippedForTime } = await this.uploadScreenshots(client, key, prepared.uploads, callsLeft, note);
    if (skippedForTime) {
      this.warn(`${key}: ${skippedForTime} ${skippedForTime === 1 ? 'screenshot was' : 'screenshots were'} not uploaded, to leave time `
        + `before totalTimeout (${config.totalTimeout}ms) for the comments; raise totalTimeout to upload them.`);
    }

    // A test can print a token or a URL with a password: mask them before they reach Jira.
    await client.addComment(key, mask(this.finalText(config, prepared)));
    const done = [`${prepared.verdict}, comment posted`];
    if (prepared.omitted && prepared.omitted.count) done.push(`${prepared.omitted.count} rows left out to fit Jira's size limit`);
    if (prepared.uploads.length) done.push(`${uploaded}/${prepared.uploads.length} screenshots`);
    if (removed) done.push(`${removed} old ${removed === 1 ? 'screenshot' : 'screenshots'} removed`);
    done.push(...await this.applyActions(client, config, key, prepared, note));
    this.log(`${key}: ${done.join(', ')}.`);
  }

  /**
   * @internal Upload in order until one gets no answer, which skips the rest, or until the calls
   * still to make would not fit before totalTimeout. A screenshot that is not uploaded loses its filename.
   */
  private async uploadScreenshots(
    client: JiraClient, key: string, uploads: Upload[], callsLeft: number, note: (msg: string) => void,
  ): Promise<{ uploaded: number; skippedForTime: number }> {
    let uploaded = 0;
    for (const [i, shot] of uploads.entries()) {
      // Keep time for this upload and every call still to make, each at the slowest answer so far.
      if (client.slowest > 0 && client.timeLeft() < (callsLeft + 1) * client.slowest) {
        const rest = uploads.slice(i);
        skipShots(rest, SHOT_REASONS.timeLimit);
        return { uploaded, skippedForTime: rest.length };
      }
      try {
        const data = await readShot(shot);
        await client.addAttachment(key, { filename: shot.uploadAs, contentType: shot.contentType, data });
        uploaded++;
      } catch (err: unknown) {
        // Only the deadline stops calls after an upload, and then the comment cannot go either.
        if (client.stopped) throw err;
        // A note replaces the image; with no answer at all, the comment finds out whether Jira is down.
        note(`screenshot "${shot.name}" was not uploaded: ${messageOf(err)}`);
        shot.filename = undefined;
        if (err instanceof JiraError && err.noAnswer) {
          skipShots(uploads.slice(i), SHOT_REASONS.unreachable);
          break;
        }
      }
    }
    return { uploaded, skippedForTime: 0 };
  }

  /** @internal Transition and reassign as configured, after the comment. Returns what was done. */
  private async applyActions(client: JiraClient, config: T.Config, key: string, prepared: Prepared, note: (msg: string) => void): Promise<string[]> {
    const done: string[] = [];
    const wanted = this.wantedTransition(config, prepared);
    if (wanted !== undefined) {
      try {
        done.push(await this.transition(client, key, wanted));
      } catch (err: unknown) {
        if (client.stopped) throw err;
        note(`transition failed: ${messageOf(err)}`);
      }
    }

    if (prepared.holdBack.length && hasActions(config)) {
      done.push(`no transition or reassignment (${prepared.holdBack.join(', ')})`);
    }

    const assignee = this.wantedAssignee(config, prepared);
    if (assignee) {
      try {
        await client.assign(key, assignee);
        done.push('reassigned');
      } catch (err: unknown) {
        if (client.stopped) throw err;
        note(`reassign failed: ${messageOf(err)}`);
      }
    }
    return done;
  }

  /** @internal attachments: 'replace': delete this reporter's earlier uploads for these tests, by filename prefix only. */
  private async removeOldAttachments(client: JiraClient, key: string, prefixes: string[], note: (msg: string) => void): Promise<number> {
    let existing: { id: string | number; filename?: string }[];
    try {
      existing = await client.getAttachments(key);
    } catch (err: unknown) {
      if (client.stopped) throw err;
      note(`old screenshots were not removed: ${messageOf(err)}`);
      return 0;
    }
    let removed = 0;
    for (const a of existing) {
      const name = String(a.filename || '');
      if (!prefixes.some((p) => name.startsWith(p))) continue;
      try {
        await client.deleteAttachment(a.id);
        removed++;
      } catch (err: unknown) {
        if (client.stopped) throw err;
        note(`old screenshot "${name}" was not removed: ${messageOf(err)}`);
      }
    }
    return removed;
  }

  /** @internal */
  private async reportIssueDryRun(config: T.Config, fullResult: FullResult, key: string, entries: Entry[], runId: string): Promise<void> {
    const prepared = this.prepareAndFit(config, fullResult, key, entries, runId);
    const root = path.resolve(config.outputDir);
    const dir = path.resolve(root, key);
    const rel = path.relative(root, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new Error(`"${key}" cannot be used as a folder name under ${displayPath(root)}`);
    }
    // Start empty, so an earlier dry run's files are not mistaken for this run's.
    await fs.promises.rm(dir, { recursive: true, force: true });
    await fs.promises.mkdir(dir, { recursive: true });

    const attachments: object[] = [];
    for (const shot of prepared.uploads) {
      try {
        const data = await readShot(shot);
        await fs.promises.writeFile(path.join(dir, shot.uploadAs), data);
        attachments.push({ filename: shot.uploadAs, name: shot.name, contentType: shot.contentType, source: shot.path || null, size: data.length });
      } catch (err: unknown) {
        this.warn(`${key}: screenshot "${shot.name}" could not be read: ${messageOf(err)}`);
        shot.filename = undefined;
      }
    }

    const comment = mask(this.finalText(config, prepared));
    await fs.promises.writeFile(path.join(dir, 'comment.txt'), `${comment}\n`);
    const wanted = this.wantedTransition(config, prepared);
    await fs.promises.writeFile(
      path.join(dir, 'attachments.json'),
      `${JSON.stringify({
        key,
        verdict: prepared.verdict,
        counts: prepared.counts,
        attachments,
        transition: wanted === undefined ? null : wanted,
        assign: this.wantedAssignee(config, prepared) || null,
        replaceAttachmentsStartingWith: config.attachments === 'replace' ? prepared.prefixes : null,
        heldBack: prepared.holdBack.length ? prepared.holdBack : null,
      }, null, 2)}\n`,
    );
    this.log(`${key}: ${prepared.verdict} (dry run), written to ${displayPath(dir)}`);
  }
}

/** Whether issues may be transitioned or reassigned. */
function hasActions(config: T.Config): boolean {
  return Boolean(config.transitions || config.assignOnFail);
}

function commentOptions(config: T.Config, prepared: Prepared): CommentOptions {
  const header = typeof config.commentHeader === 'function'
    ? config.commentHeader({ key: prepared.key, verdict: prepared.verdict, counts: prepared.counts })
    : config.commentHeader;
  return { header, imageWidth: config.imageWidth, maxErrorLength: config.maxErrorLength };
}

/** Tests that did not run say nothing about the issue, though they do block a status change. */
function verdictFor(config: T.Config, counts: T.Counts): T.Verdict {
  if (counts.failed > 0 || counts.passed === 0) return 'FAIL';
  if (config.partialIsFail && counts.skipped > 0) return 'FAIL';
  return 'PASS';
}

/** The image attachments of one test to upload; seq is how many screenshots the issue already has. */
function screenshotsFor(config: T.Config, e: Entry, runId: string, seq: number): Upload[] {
  const wanted = config.screenshots === 'all' || (config.screenshots === 'failed' && e.category === 'failed');
  if (!wanted || !e.result) return [];
  const shots: Upload[] = [];
  for (const a of e.result.attachments || []) {
    if (!a.contentType || !a.contentType.startsWith('image/')) continue;
    const source: ShotSource | undefined = a.body ? { body: a.body, path: a.path } : a.path ? { path: a.path } : undefined;
    if (!source) continue;
    const ext = EXTENSIONS[a.contentType] || (a.path && path.extname(a.path).slice(1)) || 'png';
    const filename = `${attachmentPrefix(e.test)}${slugify(e.test.title)}-${runId}-${seq + shots.length + 1}.${ext}`;
    shots.push({ ...source, name: a.name, filename, uploadAs: filename, contentType: a.contentType });
  }
  return shots;
}

function skipShots(shots: Upload[], reason: string): void {
  for (const shot of shots) {
    shot.filename = undefined;
    shot.reason = reason;
  }
}

function readShot(shot: ShotSource): Uint8Array | Promise<Uint8Array> {
  return shot.body !== undefined ? shot.body : fs.promises.readFile(shot.path);
}

function displayPath(p: string): string {
  const rel = path.relative(process.cwd(), p);
  return rel && !rel.startsWith('..') ? rel : p;
}

function projectName(test: PwTest): string {
  if (typeof test.titlePath === 'function') return test.titlePath()[1] || '';
  return '';
}

function errorMessages(result: PwResult): string[] {
  const errors = result.errors && result.errors.length ? result.errors : result.error ? [result.error] : [];
  return errors
    .map((e) => stripAnsi(e.message || e.stack || e.value || '').trim())
    .filter(Boolean);
}

JiraCommentsReporter.default = JiraCommentsReporter;
JiraCommentsReporter.JiraCommentsReporter = JiraCommentsReporter;

declare namespace JiraCommentsReporter {
  export type Options = T.Options;
  export type Counts = T.Counts;
  export type Transition = T.Transition;
}

export = JiraCommentsReporter;
