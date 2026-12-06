'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildComment,
  escapeText,
  codeBlockText,
  formatDuration,
  summaryLine,
  imageMacro,
} = require('../lib/markup');
const { isolateEnv } = require('./helpers/env');

isolateEnv();

test('escapeText escapes the characters that break tables, macros and links', () => {
  assert.equal(escapeText('a | b'), 'a \\| b');
  assert.equal(escapeText('{code}'), '\\{code\\}');
  assert.equal(escapeText('[PROJ-123] link'), '\\[PROJ\\-123\\] link');
  assert.equal(escapeText('*bold* _em_ +ins+ ^sup^ ~sub~'), '\\*bold\\* \\_em\\_ \\+ins\\+ \\^sup\\^ \\~sub\\~');
  assert.equal(escapeText('!image.png!'), '\\!image.png\\!');
  assert.equal(escapeText('?? #1'), '\\?\\? \\#1');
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

const report = {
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
