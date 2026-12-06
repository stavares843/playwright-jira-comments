'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { envFlag, validateOptions, resolveConfig, resolveCredentials, secretOptionsPassed, isInsecureBaseUrl, redact } = require('./config');
const { compileKeyMatchers, issueKeysForTest, authoredTitles } = require('./keys');
const { fitComment, stripAnsi, SHOT_REASONS } = require('./markup');
const { JiraClient, findTransition, sameName } = require('./jira-client');

const NAME = 'playwright-jira-comments';

const EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

function slugify(text, max = 40) {
  const slug = String(text)
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, max)
    .replace(/-+$/, '');
  return slug || 'screenshot';
}

/**
 * The start of the filename of every screenshot this reporter uploads for a
 * test: "pwjc-" and a hash of the project, file and titles, which stay the
 * same from run to run. attachments: 'replace' deletes the attachments that
 * start with it.
 */
function attachmentPrefix(test) {
  const id = typeof test.titlePath === 'function' ? test.titlePath().join('\u001f') : String(test.id || test.title);
  return `pwjc-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 10)}-`;
}

function newRunId() {
  return `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

/**
 * Sort a finished test into passed / failed / skipped / notRun, using
 * Playwright's own outcome so that retries (flaky) and test.fail() (expected
 * failure) count the way Playwright counts them.
 *
 * An interrupted attempt is not evidence of anything, so it is set aside: a
 * test whose only attempts were interrupted, or that has no attempts at all
 * (--list, --max-failures, a shard that did not get it), is "notRun". A test
 * that failed and was then interrupted on retry is judged on the failure.
 */
function classify(test) {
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
  let category;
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

const STOPPED_EARLY = {
  interrupted: 'the run was interrupted before it finished',
  timedout: 'the run hit its global timeout before it finished',
};

class JiraCommentsReporter {
  constructor(options = {}) {
    try {
      validateOptions(options);
    } catch (err) {
      throw new Error(`[${NAME}] invalid option: ${redact(err.message)}`);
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

  printsToStdio() {
    return false;
  }

  onBegin(config, suite) {
    this.playwrightConfig = config;
    this.rootSuite = suite;
    this.startTime = new Date();
  }

  log(message) {
    console.log(`[${NAME}] ${redact(message)}`);
  }

  warn(message) {
    console.warn(`[${NAME}] WARNING: ${redact(message)}`);
  }

  async onEnd(fullResult) {
    let config;
    try {
      config = resolveConfig(this.options);
    } catch (err) {
      this.warn(`invalid configuration: ${err.message}`);
      return this.options.failOnJiraError ? { status: 'failed' } : undefined;
    }

    if (config.onlyOnCI && !envFlag(process.env.CI)) {
      this.log('onlyOnCI is set and CI is not, so nothing is sent to Jira.');
      return undefined;
    }

    const problems = [];
    try {
      await this.report(config, fullResult, problems);
    } catch (err) {
      problems.push(err.message);
      this.warn(`could not report to Jira: ${err.message}`);
    }

    if (problems.length && config.failOnJiraError) {
      this.warn(`failOnJiraError is set; marking the run as failed (${problems.length} Jira problem${problems.length === 1 ? '' : 's'}).`);
      return { status: 'failed' };
    }
    return undefined;
  }

  /** Group finished tests by issue key. Exposed for tests. */
  collect(config) {
    const matchers = compileKeyMatchers(config.keyPattern, { projects: config.projects });
    const issues = new Map();
    const ignored = new Set();
    const onIgnoredAnnotation = (description) => ignored.add(String(description));
    const tests = this.rootSuite ? this.rootSuite.allTests() : [];
    for (const test of tests) {
      const c = classify(test);
      const keys = issueKeysForTest(test, c.result, { matchers, annotationType: config.annotationType, onIgnoredAnnotation });
      for (const key of keys) {
        if (!issues.has(key)) issues.set(key, []);
        issues.get(key).push({ test, ...c });
      }
    }
    for (const description of ignored) {
      const shown = description.length > 80 ? `${description.slice(0, 80)}...` : description;
      this.warn(`a "${config.annotationType}" annotation is not a list of issue keys and was ignored: "${shown}"`);
    }
    return issues;
  }

  async report(config, fullResult, problems) {
    const tests = this.rootSuite ? this.rootSuite.allTests() : [];
    if (!tests.some((t) => (t.results || []).length)) {
      this.log('no test ran (for example with --list, or a shard with no tests); nothing is sent to Jira.');
      return;
    }

    const missing = this.missingShards(config);
    if (missing && (config.transitions || config.assignOnFail)) {
      this.warn(`${missing}: comments are posted, but issues are not transitioned or reassigned.`);
    }

    const shard = this.shard();
    if (shard && !config.commentInShards) {
      this.log(`running in shard ${shard.current} of ${shard.total} with commentInShards: false; nothing is sent. `
        + 'The merge-reports step reports the whole run.');
      return;
    }
    if (shard && (config.transitions || config.assignOnFail)) {
      this.log(`running in shard ${shard.current} of ${shard.total}: comments are posted, but issues are not transitioned or reassigned. `
        + 'Run this reporter in the merge-reports step instead to judge each issue on the whole run.');
    }

    const issues = this.collect(config);
    if (!issues.size) {
      this.log('no tests are linked to a Jira issue; nothing to send.');
      return;
    }

    let client;
    if (!config.dryRun) {
      if (!config.baseUrl) {
        const msg = 'no Jira baseUrl (set the baseUrl option or JIRA_BASE_URL); results were not sent.';
        problems.push(msg);
        this.warn(msg);
        return;
      }
      if (isInsecureBaseUrl(config.baseUrl)) {
        this.warn('baseUrl uses http://, so the Jira credentials are sent unencrypted. Use https://.');
      }
      const { credentials, notes, error } = resolveCredentials(process.env);
      for (const n of notes) this.log(n);
      if (error) {
        problems.push(error);
        this.warn(`${error}; results were not sent.`);
        return;
      }
      try {
        client = new JiraClient({ ...config, credentials, deadline: Date.now() + config.totalTimeout });
      } catch (err) {
        problems.push(err.message);
        this.warn(`${err.message}; results were not sent.`);
        return;
      }
    }

    const runId = newRunId();
    const list = [...issues];
    // The calls each issue makes after its uploads, to keep time for them.
    const perIssue = 1 + (config.transitions ? 3 : 0) + (config.assignOnFail ? 1 : 0);
    const toReport = list.map(([, es]) => es.some((e) => e.category !== 'notRun'));
    for (const [index, [key, entries]] of list.entries()) {
      if (client && client.stopped) {
        const rest = list.slice(index)
          .filter(([, es]) => es.some((e) => e.category !== 'notRun'))
          .map(([k]) => k);
        const msg = `Jira calls stopped (${client.stopped}); not reported: ${rest.join(', ')}`;
        problems.push(msg);
        this.warn(msg);
        break;
      }
      if (entries.every((e) => e.category === 'notRun')) {
        this.log(`${key}: none of its tests ran; nothing is sent for it.`);
        continue;
      }
      try {
        if (config.dryRun) {
          await this.reportIssueDryRun(config, fullResult, key, entries, runId);
        } else {
          const callsLeft = toReport.slice(index).filter(Boolean).length * perIssue;
          await this.reportIssue(client, config, fullResult, key, entries, runId, problems, callsLeft);
        }
      } catch (err) {
        problems.push(`${key}: ${err.message}`);
        this.warn(`${key}: ${err.message}`);
      }
    }
  }

  /** Work out the verdict, the rows and the screenshots to upload for one issue. */
  prepareIssue(config, fullResult, key, entries, runId) {
    const counts = { total: entries.length, passed: 0, failed: 0, skipped: 0, notRun: 0, flaky: 0 };
    for (const e of entries) {
      counts[e.category]++;
      if (e.flaky) counts.flaky++;
    }
    // Tests that did not run say nothing about the issue, so the verdict is
    // made from the ones that did. They do block a status change (below).
    let verdict = 'PASS';
    if (counts.failed > 0 || counts.passed === 0) verdict = 'FAIL';
    if (config.partialIsFail && counts.skipped > 0) verdict = 'FAIL';

    // Reasons not to transition or reassign: the evidence is incomplete.
    const holdBack = [];
    const stopped = fullResult && STOPPED_EARLY[fullResult.status];
    if (stopped) holdBack.push(stopped);
    const shard = this.shard();
    if (shard) holdBack.push(`this is shard ${shard.current} of ${shard.total}, which saw only part of the run`);
    const missing = this.missingShards(config);
    if (missing) holdBack.push(missing);
    if (counts.notRun) holdBack.push(`${counts.notRun} linked ${counts.notRun === 1 ? 'test' : 'tests'} did not run`);

    const projects = new Set(entries.map((e) => projectName(e.test)));
    const rootDir = (this.playwrightConfig && this.playwrightConfig.rootDir) || process.cwd();

    const uploads = [];
    let seq = 0;
    const tests = entries.map((e) => {
      const titles = authoredTitles(e.test).join(' › ');
      const project = projectName(e.test);
      const title = projects.size > 1 && project ? `[${project}] ${titles}` : titles;
      const errors = e.category === 'failed' && e.result
        ? errorMessages(e.result)
        : [];
      const location = e.test.location
        ? `${path.relative(rootDir, e.test.location.file) || e.test.location.file}:${e.test.location.line}`
        : undefined;

      const screenshots = [];
      const wantShots = config.screenshots === 'all' || (config.screenshots === 'failed' && e.category === 'failed');
      if (wantShots && e.result) {
        for (const a of e.result.attachments || []) {
          if (!a.contentType || !a.contentType.startsWith('image/')) continue;
          if (!a.body && !a.path) continue;
          seq++;
          const ext = EXTENSIONS[a.contentType] || (a.path && path.extname(a.path).slice(1)) || 'png';
          const filename = `${attachmentPrefix(e.test)}${slugify(e.test.title)}-${runId}-${seq}.${ext}`;
          const shot = { name: a.name, filename, contentType: a.contentType, path: a.path, body: a.body };
          screenshots.push(shot);
          uploads.push(shot);
        }
      }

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
    const actions = Boolean(config.transitions || config.assignOnFail);
    const notes = holdBack.length
      ? [`Incomplete results: ${holdBack.join(', and ')}.${actions ? ' The issue was not transitioned or reassigned.' : ''}`]
      : [];
    const prefixes = [...new Set(entries.map((e) => attachmentPrefix(e.test)))];
    return { key, verdict, counts, tests, run, uploads, notes, holdBack, prefixes };
  }

  /**
   * Move the issue, unless it is already in the status the transition leads
   * to, which is what a rerun of the same tests finds. Returns what was done.
   */
  async transition(client, key, wanted) {
    const want = String(wanted).trim();
    const isId = /^\d+$/.test(want);
    const current = await client.getStatus(key);
    if (!isId && sameName(current, want)) return `already in "${current}", no transition needed`;

    const available = await client.getTransitions(key);
    const t = findTransition(available, want);
    if (t && t.to && sameName(t.to.name, current)) return `already in "${current}", no transition needed`;
    if (!t) {
      const names = available.map((x) => `"${String(x.name).trim()}" (${x.id})`).join(', ') || 'none';
      const what = isId ? `transition ${want} is not available` : `no transition named "${want}" is available`;
      const hint = isId ? '; if the issue is already where that transition leads, give the target status name instead of the id so reruns are a no-op' : '';
      throw new Error(`${what} from "${current}"; available: ${names}${hint}`);
    }
    await client.doTransition(key, t.id);
    return `transitioned via ${String(t.name).trim()} (${t.id})`;
  }

  /**
   * How many shard reports merge-reports merged, or undefined when that cannot
   * be told. Playwright keeps each shard's projects as separate project
   * objects in a merged report, so each project name appears once per merged
   * report.
   */
  mergedReports() {
    const suites = this.rootSuite && this.rootSuite.suites;
    if (!Array.isArray(suites) || !suites.length) return undefined;
    const perName = new Map();
    for (const s of suites) {
      const project = typeof s.project === 'function' ? s.project() : undefined;
      const name = project ? project.name : s.title;
      perName.set(name, (perName.get(name) || 0) + 1);
    }
    return Math.max(...perName.values());
  }

  /**
   * With expectedShards set, a reason to hold back transitions when the run
   * did not merge exactly that many shard reports, or undefined.
   */
  missingShards(config) {
    if (!config.expectedShards || this.shard()) return undefined;
    const merged = this.mergedReports();
    if (merged === undefined) return `expectedShards is ${config.expectedShards}, and how many shard reports were merged cannot be told`;
    if (merged !== config.expectedShards) return `${merged} of ${config.expectedShards} expected shard reports were merged`;
    return undefined;
  }

  /** { current, total } when this process runs one shard of several. */
  shard() {
    const shard = this.playwrightConfig && this.playwrightConfig.shard;
    return shard && shard.total > 1 ? shard : undefined;
  }

  /** The transition to run for this issue, or undefined for none. */
  wantedTransition(config, prepared) {
    if (prepared.holdBack.length || !config.transitions) return undefined;
    const wanted = prepared.verdict === 'PASS' ? config.transitions.pass : config.transitions.fail;
    return wanted === undefined || wanted === null || wanted === '' ? undefined : wanted;
  }

  /** The assignee to set for this issue, or undefined for none. */
  wantedAssignee(config, prepared) {
    if (prepared.holdBack.length || prepared.verdict !== 'FAIL' || !config.assignOnFail) return undefined;
    return config.assignOnFail;
  }

  /**
   * Render the comment within Jira's size limit. Rows that do not fit are
   * taken out of prepared.tests, and their screenshots out of
   * prepared.uploads, so nothing is uploaded for a row the comment leaves out.
   *
   * The first render, before the uploads, keeps room for the notes that
   * replace screenshots whose upload fails. The final render (final: true),
   * after the uploads, never drops a row: their screenshots are in Jira by
   * then.
   */
  renderComment(config, prepared, { final = false } = {}) {
    const header = typeof config.commentHeader === 'function'
      ? config.commentHeader({ key: prepared.key, verdict: prepared.verdict, counts: prepared.counts })
      : config.commentHeader;
    const fitted = fitComment(prepared, {
      header,
      imageWidth: config.imageWidth,
      maxErrorLength: config.maxErrorLength,
      reserveForNotes: !final,
      keepRows: final,
    });
    if (fitted.tests !== prepared.tests) {
      const kept = new Set(fitted.tests.flatMap((t) => t.screenshots || []));
      prepared.uploads = prepared.uploads.filter((u) => kept.has(u));
      prepared.tests = fitted.tests;
    }
    prepared.omitted = fitted.omitted;
    return fitted.text;
  }

  /**
   * callsLeft: how many calls this issue and the ones after it still make
   * after their uploads (comments, transitions, reassignments). Uploads stop
   * when they would leave less than that many of the slowest answer so far
   * before totalTimeout.
   */
  async reportIssue(client, config, fullResult, key, entries, runId, problems, callsLeft = 1) {
    const prepared = this.prepareIssue(config, fullResult, key, entries, runId);
    // Render first, so screenshots of rows that do not fit are never uploaded.
    this.renderComment(config, prepared);
    const note = (msg) => {
      problems.push(`${key}: ${msg}`);
      this.warn(`${key}: ${msg}`);
    };

    let removed;
    if (config.attachments === 'replace') {
      removed = await this.removeOldAttachments(client, key, prepared.prefixes, note);
    }

    let uploaded = 0;
    let skipRest;
    let skippedForTime = 0;
    for (const shot of prepared.uploads) {
      // Keep time for the comments: this upload and every call still to make,
      // each estimated at the slowest answer so far.
      if (!skipRest && client.slowest > 0 && client.timeLeft() < (callsLeft + 1) * client.slowest) {
        skipRest = SHOT_REASONS.timeLimit;
      }
      if (skipRest) {
        shot.filename = undefined;
        shot.reason = skipRest;
        if (skipRest === SHOT_REASONS.timeLimit) skippedForTime++;
        continue;
      }
      try {
        const data = shot.body || (await fs.promises.readFile(shot.path));
        await client.addAttachment(key, { filename: shot.filename, contentType: shot.contentType, data });
        uploaded++;
      } catch (err) {
        // Only the deadline stops calls after an upload; then the comment
        // cannot be sent either.
        if (client.stopped) throw err;
        // Otherwise the comment is still posted, with a note in place of the
        // image. If Jira did not answer at all, the rest of this issue's
        // screenshots are not tried; the comment finds out whether Jira is down.
        note(`screenshot "${shot.name}" was not uploaded: ${err.message}`);
        shot.filename = undefined;
        if (err.noAnswer) {
          shot.reason = SHOT_REASONS.unreachable;
          skipRest = SHOT_REASONS.unreachable;
        }
      }
    }
    if (skippedForTime) {
      this.warn(`${key}: ${skippedForTime} ${skippedForTime === 1 ? 'screenshot was' : 'screenshots were'} not uploaded, to leave time `
        + `before totalTimeout (${config.totalTimeout}ms) for the comments; raise totalTimeout to upload them.`);
    }

    // Error messages and titles come from the tests, and a test can print a
    // token or a URL with a password in it: mask those before they reach Jira.
    await client.addComment(key, redact(this.renderComment(config, prepared, { final: true })));
    const done = [`${prepared.verdict}, comment posted`];
    if (prepared.omitted && prepared.omitted.count) done.push(`${prepared.omitted.count} rows left out to fit Jira's size limit`);
    if (prepared.uploads.length) done.push(`${uploaded}/${prepared.uploads.length} screenshots`);
    if (removed) done.push(`${removed} old ${removed === 1 ? 'screenshot' : 'screenshots'} removed`);

    const wanted = this.wantedTransition(config, prepared);
    if (wanted !== undefined) {
      try {
        done.push(await this.transition(client, key, wanted));
      } catch (err) {
        if (client.stopped) throw err;
        note(`transition failed: ${err.message}`);
      }
    }

    if (prepared.holdBack.length && (config.transitions || config.assignOnFail)) {
      done.push(`no transition or reassignment (${prepared.holdBack.join(', ')})`);
    }

    if (this.wantedAssignee(config, prepared)) {
      try {
        await client.assign(key, config.assignOnFail);
        done.push('reassigned');
      } catch (err) {
        if (client.stopped) throw err;
        note(`reassign failed: ${err.message}`);
      }
    }

    this.log(`${key}: ${done.join(', ')}.`);
  }

  /**
   * attachments: 'replace': delete the attachments this reporter uploaded in
   * earlier runs for the issue's tests, found by their filename prefix.
   * Anything else on the issue is left alone. Returns how many were deleted.
   */
  async removeOldAttachments(client, key, prefixes, note) {
    let existing;
    try {
      existing = await client.getAttachments(key);
    } catch (err) {
      if (client.stopped) throw err;
      note(`old screenshots were not removed: ${err.message}`);
      return 0;
    }
    let removed = 0;
    for (const a of existing) {
      const name = String(a.filename || '');
      if (!prefixes.some((p) => name.startsWith(p))) continue;
      try {
        await client.deleteAttachment(a.id);
        removed++;
      } catch (err) {
        if (client.stopped) throw err;
        note(`old screenshot "${name}" was not removed: ${err.message}`);
      }
    }
    return removed;
  }

  async reportIssueDryRun(config, fullResult, key, entries, runId) {
    const prepared = this.prepareIssue(config, fullResult, key, entries, runId);
    this.renderComment(config, prepared);
    const root = path.resolve(config.outputDir);
    const dir = path.resolve(root, key);
    const rel = path.relative(root, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new Error(`"${key}" cannot be used as a folder name under ${displayPath(root)}`);
    }
    // Start from an empty folder, so files from an earlier dry run (a
    // screenshot that is no longer taken) are not mistaken for this run's.
    await fs.promises.rm(dir, { recursive: true, force: true });
    await fs.promises.mkdir(dir, { recursive: true });

    const attachments = [];
    for (const shot of prepared.uploads) {
      try {
        const data = shot.body || (await fs.promises.readFile(shot.path));
        await fs.promises.writeFile(path.join(dir, shot.filename), data);
        attachments.push({ filename: shot.filename, name: shot.name, contentType: shot.contentType, source: shot.path || null, size: data.length });
      } catch (err) {
        this.warn(`${key}: screenshot "${shot.name}" could not be read: ${err.message}`);
        shot.filename = undefined;
      }
    }

    const comment = redact(this.renderComment(config, prepared, { final: true }));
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

function displayPath(p) {
  const rel = path.relative(process.cwd(), p);
  return rel && !rel.startsWith('..') ? rel : p;
}

function projectName(test) {
  if (typeof test.titlePath === 'function') return test.titlePath()[1] || '';
  return '';
}

function errorMessages(result) {
  const errors = result.errors && result.errors.length ? result.errors : result.error ? [result.error] : [];
  return errors
    .map((e) => stripAnsi(e.message || e.stack || e.value || '').trim())
    .filter(Boolean);
}

module.exports = JiraCommentsReporter;
module.exports.default = JiraCommentsReporter;
module.exports.JiraCommentsReporter = JiraCommentsReporter;
