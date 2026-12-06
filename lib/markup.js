'use strict';

// Characters with meaning in Jira wiki markup. A backslash before any of them
// renders the character itself.
const SPECIAL_OR_BACKSLASH = /[|{}[\]*_+^~?!#\-\\]/g;

// Jira's emoticon shortcuts: (y) (n) (i) (/) (x) (!) (+) (-) (?) (on) (off)
// (*) (*r) (*g) (*b) (*y) (flag) (flagoff) and :) :( :P :D ;). In a title they
// would render as icons. The opening "(" or the ":" / ";" is written as an
// HTML entity, which Jira renders as the plain character.
const ICON_OR_SPECIAL = new RegExp(
  '(\\((?:y|n|i|/|x|!|\\+|-|\\?|on|off|flag|flagoff|\\*[rgby]?)\\))'
  + '|(:[()PpDd]|;\\))'
  + `|${SPECIAL_OR_BACKSLASH.source}`,
  'gi',
);

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

function stripAnsi(text) {
  return String(text).replace(ANSI, '');
}

/**
 * Escape plain text for use inline in Jira wiki markup (paragraphs and table
 * cells). Newlines are folded into spaces, because a newline ends a table row.
 * A backslash becomes the HTML entity &#92;, because "\\" is a forced line
 * break in wiki markup.
 */
function escapeText(text) {
  const plain = stripAnsi(text).replace(/\r?\n|\r/g, ' ');
  // A URL is left as it is, so Jira still turns it into a link: a backslash
  // in it (\_ in a path, say) would become part of the address.
  let out = '';
  let last = 0;
  for (const m of plain.matchAll(URL_TOKEN)) {
    const url = trimUrl(m[0]);
    out += escapePlain(plain.slice(last, m.index)) + url;
    last = m.index + url.length;
  }
  return out + escapePlain(plain.slice(last));
}

function escapePlain(text) {
  return text.replace(ICON_OR_SPECIAL, (m, iconParen, iconPunct) => {
    if (iconParen) return `&#40;${iconParen.slice(1).replace(SPECIAL_OR_BACKSLASH, (ch) => `\\${ch}`)}`;
    if (iconPunct) return `${iconPunct[0] === ':' ? '&#58;' : '&#59;'}${iconPunct.slice(1)}`;
    return m === '\\' ? '&#92;' : `\\${m}`;
  });
}

// An http(s) URL ends at whitespace or at a character that would end a table
// cell, a link or a macro, or would not be read as part of a link.
const URL_TOKEN = /\bhttps?:\/\/[^\s|\\[\]{}<>"']+/gi;

/** Leave sentence punctuation after a URL out of it, and a ")" it did not open. */
function trimUrl(url) {
  let u = url.replace(/[.,;:!?*_~^+]+$/, '');
  while (u.endsWith(')') && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) {
    u = u.slice(0, -1).replace(/[.,;:!?*_~^+]+$/, '');
  }
  return u;
}

/**
 * Prepare text for a {code} block. Wiki markup is not interpreted inside the
 * block, so nothing is escaped, except a literal "{code" which would close it
 * early. A zero-width space breaks that token without changing how it reads.
 */
function codeBlockText(text, maxLength) {
  let out = stripAnsi(text).replace(/\{(code|noformat)/gi, '{​$1');
  if (maxLength && out.length > maxLength) {
    out = `${out.slice(0, maxLength)}\n... (truncated, ${out.length - maxLength} more characters)`;
  }
  return out;
}

function formatDuration(ms) {
  const n = Math.max(0, Math.round(ms || 0));
  if (n < 1000) return `${n}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const minutes = Math.floor(n / 60_000);
  const seconds = Math.round((n % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

const ICONS = {
  passed: '(/)',
  failed: '(x)',
  skipped: '(!)',
  notRun: '(?)',
  flaky: '(!)',
};

/**
 * Turn the verdict and counts for one issue into a single line.
 */
function summaryLine(verdict, counts) {
  const icon = verdict === 'PASS' ? '(/)' : '(x)';
  const color = verdict === 'PASS' ? '#00875a' : '#de350b';
  const parts = [`${counts.failed} failed`, `${counts.skipped} skipped`];
  if (counts.notRun) parts.push(`${counts.notRun} did not run`);
  if (counts.flaky) parts.push(`${counts.flaky} flaky`);
  const noun = counts.total === 1 ? 'test' : 'tests';
  return `${icon} {color:${color}}*${verdict}*{color}: ${counts.passed} of ${counts.total} ${noun} passed, ${parts.join(', ')}.`;
}

// Jira rejects a comment over 32,767 characters, and the whole comment is
// lost. Aim below that, leaving room for the notes that replace images whose
// upload failed.
const COMMENT_BUDGET = 30_000;
const MAX_TITLE = 300;
const ERROR_LENGTHS = [2000, 1000, 500, 200];
// After the error blocks are as short as they go, a test's error list is cut
// to this many before any row is dropped.
const ERROR_COUNTS = [5, 1];
// The most of the comment commentHeader may take.
const MAX_HEADER = 2000;

// Why a screenshot is missing from the comment, shown after "could not be
// uploaded". A failure Jira explained (a 4xx) is in the warning, not here.
const SHOT_REASONS = {
  unreachable: 'Jira did not answer',
  timeLimit: 'time limit',
};
const LONGEST_REASON = Object.values(SHOT_REASONS).reduce((a, b) => (b.length > a.length ? b : a));

function screenshotNote(name, reason) {
  const shown = escapeText(shortTitle(String(name)).slice(0, 60));
  return `_Screenshot "${shown}" could not be uploaded${reason ? ` (${reason})` : ''}._`;
}

function shortTitle(title) {
  const t = String(title);
  return t.length > MAX_TITLE ? `${t.slice(0, MAX_TITLE)}...` : t;
}

function imageMacro(filename, imageWidth) {
  const option = imageWidth ? `width=${Number(imageWidth)}` : 'thumbnail';
  return `!${filename}|${option}!`;
}

function statusCell(t) {
  if (t.flaky) return `${ICONS.flaky} passed (flaky, ${t.retries} ${t.retries === 1 ? 'retry' : 'retries'})`;
  const label = t.status === 'timedOut' ? 'timed out' : t.status;
  const notes = [];
  if (t.expectedFailure) notes.push('expected');
  if (t.category === 'failed' && t.retries > 0) notes.push(`all ${t.retries + 1} attempts`);
  if (t.interrupted && t.category !== 'notRun') notes.push('last attempt interrupted');
  return `${ICONS[t.category] || '(?)'} ${label}${notes.length ? ` (${notes.join(', ')})` : ''}`;
}

/**
 * Build the comment for one issue.
 *
 * @param {object} report
 * @param {string} report.verdict 'PASS' or 'FAIL'
 * @param {object} report.counts { total, passed, failed, skipped, flaky }
 * @param {Array} report.tests each { title, status, category, duration, errors, screenshots, flaky, retries, expectedFailure }
 *   where screenshots is [{ filename }] for uploaded images, or [{ failed: true, name }]
 * @param {object} [report.run] { startTime: Date, duration: number, url: string }
 * @param {object} [options] { header, imageWidth, maxErrorLength }
 */
function buildComment(report, options = {}) {
  const lines = [];
  const header = options.header === undefined ? 'h3. Playwright results' : capHeader(options.header);
  if (header) lines.push(header);

  lines.push(summaryLine(report.verdict, report.counts));

  const run = report.run || {};
  const runParts = [];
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
    const embedded = shots.filter((s) => s.filename).map((s) => imageMacro(s.filename, options.imageWidth));
    if (embedded.length) lines.push(embedded.join(' '));
    for (const s of shots.filter((x) => !x.filename)) {
      lines.push(screenshotNote(s.name, s.reason));
    }
  }

  return lines.join('\n');
}

/**
 * commentHeader, cut to MAX_HEADER characters at a line break, with any
 * {code}, {noformat} or {panel} block it leaves open closed again.
 */
function capHeader(header, max = MAX_HEADER) {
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

/**
 * The room to keep free for the notes that replace screenshots whose upload
 * fails, beyond what their image macros already take, so that a second render
 * after the uploads fits without dropping a row.
 */
function noteReserve(tests, imageWidth) {
  let reserve = 0;
  for (const t of tests) {
    const shots = t.screenshots || [];
    if (!shots.length) continue;
    const macros = shots.filter((x) => x.filename).map((x) => imageMacro(x.filename, imageWidth)).join(' ');
    const notes = shots.map((x) => screenshotNote(x.name, LONGEST_REASON)).join('\n');
    reserve += Math.max(0, notes.length - macros.length);
  }
  return reserve;
}

/**
 * Render the comment within budget characters. First the error blocks are
 * cut shorter, then each test's error list is cut to its first few, then
 * rows are dropped (passing and skipped ones first, from the end) and
 * replaced by one line saying how many are not shown.
 *
 * options.reserveForNotes keeps room for the notes that replace screenshots
 * whose upload fails (use it before the uploads). options.keepRows never
 * drops a row (use it after the uploads, when the rows' screenshots are
 * already in Jira): what still does not fit is cut at the end.
 *
 * Returns { text, tests, omitted, maxErrorLength, maxErrors }: the tests that
 * are in the comment, and { count, failed } for the ones that are not
 * (including any the report already left out).
 */
function fitComment(report, options = {}, budget = COMMENT_BUDGET) {
  const prior = report.omitted || { count: 0, failed: 0 };
  const { reserveForNotes, keepRows, ...buildOptions } = options;
  const render = (tests, maxErrorLength, omitted, maxErrors) => buildComment(
    { ...report, tests, omitted },
    { ...buildOptions, maxErrorLength, maxErrors },
  );
  const limit = (tests) => (reserveForNotes ? budget - noteReserve(tests, options.imageWidth) : budget);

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
  const attempt = (k) => {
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

/**
 * The closing tags for the {code}, {noformat} and {panel} blocks still open at
 * the end of text, innermost first. Inside {code} and {noformat} nothing is
 * markup, so only the matching tag closes them.
 */
function openBlockClosers(text) {
  const stack = [];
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

/**
 * Cut wiki markup to at most budget characters, ending with a note. The cut is
 * made at a line break where there is one, so no macro or table row is split,
 * and every {code}, {noformat} or {panel} block left open is closed before the
 * note, so the note and anything after it are not swallowed by the block.
 */
function cutMarkup(text, budget) {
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

module.exports = {
  COMMENT_BUDGET,
  MAX_HEADER,
  capHeader,
  fitComment,
  cutMarkup,
  buildComment,
  escapeText,
  codeBlockText,
  formatDuration,
  stripAnsi,
  summaryLine,
  imageMacro,
  screenshotNote,
  SHOT_REASONS,
};
