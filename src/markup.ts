import type { Counts, Verdict } from './types';

/** notRun and flaky are only shown when present. */
export type SummaryCounts = Pick<Counts, 'total' | 'passed' | 'failed' | 'skipped'> & Partial<Pick<Counts, 'notRun' | 'flaky'>>;

// Characters with meaning in Jira wiki markup. A backslash before any of them
// renders the character itself.
const SPECIAL_OR_BACKSLASH = /[|{}[\]*_+^~?!#\-\\]/g;

// Jira's emoticon shortcuts, such as (y), (flag) and :), would render titles as icons;
// their "(" or ":" / ";" is written as an HTML entity instead.
const ICON_OR_SPECIAL = new RegExp(
  '(\\((?:y|n|i|/|x|!|\\+|-|\\?|on|off|flag|flagoff|\\*[rgby]?)\\))'
  + '|(:[()PpDd]|;\\))'
  + `|${SPECIAL_OR_BACKSLASH.source}`,
  'gi',
);

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text: unknown): string {
  return String(text).replace(ANSI, '');
}

/** Escape text for inline wiki markup: newlines end a table row, and "\\" is a forced line break. */
export function escapeText(text: unknown): string {
  const plain = stripAnsi(text).replace(/\r?\n|\r/g, ' ');
  // URLs stay as they are: a backslash in one would become part of the address.
  let out = '';
  let last = 0;
  for (const m of plain.matchAll(URL_TOKEN)) {
    const url = trimUrl(m[0]);
    out += escapePlain(plain.slice(last, m.index)) + url;
    last = (m.index as number) + url.length;
  }
  return out + escapePlain(plain.slice(last));
}

function escapePlain(text: string): string {
  return text.replace(ICON_OR_SPECIAL, (m: string, iconParen?: string, iconPunct?: string) => {
    if (iconParen) return `&#40;${iconParen.slice(1).replace(SPECIAL_OR_BACKSLASH, (ch) => `\\${ch}`)}`;
    if (iconPunct) return `${iconPunct[0] === ':' ? '&#58;' : '&#59;'}${iconPunct.slice(1)}`;
    return m === '\\' ? '&#92;' : `\\${m}`;
  });
}

// An http(s) URL ends at whitespace or at a character that would end a table
// cell, a link or a macro, or would not be read as part of a link.
const URL_TOKEN = /\bhttps?:\/\/[^\s|\\[\]{}<>"']+/gi;

/** Leave sentence punctuation after a URL out of it, and a ")" it did not open. */
function trimUrl(url: string): string {
  let u = url.replace(/[.,;:!?*_~^+]+$/, '');
  while (u.endsWith(')') && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) {
    u = u.slice(0, -1).replace(/[.,;:!?*_~^+]+$/, '');
  }
  return u;
}

/** Text for a {code} block: only a literal "{code" needs breaking, with a zero-width space. */
export function codeBlockText(text: unknown, maxLength?: number): string {
  let out = stripAnsi(text).replace(/\{(code|noformat)/gi, '{​$1');
  if (maxLength && out.length > maxLength) {
    out = `${out.slice(0, maxLength)}\n... (truncated, ${out.length - maxLength} more characters)`;
  }
  return out;
}

export function formatDuration(ms: number | undefined): string {
  const n = Math.max(0, Math.round(ms || 0));
  if (n < 1000) return `${n}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const minutes = Math.floor(n / 60_000);
  const seconds = Math.round((n % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

const ICONS: Record<string, string> = {
  passed: '(/)',
  failed: '(x)',
  skipped: '(!)',
  notRun: '(?)',
  flaky: '(!)',
};

/** The verdict and counts for one issue, in one line. */
export function summaryLine(verdict: Verdict, counts: SummaryCounts): string {
  const icon = verdict === 'PASS' ? '(/)' : '(x)';
  const color = verdict === 'PASS' ? '#00875a' : '#de350b';
  const parts = [`${counts.failed} failed`, `${counts.skipped} skipped`];
  if (counts.notRun) parts.push(`${counts.notRun} did not run`);
  if (counts.flaky) parts.push(`${counts.flaky} flaky`);
  const noun = counts.total === 1 ? 'test' : 'tests';
  return `${icon} {color:${color}}*${verdict}*{color}: ${counts.passed} of ${counts.total} ${noun} passed, ${parts.join(', ')}.`;
}

// Jira rejects a whole comment over 32,767 characters; leave room for upload-failure notes.
export const COMMENT_BUDGET = 30_000;
const MAX_TITLE = 300;
const ERROR_LENGTHS = [2000, 1000, 500, 200];
// Errors kept per test, once error blocks are as short as they go, before rows are dropped.
const ERROR_COUNTS = [5, 1];
// The most of the comment commentHeader may take.
export const MAX_HEADER = 2000;

// Why a screenshot is missing; a failure Jira explained (a 4xx) is in the warning instead.
export const SHOT_REASONS = {
  unreachable: 'Jira did not answer',
  timeLimit: 'time limit',
};
const LONGEST_REASON = Object.values(SHOT_REASONS).reduce((a, b) => (b.length > a.length ? b : a));

export function screenshotNote(name: unknown, reason?: string): string {
  const shown = escapeText(shortTitle(String(name)).slice(0, 60));
  return `_Screenshot "${shown}" could not be uploaded${reason ? ` (${reason})` : ''}._`;
}

function shortTitle(title: unknown): string {
  const t = String(title);
  return t.length > MAX_TITLE ? `${t.slice(0, MAX_TITLE)}...` : t;
}

export function imageMacro(filename: string, imageWidth?: number): string {
  const option = imageWidth ? `width=${Number(imageWidth)}` : 'thumbnail';
  return `!${filename}|${option}!`;
}

function statusCell(t: CommentTest): string {
  if (t.flaky) return `${ICONS.flaky} passed (flaky, ${t.retries} ${t.retries === 1 ? 'retry' : 'retries'})`;
  const label = t.status === 'timedOut' ? 'timed out' : t.status;
  const notes: string[] = [];
  if (t.expectedFailure) notes.push('expected');
  if (t.category === 'failed' && (t.retries as number) > 0) notes.push(`all ${(t.retries as number) + 1} attempts`);
  if (t.interrupted && t.category !== 'notRun') notes.push('last attempt interrupted');
  return `${ICONS[t.category] || '(?)'} ${label}${notes.length ? ` (${notes.join(', ')})` : ''}`;
}

export interface Screenshot {
  name?: string;
  filename?: string;
  reason?: string;
  contentType?: string;
  path?: string;
  body?: Uint8Array;
}

export interface CommentTest {
  title: string;
  status: string;
  category: string;
  duration?: number;
  errors?: string[];
  screenshots?: Screenshot[];
  flaky?: boolean;
  retries?: number;
  interrupted?: boolean;
  expectedFailure?: boolean;
  location?: string;
}

export interface Omitted {
  count: number;
  failed: number;
}

export interface CommentReport {
  verdict: Verdict;
  counts: SummaryCounts;
  tests: CommentTest[];
  run?: { startTime?: Date | string | number; duration?: number; url?: string };
  notes?: string[];
  omitted?: Omitted;
}

export interface CommentOptions {
  header?: string;
  imageWidth?: number;
  maxErrorLength?: number;
  maxErrors?: number;
}

/** The wiki markup comment for one issue. */
export function buildComment(report: CommentReport, options: CommentOptions = {}): string {
  const lines: string[] = [];
  const header = options.header === undefined ? 'h3. Playwright results' : capHeader(options.header);
  if (header) lines.push(header);

  lines.push(summaryLine(report.verdict, report.counts));

  const run = report.run || {};
  const runParts: string[] = [];
  if (run.startTime) runParts.push(new Date(run.startTime).toISOString().replace(/\.\d+Z$/, 'Z'));
  if (run.duration !== undefined) runParts.push(`took ${formatDuration(run.duration)}`);
  if (run.url) runParts.push(`[CI run|${run.url}]`);
  if (runParts.length) lines.push(`Run: ${runParts.join(', ')}`);
  for (const note of report.notes || []) lines.push(`_${escapeText(note)}_`);

  lines.push('');
  lines.push('||Test||Status||Duration||');
  for (const t of report.tests) {
    lines.push(`|${escapeText(shortTitle(t.title))}|${statusCell(t)}|${formatDuration(t.duration)}|`);
  }
  const omitted = report.omitted;
  if (omitted && omitted.count) {
    const what = `${omitted.count} more ${omitted.count === 1 ? 'test' : 'tests'} not shown (${omitted.failed} failed)`;
    lines.push(`_${what} to keep this comment under Jira's size limit, see ${run.url ? `[the CI run|${run.url}]` : 'the CI run'}._`);
  }

  for (const t of report.tests) {
    const errors = t.errors || [];
    const shots = t.screenshots || [];
    if (!errors.length && !shots.length) continue;
    lines.push('');
    lines.push(`h4. ${ICONS[t.category] || '(?)'} ${escapeText(shortTitle(t.title))}`);
    if (t.location) lines.push(`{{${escapeText(t.location)}}}`);
    const maxErrors = options.maxErrors || errors.length;
    for (const message of errors.slice(0, maxErrors)) {
      lines.push('{code}');
      lines.push(codeBlockText(message, options.maxErrorLength));
      lines.push('{code}');
    }
    if (errors.length > maxErrors) {
      const more = errors.length - maxErrors;
      lines.push(`_${more} more ${more === 1 ? 'error' : 'errors'} not shown._`);
    }
    const embedded = shots.filter((s) => s.filename).map((s) => imageMacro(s.filename as string, options.imageWidth));
    if (embedded.length) lines.push(embedded.join(' '));
    for (const s of shots.filter((x) => !x.filename)) {
      lines.push(screenshotNote(s.name, s.reason));
    }
  }

  return lines.join('\n');
}

/** commentHeader cut at a line break to max, closing any block the cut leaves open. */
export function capHeader(header: unknown, max: number = MAX_HEADER): string {
  const text = String(header);
  if (text.length <= max) return text;
  let limit = max;
  for (;;) {
    let kept = text.slice(0, Math.max(0, limit));
    const nl = kept.lastIndexOf('\n');
    if (nl > 0) kept = kept.slice(0, nl);
    else kept = kept.replace(/\{[^}\n]*$/, '');
    const out = [kept, ...openBlockClosers(kept)].join('\n');
    if (out.length <= max || limit <= 0) return out.slice(0, max);
    limit -= out.length - max;
  }
}

/** Room for upload-failure notes beyond their macros, so the render after uploads still fits. */
function noteReserve(tests: CommentTest[], imageWidth?: number): number {
  let reserve = 0;
  for (const t of tests) {
    const shots = t.screenshots || [];
    if (!shots.length) continue;
    const macros = shots.filter((x) => x.filename).map((x) => imageMacro(x.filename as string, imageWidth)).join(' ');
    const notes = shots.map((x) => screenshotNote(x.name, LONGEST_REASON)).join('\n');
    reserve += Math.max(0, notes.length - macros.length);
  }
  return reserve;
}

export interface Fitted {
  text: string;
  tests: CommentTest[];
  omitted: Omitted;
  maxErrorLength: number;
  maxErrors?: number;
}

/**
 * Fit the comment in budget: shorter errors, fewer errors, then drop rows, non-failures first.
 * reserveForNotes is for before the uploads; keepRows for after, when the screenshots are in Jira.
 */
export function fitComment(
  report: CommentReport,
  options: CommentOptions & { reserveForNotes?: boolean; keepRows?: boolean } = {},
  budget: number = COMMENT_BUDGET,
): Fitted {
  const prior = report.omitted || { count: 0, failed: 0 };
  const { reserveForNotes, keepRows, ...buildOptions } = options;
  const render = (tests: CommentTest[], maxErrorLength: number, omitted: Omitted, maxErrors?: number): string => buildComment(
    { ...report, tests, omitted },
    { ...buildOptions, maxErrorLength, maxErrors },
  );
  const limit = (tests: CommentTest[]): number => (reserveForNotes ? budget - noteReserve(tests, options.imageWidth) : budget);

  const base = options.maxErrorLength || 3000;
  const lengths = [base, ...ERROR_LENGTHS.filter((l) => l < base)];
  for (const len of lengths) {
    const text = render(report.tests, len, prior);
    if (text.length <= limit(report.tests)) return { text, tests: report.tests, omitted: prior, maxErrorLength: len };
  }
  const len = lengths[lengths.length - 1];
  for (const maxErrors of ERROR_COUNTS) {
    const text = render(report.tests, len, prior, maxErrors);
    if (text.length <= limit(report.tests)) return { text, tests: report.tests, omitted: prior, maxErrorLength: len, maxErrors };
  }
  const maxErrors = ERROR_COUNTS[ERROR_COUNTS.length - 1];
  if (keepRows) {
    const text = cutMarkup(render(report.tests, len, prior, maxErrors), budget);
    return { text, tests: report.tests, omitted: prior, maxErrorLength: len, maxErrors };
  }

  // Order in which rows go: non-failures from the end, then failures from the end.
  const indexed = report.tests.map((t, i) => ({ t, i }));
  const dropOrder = [
    ...indexed.filter((x) => x.t.category !== 'failed').reverse(),
    ...indexed.filter((x) => x.t.category === 'failed').reverse(),
  ];
  const attempt = (k: number): Fitted => {
    const dropped = new Set(dropOrder.slice(0, k).map((x) => x.i));
    const tests = report.tests.filter((_, i) => !dropped.has(i));
    const failed = dropOrder.slice(0, k).filter((x) => x.t.category === 'failed').length;
    const omitted = { count: prior.count + k, failed: prior.failed + failed };
    return { text: render(tests, len, omitted, maxErrors), tests, omitted, maxErrorLength: len, maxErrors };
  };

  // Fewest rows to drop that fits: the length only shrinks as k grows.
  let lo = 1;
  let hi = dropOrder.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const a = attempt(mid);
    if (a.text.length <= limit(a.tests)) hi = mid;
    else lo = mid + 1;
  }
  const best = attempt(lo);
  const room = limit(best.tests);
  if (best.text.length > room) best.text = cutMarkup(best.text, room);
  return best;
}

const CUT_NOTE = "_(comment cut to fit Jira's size limit)_";
const BLOCK_TOKEN = /\{(code|noformat|panel)(:[^}\n]*)?\}/g;

/** Closers for blocks still open at the end, innermost first; inside {code} only {code} closes. */
function openBlockClosers(text: string): string[] {
  const stack: string[] = [];
  for (const m of text.matchAll(BLOCK_TOKEN)) {
    const name = m[1];
    const top = stack[stack.length - 1];
    if (top === 'code' || top === 'noformat') {
      if (name === top && !m[2]) stack.pop();
    } else if (name === top && !m[2]) {
      stack.pop();
    } else {
      stack.push(name);
    }
  }
  return stack.reverse().map((name) => `{${name}}`);
}

/** Cut at a line break to budget, ending with a note, and close open blocks so the note is not inside one. */
export function cutMarkup(text: string, budget: number): string {
  if (text.length <= budget) return text;
  let limit = budget - CUT_NOTE.length - 1;
  for (;;) {
    let kept = text.slice(0, Math.max(0, limit));
    const nl = kept.lastIndexOf('\n');
    if (nl > 0) kept = kept.slice(0, nl);
    else kept = kept.replace(/\{[^}\n]*$/, ''); // no line break: do not leave half a macro
    const closers = openBlockClosers(kept);
    const out = [kept, ...closers, CUT_NOTE].join('\n');
    if (out.length <= budget) return out;
    // Nothing of the text fits next to the note: the note alone, or nothing.
    if (limit <= 0) return CUT_NOTE.length <= budget ? CUT_NOTE : '';
    limit -= out.length - budget;
  }
}
