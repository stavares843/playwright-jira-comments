import test = require('node:test');
import assert = require('node:assert/strict');
import { buildComment, fitComment, cutToFit, COMMENT_BUDGET, escapeText, codeBlockText, formatDuration, summaryLine, imageMacro, MAX_HEADER, SHOT_REASONS } from '../dist/markup';
import type { CommentReport, CommentTest } from '../dist/markup';
import { isolateEnv } from './helpers/env';


isolateEnv();

test('escapeText escapes the characters that break tables, macros and links', () => {
  assert.equal(escapeText('a | b'), 'a \\| b');
  assert.equal(escapeText('{code}'), '\\{code\\}');
  assert.equal(escapeText('[PROJ-123] link'), '\\[PROJ\\-123\\] link');
  assert.equal(escapeText('*bold* _em_ +ins+ ^sup^ ~sub~'), '\\*bold\\* \\_em\\_ \\+ins\\+ \\^sup\\^ \\~sub\\~');
  assert.equal(escapeText('!image.png!'), '\\!image.png\\!');
  assert.equal(escapeText('?? #1'), '\\?\\? \\#1');
});

test('escapeText keeps emoticon shortcuts from rendering as icons', () => {
  assert.equal(escapeText('works (y) not (n) info (i)'), 'works &#40;y) not &#40;n) info &#40;i)');
  assert.equal(escapeText('(/) (x) (on) (off) (flag) (flagoff) (*g)'), '&#40;/) &#40;x) &#40;on) &#40;off) &#40;flag) &#40;flagoff) &#40;\\*g)');
  assert.equal(escapeText('(!) (+) (-) (?)'), '&#40;\\!) &#40;\\+) &#40;\\-) &#40;\\?)');
  assert.equal(escapeText('ok :) no :( :P :D ;)'), 'ok &#58;) no &#58;( &#58;P &#58;D &#59;)');
  assert.equal(escapeText('(yes) a:b c;d https://x.example'), '(yes) a:b c;d https://x.example', 'leaves look-alikes alone');
});

test('escapeText leaves http(s) URLs alone so Jira still links them', () => {
  assert.equal(
    escapeText('see https://ci.example.com/my_job/run-1?a=b#x_y for *details*'),
    'see https://ci.example.com/my_job/run-1?a=b#x_y for \\*details\\*',
  );
  assert.equal(escapeText('HTTP://Example.com/a_b'), 'HTTP://Example.com/a_b');
  assert.equal(escapeText('two http://a.example/x_1 and https://b.example/y_2'), 'two http://a.example/x_1 and https://b.example/y_2');
});

test('escapeText ends a URL at a cell or link boundary and before trailing punctuation', () => {
  assert.equal(escapeText('https://a.example/x_y|next_cell'), 'https://a.example/x_y\\|next\\_cell');
  assert.equal(escapeText('[https://a.example/x_y]'), '\\[https://a.example/x_y\\]');
  assert.equal(escapeText('go to https://a.example/x_y.'), 'go to https://a.example/x_y.');
  assert.equal(escapeText('done (https://a.example/x_y)!'), 'done (https://a.example/x_y)\\!');
  assert.equal(escapeText('wiki https://en.example/A_(b)'), 'wiki https://en.example/A_(b)');
  assert.equal(escapeText('not a url: ftp_x www.a_b.com'), 'not a url: ftp\\_x www.a\\_b.com');
});

test('escapeText turns a backslash into an entity, so it is not read as an escape or a line break', () => {
  assert.equal(escapeText('C:\\temp\\x'), 'C:&#92;temp&#92;x');
  assert.equal(escapeText('a\\\\b'), 'a&#92;&#92;b');
});

test('escapeText folds newlines into spaces and strips ANSI colour codes', () => {
  assert.equal(escapeText('line one\nline two\r\nthree'), 'line one line two three');
  assert.equal(escapeText('\u001b[31mred\u001b[39m'), 'red');
});

test('codeBlockText leaves markup alone but cannot be closed early', () => {
  const out = codeBlockText('expected "|a|" got {code} and {noformat} [x]');
  assert.ok(out.includes('|a|'));
  assert.ok(out.includes('[x]'));
  assert.ok(!out.includes('{code}'));
  assert.ok(!out.includes('{noformat}'));
  assert.ok(out.includes('{\u200bcode}'));
});

test('codeBlockText strips ANSI and truncates long errors', () => {
  const out = codeBlockText(`\u001b[2m${'x'.repeat(50)}\u001b[22m`, 20);
  assert.ok(out.startsWith('x'.repeat(20)));
  assert.match(out, /truncated, 30 more characters/);
});

test('formatDuration', () => {
  assert.equal(formatDuration(0), '0ms');
  assert.equal(formatDuration(850), '850ms');
  assert.equal(formatDuration(1234), '1.2s');
  assert.equal(formatDuration(65_000), '1m 05s');
});

test('summaryLine for PASS and FAIL', () => {
  assert.equal(
    summaryLine('PASS', { total: 2, passed: 2, failed: 0, skipped: 0, flaky: 0 }),
    '(/) {color:#00875a}*PASS*{color}: 2 of 2 tests passed, 0 failed, 0 skipped.',
  );
  assert.equal(
    summaryLine('FAIL', { total: 3, passed: 1, failed: 1, skipped: 1, flaky: 1 }),
    '(x) {color:#de350b}*FAIL*{color}: 1 of 3 tests passed, 1 failed, 1 skipped, 1 flaky.',
  );
  assert.match(summaryLine('PASS', { total: 1, passed: 1, failed: 0, skipped: 0 }), /1 of 1 test passed/);
});

test('imageMacro uses thumbnail by default and width when given', () => {
  assert.equal(imageMacro('a.png'), '!a.png|thumbnail!');
  assert.equal(imageMacro('a.png', 600), '!a.png|width=600!');
});

const report: CommentReport = {
  verdict: 'FAIL',
  counts: { total: 3, passed: 1, failed: 1, skipped: 1, flaky: 0 },
  run: { startTime: new Date('2026-01-15T10:00:00.123Z'), duration: 12_400, url: 'https://ci.example.com/runs/42' },
  tests: [
    { title: 'checkout › pays with card', status: 'passed', category: 'passed', duration: 1200, errors: [], screenshots: [{ filename: 'pays-with-card-r1-1.png' }] },
    {
      title: 'checkout › total is {price} | [tax]',
      status: 'failed',
      category: 'failed',
      duration: 3400,
      location: 'tests/checkout.spec.ts:20',
      errors: ['Error: expected "|1|" to be {code}'],
      screenshots: [{ filename: 'total-r1-2.png' }, { name: 'second' }],
    },
    { title: 'checkout › 3DS', status: 'skipped', category: 'skipped', duration: 0, errors: [], screenshots: [] },
  ],
};

test('buildComment renders header, summary, run line and the test table', () => {
  const out = buildComment(report);
  const lines = out.split('\n');
  assert.equal(lines[0], 'h3. Playwright results');
  assert.match(lines[1], /^\(x\) \{color:#de350b\}\*FAIL\*\{color\}: 1 of 3 tests passed, 1 failed, 1 skipped\.$/);
  assert.equal(lines[2], 'Run: 2026-01-15T10:00:00Z, took 12.4s, [CI run|https://ci.example.com/runs/42]');
  assert.ok(out.includes('||Test||Status||Duration||'));
  assert.ok(out.includes('|checkout › pays with card|(/) passed|1.2s|'));
  assert.ok(out.includes('|checkout › total is \\{price\\} \\| \\[tax\\]|(x) failed|3.4s|'));
  assert.ok(out.includes('|checkout › 3DS|(!) skipped|0ms|'));
});

test('buildComment puts each failure in a {code} block with its screenshots inline', () => {
  const out = buildComment(report);
  assert.ok(out.includes('h4. (x) checkout › total is \\{price\\} \\| \\[tax\\]'));
  assert.ok(out.includes('{{tests/checkout.spec.ts:20}}'));
  assert.ok(out.includes('{code}\nError: expected "|1|" to be {\u200bcode}\n{code}'));
  assert.ok(out.includes('!total-r1-2.png|thumbnail!'));
  assert.ok(out.includes('_Screenshot "second" could not be uploaded._'));
  // passing tests with screenshots get a section too
  assert.ok(out.includes('h4. (/) checkout › pays with card\n!pays-with-card-r1-1.png|thumbnail!'));
  // skipped test with nothing to show gets no section
  assert.ok(!out.includes('h4. (!) checkout › 3DS'));
});

test('buildComment honours a custom header, no header and image width', () => {
  assert.ok(buildComment(report, { header: 'h2. Nightly [~qa]' }).startsWith('h2. Nightly [~qa]\n'));
  assert.ok(buildComment(report, { header: '' }).startsWith('(x) '));
  assert.ok(buildComment(report, { imageWidth: 480 }).includes('!total-r1-2.png|width=480!'));
});

test('buildComment labels flaky, timed out and expected failures', () => {
  const out = buildComment({
    verdict: 'PASS',
    counts: { total: 3, passed: 2, failed: 1, skipped: 0, flaky: 1 },
    tests: [
      { title: 'a', status: 'passed', category: 'passed', flaky: true, retries: 1, duration: 10 },
      { title: 'b', status: 'failed', category: 'passed', expectedFailure: true, duration: 10 },
      { title: 'c', status: 'timedOut', category: 'failed', duration: 10 },
    ],
  });
  assert.ok(out.includes('|a|(!) passed (flaky, 1 retry)|10ms|'));
  assert.ok(out.includes('|b|(/) failed (expected)|10ms|'));
  assert.ok(out.includes('|c|(x) timed out|10ms|'));
});

function bigReport(n: number, { errorLength = 3000, passing = 0 } = {}): CommentReport & { tests: CommentTest[] } {
  const tests: CommentTest[] = [];
  for (let i = 0; i < passing; i++) {
    tests.push({ title: `passes ${i}`, status: 'passed', category: 'passed', duration: 5, errors: [], screenshots: [{ filename: `p-${i}.png` }] });
  }
  for (let i = 0; i < n; i++) {
    tests.push({ title: `fails ${i}`, status: 'failed', category: 'failed', duration: 5, errors: ['E'.repeat(errorLength)], screenshots: [{ filename: `f-${i}.png` }] });
  }
  return {
    verdict: 'FAIL',
    counts: { total: tests.length, passed: passing, failed: n, skipped: 0, flaky: 0 },
    run: { url: 'https://ci.example.com/runs/1' },
    tests,
  };
}

test('fitComment leaves a comment that fits alone', () => {
  const r = bigReport(2);
  const fitted = fitComment(r);
  assert.equal(fitted.text, buildComment(r));
  assert.equal(fitted.tests, r.tests);
  assert.equal(fitted.omitted.count, 0);
});

test('fitComment shrinks the error blocks before dropping any row', () => {
  const fitted = fitComment(bigReport(1, { errorLength: 100_000 }));
  assert.ok(fitted.text.length <= COMMENT_BUDGET);
  assert.equal(fitted.tests.length, 1);
  assert.match(fitted.text, /truncated, 97000 more characters/);

  const twelve = fitComment(bigReport(12));
  assert.equal(twelve.tests.length, 12, '12 errors of 3000 fit once cut to 2000');
  assert.ok(twelve.text.length <= COMMENT_BUDGET);
});

test('fitComment drops rows, passing ones first, and says how many', () => {
  const r = bigReport(400, { passing: 50 });
  const fitted = fitComment(r);
  assert.ok(fitted.text.length <= COMMENT_BUDGET, `${fitted.text.length} characters`);
  assert.ok(fitted.tests.length > 0 && fitted.tests.length < 450);
  assert.ok(fitted.tests.every((t) => t.category === 'failed'), 'passing rows go first');
  assert.equal(fitted.tests[0].title, 'fails 0', 'rows are dropped from the end');
  assert.equal(fitted.omitted.count, 450 - fitted.tests.length);
  assert.equal(fitted.omitted.failed, 400 - fitted.tests.length);
  assert.ok(fitted.text.includes(`_${fitted.omitted.count} more tests not shown (${fitted.omitted.failed} failed) to keep this comment under Jira's size limit, see [the CI run|https://ci.example.com/runs/1]._`));
  assert.ok(fitted.text.includes('50 of 450 tests passed, 400 failed'), 'the summary counts every test');
  assert.ok(!fitted.text.includes('p-0.png'));
});

test('long titles are cut in the table', () => {
  const out = buildComment({ verdict: 'PASS', counts: { total: 1, passed: 1, failed: 0, skipped: 0 }, tests: [{ title: 'x'.repeat(5000), status: 'passed', category: 'passed', duration: 1 }] });
  assert.ok(out.length < 1000);
  assert.ok(out.includes(`${'x'.repeat(300)}...|`));
});

const CUT = "_(comment cut to fit Jira's size limit)_";

test('the last-resort cut closes a {code} block it ends inside', () => {
  const lines = Array.from({ length: 200 }, (_, i) => `at frame ${i} (file.js:${i}:1)`);
  const header = `h3. Results\n{code:java}\n${lines.join('\n')}\n{code}`;
  const fitted = fitComment(bigReport(3), { header }, 1000);
  assert.ok(fitted.text.length <= 1000, `${fitted.text.length} characters`);
  assert.ok(fitted.text.endsWith(`\n{code}\n${CUT}`), fitted.text.slice(-120));
  assert.equal((fitted.text.match(/\{code(:[^}]*)?\}/g) || []).length, 2, 'one block, opened and closed');
});

test('cutToFit cuts at a line break and leaves text that fits alone', () => {
  assert.equal(cutToFit('short', 100, CUT), 'short');
  const text = `|row one|(/) passed|1s|\n|row two|(x) failed|2s|\n${'|row|x|1s|\n'.repeat(50)}`;
  const out = cutToFit(text, 120, CUT);
  assert.ok(out.length <= 120);
  const body = out.slice(0, out.length - CUT.length - 1);
  assert.ok(body.split('\n').every((l) => /^\|.*\|$/.test(l)), 'no table row is split');
});

test('cutToFit closes nested panel and code blocks, innermost first', () => {
  const text = `{panel:title=Run}\nintro\n{code}\n${'x\n'.repeat(500)}{code}\n{panel}`;
  const out = cutToFit(text, 300, CUT);
  assert.ok(out.length <= 300);
  assert.ok(out.endsWith(`\n{code}\n{panel}\n${CUT}`), out.slice(-80));
});

test('cutToFit closes {noformat}, and a {panel} inside {code} is just text', () => {
  const noformat = cutToFit(`{noformat}\n${'y\n'.repeat(500)}{noformat}`, 200, CUT);
  assert.ok(noformat.endsWith(`\n{noformat}\n${CUT}`));
  const code = cutToFit(`{code}\n{panel:title=x}\n${'z\n'.repeat(500)}{code}`, 200, CUT);
  assert.ok(code.endsWith(`\nz\n{code}\n${CUT}`), code.slice(-80));
});

test('cutToFit leaves no half macro when there is no line break to cut at', () => {
  const out = cutToFit(`${'a'.repeat(50)} {color:#de350b}${'w'.repeat(400)}`, 100, CUT);
  assert.ok(out.length <= 100);
  assert.equal(out, `${'a'.repeat(50)} \n${CUT}`);
});

test('cutToFit stays within a budget too small for its own note', () => {
  assert.equal(cutToFit('x'.repeat(100), CUT.length, CUT), CUT);
  assert.equal(cutToFit('x'.repeat(100), 10, CUT), '');
});

test('a long commentHeader is cut at a line break, with its blocks closed', () => {
  const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`);
  const header = `h3. Results\n{panel}\n${lines.join('\n')}\n{panel}`;
  const capped = cutToFit(header, MAX_HEADER);
  assert.ok(capped.length <= MAX_HEADER, `${capped.length} characters`);
  assert.ok(capped.endsWith('\n{panel}'), capped.slice(-40));
  const lastLine = capped.split('\n').slice(-2)[0];
  assert.match(lastLine, /^line \d+$/, 'the cut is at a line break');
  assert.ok(header.includes(`${lastLine}\n`));
  // One line with no break in it is cut at the cap.
  assert.equal(cutToFit('h'.repeat(5000), MAX_HEADER).length, MAX_HEADER);
  assert.equal(cutToFit('short', MAX_HEADER), 'short');
});

test('a huge commentHeader leaves room for the results, and the comment stays within budget', () => {
  const header = Array.from({ length: 5000 }, (_, i) => `header line ${i}`).join('\n');
  const fitted = fitComment(bigReport(3), { header });
  assert.ok(fitted.text.length <= COMMENT_BUDGET);
  assert.equal(fitted.tests.length, 3);
  assert.ok(fitted.text.includes('|fails 2|'), 'every row is still there');
  assert.ok(!fitted.text.includes("comment cut to fit"));
});

test('a test with many errors is cut to its first few before any row is dropped', () => {
  const r = bigReport(3, { passing: 2 });
  r.tests[2].errors = Array.from({ length: 200 }, (_, i) => `error ${i} ${'E'.repeat(1000)}`);
  const fitted = fitComment(r);
  assert.ok(fitted.text.length <= COMMENT_BUDGET);
  assert.equal(fitted.tests.length, 5, 'no row dropped');
  assert.equal(fitted.maxErrors, 5);
  assert.ok(fitted.text.includes('error 4 '));
  assert.ok(!fitted.text.includes('error 5 '));
  assert.ok(fitted.text.includes('_195 more errors not shown._'));

  const many = bigReport(30);
  for (const t of many.tests) t.errors = Array.from({ length: 200 }, (_, i) => `error ${i} ${'E'.repeat(1000)}`);
  const one = fitComment(many);
  assert.ok(one.text.length <= COMMENT_BUDGET);
  assert.equal(one.tests.length, 30, 'no row dropped');
  assert.equal(one.maxErrors, 1);
  assert.ok(one.text.includes('_199 more errors not shown._'));
});

test('the final render after failed uploads keeps every row the first render kept', () => {
  // Long screenshot names make each note longer than the image it replaces.
  const r = bigReport(60, { errorLength: 300, passing: 40 });
  for (const t of r.tests) {
    t.screenshots = Array.from({ length: 3 }, (_, i) => ({ name: `${'s'.repeat(55)} ${i}`, filename: `x-${i}.png` }));
  }
  const first = fitComment(r, { reserveForNotes: true }, 12_000);
  assert.ok(first.omitted.count > 0, 'the first render had to drop rows');
  const after = { ...r, tests: first.tests, omitted: first.omitted };
  for (const t of after.tests) {
    for (const shot of t.screenshots!) {
      shot.filename = undefined;
      shot.reason = SHOT_REASONS.unreachable;
    }
  }
  const final = fitComment(after, { keepRows: true }, 12_000);
  assert.equal(final.tests.length, first.tests.length, 'no extra row dropped');
  assert.ok(final.text.length <= 12_000, `${final.text.length} characters`);
  assert.ok(!final.text.includes("comment cut to fit"));

  // Without the reserve, the same failures would not fit next to the same rows.
  const plain = fitComment(r, {}, 12_000);
  const plainAfter = { ...r, tests: plain.tests.map((t) => ({ ...t, screenshots: t.screenshots!.map((x) => ({ name: x.name, reason: SHOT_REASONS.unreachable })) })), omitted: plain.omitted };
  assert.ok(buildComment(plainAfter).length > 12_000);
});
