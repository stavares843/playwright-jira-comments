import test = require('node:test');
import assert = require('node:assert/strict');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import net = require('node:net');
import http = require('node:http');
import Reporter = require('../dist/index');
import { startMockJira, startHangingServer, parseMultipart } from './helpers/mock-jira';
import { makeTest, runReporter, PNG } from './helpers/fake-playwright';
import { isolateEnv, setEnv } from './helpers/env';
import type { Mock, MockOptions } from './helpers/mock-jira';

import { parseRetryAfter, findTransition } from '../dist/jira-client';


isolateEnv();

// Credentials come only from the environment. Every test gets these unless it
// overrides them with setEnv().
test.beforeEach(() => {
  process.env.JIRA_EMAIL = 'qa@example.com';
  process.env.JIRA_API_TOKEN = 'secret-token';
});
test.afterEach(() => {
  delete process.env.JIRA_EMAIL;
  delete process.env.JIRA_API_TOKEN;
  delete process.env.JIRA_PAT;
});

// Keep reporter output out of the test log, and let tests read it.
function captureConsole(t: test.TestContext) {
  const lines: { log: string[]; warn: string[] } = { log: [], warn: [] };
  t.mock.method(console, 'log', (...a: unknown[]) => lines.log.push(a.join(' ')));
  t.mock.method(console, 'warn', (...a: unknown[]) => lines.warn.push(a.join(' ')));
  return lines;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pw-jira-comments-'));
}

/** A temporary folder removed when the test ends. */
function tmpDirFor(t: test.TestContext) {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function scenario() {
  return [
    makeTest({
      title: 'pays with card',
      describes: ['checkout'],
      annotations: [{ type: 'jira', description: 'PROJ-123' }],
      results: [{ status: 'passed', duration: 1200, attachments: [{ name: 'screenshot', contentType: 'image/png', body: PNG }] }],
    }),
    makeTest({
      title: 'rejects an expired card [PROJ-123]',
      describes: ['checkout'],
      line: 22,
      results: [{
        status: 'failed',
        duration: 3400,
        errors: [{ message: '\u001b[31mError: expect(locator).toHaveText(expected)\u001b[39m\n\nExpected: "Card | expired"\nReceived: "{code}"' }],
        attachments: [
          { name: 'screenshot', contentType: 'image/png', body: PNG },
          { name: 'trace', contentType: 'application/zip', path: '/does/not/matter.zip' },
        ],
      }],
    }),
    makeTest({ title: 'shows receipt @PROJ-200' }),
  ];
}

// Grab a free port, then close it, so nothing is listening there.
function freePort() {
  return new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

async function withMock(t: test.TestContext, options?: MockOptions) {
  const jira = await startMockJira(options);
  t.after(() => jira.close());
  return jira;
}

test('uploads screenshots as multipart with the no-check header and Basic auth', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), scenario());

  const uploads = jira.requests.filter((r) => r.path.endsWith('/attachments'));
  assert.equal(uploads.length, 2, 'two images; the zip trace is not uploaded');
  for (const r of uploads) {
    assert.equal(r.method, 'POST');
    assert.equal(r.key, 'PROJ-123');
    assert.equal(r.headers['x-atlassian-token'], 'no-check');
    assert.equal(r.headers.authorization, `Basic ${Buffer.from('qa@example.com:secret-token').toString('base64')}`);
    assert.match(r.headers['content-type'], /^multipart\/form-data; boundary=/);

    const parts = parseMultipart(r.headers['content-type'], r.body);
    assert.equal(parts.length, 1);
    assert.equal(parts[0].name, 'file');
    assert.match(parts[0].filename, /^[a-z0-9-]+-[a-z0-9]+-\d\.png$/);
    assert.equal(parts[0].headers['content-type'], 'image/png');
    assert.deepEqual(parts[0].data, PNG);
  }
  const names = uploads.map((r) => parseMultipart(r.headers['content-type'], r.body)[0].filename);
  assert.equal(new Set(names).size, 2);
});

test('posts one comment per issue, after the uploads, embedding the uploaded files', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), scenario());

  const comments = jira.requests.filter((r) => r.path.endsWith('/comment'));
  assert.deepEqual(comments.map((r) => r.key).sort(), ['PROJ-123', 'PROJ-200']);

  const order = jira.requests.filter((r) => r.key === 'PROJ-123').map((r) => r.path.split('/').pop());
  assert.deepEqual(order, ['attachments', 'attachments', 'comment']);

  const c = comments.find((r) => r.key === 'PROJ-123')!;
  assert.equal(c.headers['content-type'], 'application/json');
  const body = JSON.parse(c.body.toString('utf8')).body;

  const uploaded = jira.requests
    .filter((r) => r.path.endsWith('/attachments'))
    .map((r) => parseMultipart(r.headers['content-type'], r.body)[0].filename);
  for (const f of uploaded) assert.ok(body.includes(`!${f}|thumbnail!`), `comment embeds ${f}`);

  assert.match(body, /^h3\. Playwright results\n\(x\) \{color:#de350b\}\*FAIL\*\{color\}: 1 of 2 tests passed, 1 failed, 0 skipped\./);
  assert.ok(body.includes('|checkout › pays with card|(/) passed|1.2s|'));
  assert.ok(body.includes('|checkout › rejects an expired card \\[PROJ\\-123\\]|(x) failed|3.4s|'));
  assert.ok(body.includes('{code}\nError: expect(locator).toHaveText(expected)\n\nExpected: "Card | expired"\nReceived: "{​code}"\n{code}'));
  assert.ok(!body.includes('\u001b'), 'ANSI codes are stripped');
  assert.ok(body.includes('{{checkout.spec.ts:22}}'));

  const pass = JSON.parse(comments.find((r) => r.key === 'PROJ-200')!.body.toString('utf8')).body;
  assert.match(pass, /\*PASS\*\{color\}: 1 of 1 test passed/);
});

test('re-runs use new filenames, so attachments never collide', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), scenario());
  await runReporter(new Reporter({ baseUrl: jira.url }), scenario());
  const names = jira.requests
    .filter((r) => r.path.endsWith('/attachments'))
    .map((r) => parseMultipart(r.headers['content-type'], r.body)[0].filename);
  assert.equal(names.length, 4);
  assert.equal(new Set(names).size, 4);
});

const uploadedNames = (jira: Mock) => jira.requests
  .filter((r) => r.path.endsWith('/attachments'))
  .map((r) => parseMultipart(r.headers['content-type'], r.body)[0].filename);

test('every upload starts with pwjc- and a per-test hash that stays the same across runs', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), scenario());
  await runReporter(new Reporter({ baseUrl: jira.url }), scenario());
  const prefixes = uploadedNames(jira).map((n) => n!.match(/^pwjc-[0-9a-f]{10}-/)![0]);
  assert.equal(prefixes.length, 4);
  assert.equal(new Set(prefixes).size, 2, 'one prefix per test');
  assert.deepEqual(prefixes.slice(0, 2), prefixes.slice(2), 'the same prefixes on the second run');
});

test('attachments: append (the default) keeps earlier screenshots and deletes nothing', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), scenario());
  await runReporter(new Reporter({ baseUrl: jira.url, attachments: 'append' }), scenario());
  assert.equal(jira.attachments.get('PROJ-123')!.length, 4);
  assert.ok(!jira.requests.some((r) => r.method === 'DELETE' || r.query === '?fields=attachment'));
});

test('attachments: replace deletes this reporter\'s earlier screenshots of the same tests, and nothing else', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { attachments: { 'PROJ-123': [{ id: '1', filename: 'design-mockup.png' }, { id: '2', filename: 'pwjc-0123456789-other-test-abc-1.png' }] } });
  await runReporter(new Reporter({ baseUrl: jira.url, attachments: 'replace' }), scenario());
  assert.ok(!jira.requests.some((r) => r.method === 'DELETE'), 'nothing of ours to delete on the first run');
  const first = jira.attachments.get('PROJ-123')!.map((a) => a.filename);
  const before = jira.requests.length;

  await runReporter(new Reporter({ baseUrl: jira.url, attachments: 'replace' }), scenario());
  const deleted = jira.requests.filter((r) => r.method === 'DELETE').map((r) => r.path.split('/').pop());
  assert.equal(deleted.length, 2);
  const left = jira.attachments.get('PROJ-123')!.map((a) => a.filename);
  assert.ok(left.includes('design-mockup.png'), 'an attachment someone else added stays');
  assert.ok(left.includes('pwjc-0123456789-other-test-abc-1.png'), 'another test\'s screenshot stays');
  assert.ok(first.slice(2).every((f) => !left.includes(f)), 'the first run\'s screenshots are gone');
  assert.equal(left.length, 4);

  const order = jira.requests.slice(before)
    .filter((r) => r.key === 'PROJ-123' || r.method === 'DELETE')
    .map((r) => `${r.method} ${r.path.split('/').pop()}`);
  assert.deepEqual(
    order,
    ['GET PROJ-123', `DELETE ${deleted[0]}`, `DELETE ${deleted[1]}`, 'POST attachments', 'POST attachments', 'POST comment'],
    'old ones go before the new uploads',
  );
  assert.ok(out.log.some((l) => l.includes('PROJ-123') && l.includes('2 old screenshots removed')));
});

test('attachments: replace with a failed delete still uploads and comments, with a warning', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { attachments: { 'PROJ-123': [{ id: '7', filename: 'x' }] }, fail: { attachmentDelete: 403 } });
  await runReporter(new Reporter({ baseUrl: jira.url }), scenario());
  const ours = jira.attachments.get('PROJ-123')!.filter((a) => a.filename!.startsWith('pwjc-'));
  jira.requests.length = 0;
  await runReporter(new Reporter({ baseUrl: jira.url, attachments: 'replace' }), scenario());
  assert.equal(jira.requests.filter((r) => r.method === 'DELETE').length, ours.length);
  assert.equal(jira.requests.filter((r) => r.path.endsWith('/attachments')).length, 2);
  assert.ok(jira.requests.some((r) => r.key === 'PROJ-123' && r.path.endsWith('/comment')));
  assert.ok(out.warn.some((l) => l.includes('was not removed') && l.includes('HTTP 403')));
});

test('a dry run with attachments: replace lists the prefixes it would delete', async (t) => {
  captureConsole(t);
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await runReporter(new Reporter({ dryRun: true, outputDir: dir, attachments: 'replace' }), scenario());
  const list = JSON.parse(fs.readFileSync(path.join(dir, 'PROJ-123', 'attachments.json'), 'utf8'));
  assert.equal(list.replaceAttachmentsStartingWith.length, 2);
  for (const a of list.attachments) assert.ok(list.replaceAttachmentsStartingWith.some((p: string) => a.filename.startsWith(p)));
});

test('a skipped test makes the issue FAIL by default, and not with partialIsFail: false', async (t) => {
  captureConsole(t);
  const tests = () => [
    makeTest({ title: 'a @PROJ-1' }),
    makeTest({ title: 'b @PROJ-1', results: [{ status: 'skipped', duration: 0 }] }),
  ];

  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url, transitions: { pass: '31', fail: '41' } }), tests());
  let body = JSON.parse(jira.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.match(body, /\*FAIL\*\{color\}: 1 of 2 tests passed, 0 failed, 1 skipped/);
  assert.deepEqual(JSON.parse(jira.requests.at(-1)!.body.toString()), { transition: { id: '41' } });

  const jira2 = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira2.url, partialIsFail: false, transitions: { pass: '31', fail: '41' } }), tests());
  body = JSON.parse(jira2.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.match(body, /\*PASS\*/);
  assert.deepEqual(JSON.parse(jira2.requests.at(-1)!.body.toString()), { transition: { id: '31' } });
});

test('a test retried into a pass counts as passed and is marked flaky', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), [
    makeTest({ title: 'a @PROJ-1', results: [{ status: 'failed', errors: [{ message: 'boom' }] }, { status: 'passed' }] }),
  ]);
  const body = JSON.parse(jira.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.match(body, /\*PASS\*\{color\}: 1 of 1 test passed, 0 failed, 0 skipped, 1 flaky/);
  assert.ok(body.includes('passed (flaky, 1 retry)'));
});

test('transitions by name: looks up the id, then posts it', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(
    new Reporter({ baseUrl: jira.url, transitions: { pass: 'Passed QA', fail: 'to do' } }),
    scenario(),
  );
  const forIssue = (key: string) => jira.requests.filter((r) => r.key === key && r.path.endsWith('/transitions'));

  const fail = forIssue('PROJ-123');
  assert.deepEqual(fail.map((r) => r.method), ['GET', 'POST']);
  assert.deepEqual(JSON.parse(fail[1].body.toString()), { transition: { id: '41' } }, 'matched by target status name');

  const pass = forIssue('PROJ-200');
  assert.deepEqual(JSON.parse(pass[1].body.toString()), { transition: { id: '31' } });
});

test('transitions by id are checked against the available ones, then posted', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url, transitions: { fail: 41 } }), scenario());
  const tr = jira.requests.filter((r) => r.path.endsWith('/transitions') || /issue\/[^/]+$/.test(r.path));
  assert.deepEqual(tr.map((r) => `${r.method} ${r.key} ${r.path.split('/').pop()}`), [
    'GET PROJ-123 PROJ-123', 'GET PROJ-123 transitions', 'POST PROJ-123 transitions',
  ], 'no transition for the passing issue, none configured');
  assert.equal(jira.statuses.get('PROJ-123'), 'To Do');
});

test('a rerun finds the issue already in the target status and does nothing', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  const options = { baseUrl: jira.url, transitions: { pass: 'Ready for Release', fail: 'To Do' } };
  await runReporter(new Reporter(options), scenario());
  assert.equal(jira.statuses.get('PROJ-123'), 'To Do');
  const before = jira.requests.length;
  const result = await runReporter(new Reporter({ ...options, failOnJiraError: true }), scenario());
  assert.equal(result, undefined, 'no Jira problem on the rerun');
  const rerun = jira.requests.slice(before).filter((r) => r.path.includes('transitions') || /issue\/[^/]+$/.test(r.path));
  assert.deepEqual(rerun.map((r) => `${r.method} ${r.key} ${r.path.split('/').pop()}`), ['GET PROJ-123 PROJ-123', 'GET PROJ-200 PROJ-200']);
  assert.ok(out.log.some((l) => l.includes('PROJ-123') && l.includes('already in "To Do"')));
});

test('a rerun by transition name is a no-op when the transition still lists the current status as its target', async (t) => {
  const out = captureConsole(t);
  // a global transition, available from every status including its own target
  const jira = await withMock(t, { status: 'To Do', listAll: true, transitions: [{ id: '51', name: ' Reopen ', to: { name: 'To Do' } }] });
  const get = jira.requests;
  await runReporter(new Reporter({ baseUrl: jira.url, transitions: { fail: 'reopen', pass: '51' }, failOnJiraError: true }), scenario());
  assert.equal(get.filter((r) => r.method === 'POST' && r.path.endsWith('/transitions')).length, 0);
  assert.ok(out.log.filter((l) => l.includes('already in "To Do"')).length >= 1);
});

test('findTransition trims names before matching', () => {
  const list = [{ id: '7', name: '  Passed QA ', to: { name: ' Done  ' } }];
  assert.equal(findTransition(list, 'passed qa')!.id, '7');
  assert.equal(findTransition(list, 'done')!.id, '7');
  assert.equal(findTransition(list, ' 7 ')!.id, '7');
  assert.equal(findTransition(list, '8'), null);
});

test('an unknown transition name is a warning that lists what is available', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  const result = await runReporter(new Reporter({ baseUrl: jira.url, transitions: { fail: 'Rejected' } }), scenario());
  assert.equal(result, undefined);
  assert.ok(out.warn.some((l) => l.includes('no transition named "Rejected"') && l.includes('"Back to dev" (41)')));
  assert.equal(jira.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/transitions')).length, 0);
});

test('reassigns a failing issue when assignOnFail is set', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url, assignOnFail: { accountId: 'abc-123' } }), scenario());
  const assigns = jira.requests.filter((r) => r.path.endsWith('/assignee'));
  assert.deepEqual(assigns.map((r) => [r.method, r.key]), [['PUT', 'PROJ-123']]);
  assert.deepEqual(JSON.parse(assigns[0].body.toString()), { accountId: 'abc-123' });
});

test('a personal access token is sent as a Bearer header', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  setEnv(t, { JIRA_EMAIL: undefined, JIRA_API_TOKEN: undefined, JIRA_PAT: 'pat-xyz' });
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'a @PROJ-1' })]);
  assert.equal(jira.requests[0].headers.authorization, 'Bearer pat-xyz');
});

test('imageWidth, commentHeader as a function, and screenshots: failed', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({
    baseUrl: jira.url,
    imageWidth: 640,
    screenshots: 'failed',
    commentHeader: ({ key, verdict }) => `h2. Nightly run for ${key}: ${verdict}`,
  }), scenario());
  const uploads = jira.requests.filter((r) => r.path.endsWith('/attachments'));
  assert.equal(uploads.length, 1, 'only the failing test screenshot');
  const body = JSON.parse(jira.requests.find((r) => r.key === 'PROJ-123' && r.path.endsWith('/comment'))!.body.toString()).body;
  assert.ok(body.startsWith('h2. Nightly run for PROJ-123: FAIL\n'));
  assert.match(body, /!pwjc-[0-9a-f]{10}-rejects-an-expired-card-proj-123-[a-z0-9]+-1\.png\|width=640!/);
});

test('a failed upload still posts the comment, with a note in place of the image', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { fail: { attachments: 413 } });
  await runReporter(new Reporter({ baseUrl: jira.url }), scenario());
  const body = JSON.parse(jira.requests.find((r) => r.key === 'PROJ-123' && r.path.endsWith('/comment'))!.body.toString()).body;
  assert.ok(!body.includes('|thumbnail!'));
  assert.ok(body.includes('_Screenshot "screenshot" could not be uploaded._'));
  assert.ok(out.warn.some((l) => l.includes('HTTP 413')));
});

test('Jira errors are warnings by default and fatal with failOnJiraError', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { fail: { comment: 403 } });
  assert.equal(await runReporter(new Reporter({ baseUrl: jira.url }), scenario()), undefined);
  assert.ok(out.warn.some((l) => l.includes('PROJ-123') && l.includes('HTTP 403') && l.includes('mock comment failure')));
  assert.ok(jira.requests.some((r) => r.key === 'PROJ-200'), 'a 4xx on one issue does not stop the others');
  assert.deepEqual(
    await runReporter(new Reporter({ baseUrl: jira.url, failOnJiraError: true }), scenario()),
    { status: 'failed' },
  );
});

test('an unreachable Jira does not fail the run', async (t) => {
  const out = captureConsole(t);
  const port = await freePort();
  const reporter = new Reporter({ baseUrl: `http://127.0.0.1:${port}`, requestTimeout: 2000 });
  assert.equal(await runReporter(reporter, scenario()), undefined);
  assert.ok(out.warn.some((l) => l.includes('WARNING') && l.includes('PROJ-123') && l.includes('failed')));

  const fatal = new Reporter({ baseUrl: `http://127.0.0.1:${port}`, failOnJiraError: true });
  assert.deepEqual(await runReporter(fatal, scenario()), { status: 'failed' });
});

test('missing baseUrl or credentials is a warning, not a crash', async (t) => {
  const out = captureConsole(t);
  setEnv(t, { JIRA_EMAIL: undefined, JIRA_API_TOKEN: undefined });

  assert.equal(await runReporter(new Reporter({}), scenario()), undefined);
  assert.equal(await runReporter(new Reporter({ baseUrl: 'https://example.atlassian.net' }), scenario()), undefined);
  assert.ok(out.warn.some((l) => l.includes('no Jira baseUrl')));
  assert.ok(out.warn.some((l) => l.includes('no Jira credentials')));
});

test('onlyOnCI sends nothing outside CI', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url, onlyOnCI: true }), scenario());
  assert.equal(jira.requests.length, 0);
  assert.ok(out.log.some((l) => l.includes('onlyOnCI')));

  for (const value of ['false', '0', '']) {
    setEnv(t, { CI: value });
    await runReporter(new Reporter({ baseUrl: jira.url, onlyOnCI: true }), scenario());
    assert.equal(jira.requests.length, 0, `CI=${JSON.stringify(value)} is not CI`);
  }

  setEnv(t, { CI: 'true' });
  await runReporter(new Reporter({ baseUrl: jira.url, onlyOnCI: true }), scenario());
  assert.ok(jira.requests.length > 0);
});

test('dry run writes the comment and attachment list and calls nothing', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await runReporter(new Reporter({
    baseUrl: jira.url,
    dryRun: true,
    outputDir: dir,
    transitions: { pass: 'Passed QA', fail: 'To Do' },
    assignOnFail: { accountId: 'abc-123' },
  }), scenario());
  assert.equal(jira.requests.length, 0);

  assert.deepEqual(fs.readdirSync(dir).sort(), ['PROJ-123', 'PROJ-200']);
  const comment = fs.readFileSync(path.join(dir, 'PROJ-123', 'comment.txt'), 'utf8');
  const list = JSON.parse(fs.readFileSync(path.join(dir, 'PROJ-123', 'attachments.json'), 'utf8'));
  assert.equal(list.verdict, 'FAIL');
  assert.equal(list.transition, 'To Do');
  assert.deepEqual(list.assign, { accountId: 'abc-123' });
  assert.equal(list.attachments.length, 2);
  for (const a of list.attachments) {
    assert.ok(comment.includes(`!${a.filename}|thumbnail!`));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'PROJ-123', a.filename)), PNG);
    assert.equal(a.size, PNG.length);
  }

  const pass = JSON.parse(fs.readFileSync(path.join(dir, 'PROJ-200', 'attachments.json'), 'utf8'));
  assert.equal(pass.verdict, 'PASS');
  assert.equal(pass.transition, 'Passed QA');
  assert.equal(pass.assign, null);
});

test('screenshots attached by path are read from disk', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test-failed-1.png');
  fs.writeFileSync(file, PNG);
  await runReporter(new Reporter({ baseUrl: jira.url }), [
    makeTest({ title: 'a @PROJ-1', results: [{ status: 'passed', attachments: [{ name: 'screenshot', contentType: 'image/png', path: file }] }] }),
  ]);
  const up = jira.requests.find((r) => r.path.endsWith('/attachments'))!;
  assert.deepEqual(parseMultipart(up.headers['content-type'], up.body)[0].data, PNG);
});

test('nothing is sent when no test is linked to an issue', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'plain test' })]);
  assert.equal(jira.requests.length, 0);
  assert.ok(out.log.some((l) => l.includes('no tests are linked')));
});

test('credential options are ignored with a warning; only the environment is used', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  setEnv(t, { JIRA_EMAIL: undefined, JIRA_API_TOKEN: undefined });
  const result = await runReporter(
    // Credential options, which the types refuse, are ignored at run time too.
    new Reporter({ baseUrl: jira.url, email: 'opt@example.com', apiToken: 'OPTION-SECRET', personalAccessToken: 'OPTION-PAT' } as Reporter.Options),
    scenario(),
  );
  assert.equal(result, undefined);
  assert.equal(jira.requests.length, 0, 'the option credentials are not used');
  const warning = out.warn.find((l) => l.includes('passed as reporter options'))!;
  assert.ok(warning, 'warns about the options');
  assert.match(warning, /email, apiToken, personalAccessToken/);
  assert.ok(!out.warn.concat(out.log).some((l) => l.includes('OPTION-SECRET') || l.includes('OPTION-PAT')), 'never prints the values');
  assert.ok(out.warn.some((l) => l.includes('no Jira credentials')));
});

test('credential precedence: email and token beat JIRA_PAT, with a note', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  setEnv(t, { JIRA_PAT: 'pat-xyz' });
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'a @PROJ-1' })]);
  assert.equal(jira.requests[0].headers.authorization, `Basic ${Buffer.from('qa@example.com:secret-token').toString('base64')}`);
  assert.ok(out.log.some((l) => l.includes('JIRA_PAT is not used')));
});

test('credential precedence: half a Basic pair falls back to JIRA_PAT, or names what is missing', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  setEnv(t, { JIRA_API_TOKEN: undefined, JIRA_PAT: 'pat-xyz' });
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'a @PROJ-1' })]);
  assert.equal(jira.requests[0].headers.authorization, 'Bearer pat-xyz');

  setEnv(t, { JIRA_PAT: undefined });
  const before = jira.requests.length;
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'a @PROJ-1' })]);
  assert.equal(jira.requests.length, before);
  assert.ok(out.warn.some((l) => l.includes('JIRA_EMAIL is set but JIRA_API_TOKEN is not')));
});

test('baseUrl with credentials in it is rejected without echoing them', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  const withUser = jira.url.replace('http://', 'http://admin:hunter22@');
  assert.throws(() => new Reporter({ baseUrl: withUser }), (e) => /user name or password/.test(e.message) && !e.message.includes('hunter22'));
  // from the environment it is only known at the end of the run: a warning
  setEnv(t, { JIRA_BASE_URL: withUser });
  assert.equal(await runReporter(new Reporter({}), scenario()), undefined);
  assert.equal(jira.requests.length, 0);
  assert.ok(out.warn.some((l) => l.includes('baseUrl must not contain a user name or password')));
  assert.ok(!out.warn.concat(out.log).some((l) => l.includes('hunter22') || l.includes('admin')));
});

test('network errors name the path, not the URL, and never print secrets', async (t) => {
  const out = captureConsole(t);
  const port = await freePort();
  // A context path that would show up if the URL were printed.
  await runReporter(new Reporter({ baseUrl: `http://127.0.0.1:${port}/jira-ctx-7f3a`, requestTimeout: 2000 }), scenario());
  const line = out.warn.find((l) => l.includes('/rest/api/2/issue/'))!;
  assert.ok(line, 'a warning names the request path');
  assert.ok(!line.includes(`127.0.0.1:${port}`), 'the host is not printed');
  assert.ok(!out.warn.concat(out.log).some((l) => l.includes('jira-ctx-7f3a')), 'nor the base URL\'s path');
});

test('a Jira answer that echoes the token is masked in the warning, and its detail is cut to 300 characters', async (t) => {
  const out = captureConsole(t);
  setEnv(t, { JIRA_API_TOKEN: 'tok-SECRET-123' });
  // A proxy error page that repeats the Authorization header it was sent.
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(400, { 'Content-Type': 'text/html' });
    res.end(`<p>bad request, token tok-SECRET-123</p>${'x'.repeat(1000)}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(resolve)));
  await runReporter(new Reporter({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` }), [makeTest({ title: 'a @PROJ-1' })]);
  const line = out.warn.find((l) => l.includes('HTTP 400'))!;
  assert.ok(line, 'the answer is reported');
  assert.ok(line.includes('token ***'), line.slice(0, 200));
  assert.ok(!out.warn.concat(out.log).some((l) => l.includes('tok-SECRET-123')));
  assert.ok(line.includes('x'.repeat(250)) && !line.includes('x'.repeat(300)), 'the detail is the first 300 characters');
});

test('secrets in error messages and titles are masked in the comment, posted or written by a dry run', async (t) => {
  captureConsole(t);
  setEnv(t, { JIRA_API_TOKEN: 'tok-SECRET-123' });
  const leaky = () => [makeTest({
    title: 'logs in as https://admin:hunter22@app.example.com @PROJ-1',
    results: [{ status: 'failed', errors: [{ message: 'Error: 401 with Authorization: Bearer tok-SECRET-123' }] }],
  })];
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), leaky());
  const body = JSON.parse(jira.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.ok(!body.includes('tok-SECRET-123') && !body.includes('hunter22'), body);
  assert.ok(body.includes('Bearer ***'));
  assert.ok(body.includes('https://***@app.example.com'));

  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await runReporter(new Reporter({ dryRun: true, outputDir: dir }), leaky());
  const written = fs.readFileSync(path.join(dir, 'PROJ-1', 'comment.txt'), 'utf8');
  assert.ok(!written.includes('tok-SECRET-123') && !written.includes('hunter22'));
  assert.ok(written.includes('Bearer ***'));
});

test('an http:// baseUrl to another host is a warning; loopback is not', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'a @PROJ-1' })]);
  assert.ok(!out.warn.some((l) => l.includes('http://')));
  // 192.0.2.1 is a documentation address: the request times out, only the warning matters
  const port = await freePort();
  await runReporter(new Reporter({ baseUrl: `http://192.0.2.1:${port}`, requestTimeout: 200 }), [makeTest({ title: 'a @PROJ-1' })]);
  assert.ok(out.warn.some((l) => l.includes('baseUrl uses http://')));
});

test('a run where no test has results (--list) sends nothing', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listed = () => [makeTest({ title: 'a @PROJ-1', results: [] }), makeTest({ title: 'b @PROJ-2', results: [] })];
  await runReporter(new Reporter({ baseUrl: jira.url, transitions: { fail: '41' } }), listed());
  assert.equal(jira.requests.length, 0);
  assert.ok(out.log.some((l) => l.includes('no test ran')));
  await runReporter(new Reporter({ dryRun: true, outputDir: dir }), listed());
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('tests that did not run are their own category and block the transition', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url, transitions: { pass: '31', fail: '41' }, assignOnFail: { accountId: 'x' } }), [
    makeTest({ title: 'a @PROJ-1', results: [{ status: 'failed', errors: [{ message: 'boom' }] }] }),
    makeTest({ title: 'b @PROJ-1', results: [] }),
    makeTest({ title: 'c @PROJ-2', results: [] }),
    makeTest({ title: 'd @PROJ-3' }),
  ]);
  assert.deepEqual(jira.requests.filter((r) => r.path.endsWith('/comment')).map((r) => r.key), ['PROJ-1', 'PROJ-3'], 'PROJ-2 had nothing that ran');
  const body = JSON.parse(jira.requests.find((r) => r.key === 'PROJ-1' && r.path.endsWith('/comment'))!.body.toString()).body;
  assert.match(body, /\*FAIL\*\{color\}: 0 of 2 tests passed, 1 failed, 0 skipped, 1 did not run\./);
  assert.ok(body.includes('|b @PROJ\\-1|(?) did not run|0ms|'));
  assert.match(body, /_Incomplete results: 1 linked test did not run\. The issue was not transitioned or reassigned\._/);
  assert.equal(jira.requests.filter((r) => r.key === 'PROJ-1' && !r.path.endsWith('/comment')).length, 0, 'no transition, no assign');
  assert.ok(jira.requests.some((r) => r.key === 'PROJ-3' && r.path.endsWith('/transitions')), 'a complete issue still transitions');
});

for (const status of ['interrupted', 'timedout']) {
  test(`a ${status} run comments but never transitions or reassigns`, async (t) => {
    const out = captureConsole(t);
    const jira = await withMock(t);
    await runReporter(
      new Reporter({ baseUrl: jira.url, transitions: { pass: '31', fail: '41' }, assignOnFail: { accountId: 'x' } }),
      [
        makeTest({ title: 'a @PROJ-1', results: [{ status: 'failed', errors: [{ message: 'boom' }] }] }),
        makeTest({ title: 'b @PROJ-2' }),
        makeTest({ title: 'c @PROJ-3', results: [{ status: 'interrupted' }] }),
      ],
      { status },
    );
    assert.deepEqual(jira.requests.map((r) => `${r.method} ${r.key} ${r.path.split('/').pop()}`), ['POST PROJ-1 comment', 'POST PROJ-2 comment']);
    const body = JSON.parse(jira.requests[0].body.toString()).body;
    assert.match(body, /_Incomplete results: the run (was interrupted|hit its global timeout) before it finished\./);
    assert.ok(out.log.some((l) => l.includes('PROJ-1') && l.includes('no transition or reassignment')));
  });
}

test('a dry run records why the transition was held back', async (t) => {
  captureConsole(t);
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await runReporter(new Reporter({ dryRun: true, outputDir: dir, transitions: { fail: '41' } }), scenario(), { status: 'interrupted' });
  const list = JSON.parse(fs.readFileSync(path.join(dir, 'PROJ-123', 'attachments.json'), 'utf8'));
  assert.equal(list.transition, null);
  assert.deepEqual(list.heldBack, ['the run was interrupted before it finished']);
});

test('a Jira that accepts connections but never answers is given up on after totalTimeout', { timeout: 20_000 }, async (t) => {
  const out = captureConsole(t);
  const hung = await startHangingServer();
  t.after(() => hung.close());
  const started = Date.now();
  const result = await runReporter(
    new Reporter({ baseUrl: hung.url, requestTimeout: 60_000, totalTimeout: 500, failOnJiraError: true }),
    scenario(),
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `onEnd returned after ${elapsed}ms`);
  assert.deepEqual(result, { status: 'failed' });
  assert.equal(hung.connections, 1, 'the circuit breaker stops every call after the first');
  assert.ok(out.warn.some((l) => l.includes('totalTimeout reached')));
  assert.ok(out.warn.some((l) => l.includes('not reported: PROJ-200')));
});

test('a request timeout opens the circuit breaker, so a hung Jira costs one wait per issue at most', { timeout: 20_000 }, async (t) => {
  const out = captureConsole(t);
  const hung = await startHangingServer();
  t.after(() => hung.close());
  const started = Date.now();
  await runReporter(new Reporter({ baseUrl: hung.url, requestTimeout: 300 }), scenario());
  // The first upload times out without opening the breaker, the issue's other
  // screenshot is skipped, and the comment's timeout opens it: two waits.
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `onEnd returned after ${elapsed}ms`);
  const timeouts = out.warn.filter((l) => l.includes('no answer within requestTimeout (300ms)'));
  assert.equal(timeouts.length, 3, 'the upload, the comment, and the stop notice');
  assert.ok(timeouts[0].includes('/attachments') && timeouts[1].includes('/comment'));
  assert.ok(out.warn.some((l) => l.includes('not reported: PROJ-200')));
});

test('a 5xx that outlasts the retries opens the circuit breaker; later issues are not contacted', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { fail: { comment: 503 } });
  await runReporter(new Reporter({ baseUrl: jira.url, retryBaseDelay: 10 }), scenario());
  assert.deepEqual(
    jira.requests.map((r) => `${r.key} ${r.path.split('/').pop()}`),
    ['PROJ-123 attachments', 'PROJ-123 attachments', 'PROJ-123 comment', 'PROJ-123 comment', 'PROJ-123 comment'],
    'three attempts by default, then nothing more',
  );
  assert.ok(out.warn.some((l) => l.includes('HTTP 503') && l.includes('gave up after 3 attempts')));
  assert.ok(out.warn.some((l) => l.includes('not reported: PROJ-200')));
});

test('uploads stop in time to leave room for every comment, estimated from the slowest answer', { timeout: 20_000 }, async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { delay: 100 });
  const shots = Array.from({ length: 12 }, (_, i) => ({ name: `shot ${i}`, contentType: 'image/png', body: PNG }));
  const tests = [
    makeTest({ title: 'many screenshots @PROJ-1', results: [{ status: 'passed', attachments: shots }] }),
    makeTest({ title: 'one @PROJ-2' }),
    makeTest({ title: 'two @PROJ-3' }),
  ];
  await runReporter(new Reporter({ baseUrl: jira.url, totalTimeout: 1200 }), tests);
  const comments = jira.requests.filter((r) => r.path.endsWith('/comment')).map((r) => r.key);
  assert.deepEqual(comments, ['PROJ-1', 'PROJ-2', 'PROJ-3'], 'every issue got its comment');
  const uploads = jira.requests.filter((r) => r.path.endsWith('/attachments')).length;
  // Estimating from requestTimeout (30 s) would have left no time for any upload.
  assert.ok(uploads >= 3 && uploads < 12, `${uploads} uploads`);
  const body = JSON.parse(jira.requests.find((r) => r.key === 'PROJ-1' && r.path.endsWith('/comment'))!.body.toString()).body;
  assert.equal(body.split('could not be uploaded (time limit)').length - 1, 12 - uploads);
  assert.ok(out.warn.some((l) => l.includes(`PROJ-1: ${12 - uploads} screenshots were not uploaded, to leave time before totalTimeout (1200ms)`)));
  assert.ok(!out.warn.some((l) => l.includes('not reported')));
});

test('with time to spare, every screenshot is uploaded', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { delay: 20 });
  const shots = Array.from({ length: 5 }, (_, i) => ({ name: `shot ${i}`, contentType: 'image/png', body: PNG }));
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'a @PROJ-1', results: [{ status: 'passed', attachments: shots }] })]);
  assert.equal(jira.requests.filter((r) => r.path.endsWith('/attachments')).length, 5);
  assert.ok(!out.warn.some((l) => l.includes('to leave time')));
});

test('maxAttempts: 1 turns retries off', async (t) => {
  captureConsole(t);
  const jira = await withMock(t, { fail: { comment: 503 } });
  await runReporter(new Reporter({ baseUrl: jira.url, maxAttempts: 1 }), scenario());
  assert.equal(jira.requests.filter((r) => r.path.endsWith('/comment')).length, 1);
});

test('uploads that fail with a 5xx never open the circuit breaker: the comments are still posted', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { fail: { attachments: 503 } });
  await runReporter(new Reporter({ baseUrl: jira.url, retryBaseDelay: 10 }), scenario());
  const uploads = jira.requests.filter((r) => r.path.endsWith('/attachments'));
  assert.equal(uploads.length, 6, 'both screenshots get their three attempts');
  const comment = jira.requests.find((r) => r.key === 'PROJ-123' && r.path.endsWith('/comment'))!;
  assert.ok(comment, 'the comment is posted');
  const body = JSON.parse(comment.body.toString()).body;
  assert.ok(body.includes('_Screenshot "screenshot" could not be uploaded._'));
  assert.ok(jira.requests.some((r) => r.key === 'PROJ-200' && r.path.endsWith('/comment')), 'later issues are reported');
  assert.ok(!out.warn.some((l) => l.includes('Jira calls stopped')));
});

test('an upload that gets no answer skips the issue\'s other screenshots, and the comment says why', { timeout: 20_000 }, async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { hang: ['attachments'] });
  await runReporter(new Reporter({ baseUrl: jira.url, requestTimeout: 300 }), scenario());
  assert.equal(jira.requests.filter((r) => r.path.endsWith('/attachments')).length, 1);
  const body = JSON.parse(jira.requests.find((r) => r.key === 'PROJ-123' && r.path.endsWith('/comment'))!.body.toString()).body;
  assert.equal(body.split('could not be uploaded (Jira did not answer)').length - 1, 2);
  assert.ok(jira.requests.some((r) => r.key === 'PROJ-200' && r.path.endsWith('/comment')));
  assert.ok(out.warn.some((l) => l.includes('no answer within requestTimeout (300ms)')));
});

test('a 429 with Retry-After in seconds is waited for, then the call goes through', async (t) => {
  captureConsole(t);
  const jira = await withMock(t, { script: { comment: [{ status: 429, headers: { 'Retry-After': '1' } }] } });
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'one @PROJ-1' })]);
  const comments = jira.requests.filter((r) => r.path.endsWith('/comment'));
  assert.equal(comments.length, 2);
  assert.ok(comments[1].at - comments[0].at >= 900, `waited ${comments[1].at - comments[0].at}ms`);
});

test('a 503 with Retry-After as an HTTP date is retried, and the run goes on', async (t) => {
  const out = captureConsole(t);
  const when = new Date(Date.now() + 1000).toUTCString();
  const jira = await withMock(t, { script: { attachments: [{ status: 503, headers: { 'Retry-After': when } }] } });
  assert.equal(await runReporter(new Reporter({ baseUrl: jira.url, failOnJiraError: true }), scenario()), undefined);
  assert.equal(jira.requests.filter((r) => r.path.endsWith('/attachments')).length, 3);
  assert.equal(jira.requests.filter((r) => r.path.endsWith('/comment')).length, 2);
  assert.equal(out.warn.length, 0);
});

test('a Retry-After longer than maxRetryWait is not waited for', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t, { script: { comment: [{ status: 429, headers: { 'Retry-After': '3600' } }] } });
  const started = Date.now();
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'one @PROJ-1' }), makeTest({ title: 'two @PROJ-2' })]);
  assert.ok(Date.now() - started < 2000);
  assert.equal(jira.requests.filter((r) => r.path.endsWith('/comment')).length, 1);
  assert.ok(out.warn.some((l) => l.includes('HTTP 429') && l.includes('over maxRetryWait')));
  assert.ok(out.warn.some((l) => l.includes('not reported: PROJ-2')), 'a 429 that does not clear stops later calls');
});

test('backoff without Retry-After doubles from retryBaseDelay', async (t) => {
  captureConsole(t);
  const jira = await withMock(t, { script: { comment: [{ status: 502 }, { status: 500 }] } });
  await runReporter(new Reporter({ baseUrl: jira.url, retryBaseDelay: 100 }), [makeTest({ title: 'one @PROJ-1' })]);
  const at = jira.requests.filter((r) => r.path.endsWith('/comment')).map((r) => r.at);
  assert.equal(at.length, 3);
  assert.ok(at[1] - at[0] >= 90 && at[2] - at[1] >= 190, `gaps ${at[1] - at[0]}ms, ${at[2] - at[1]}ms`);
});

test('a 4xx other than 429 is never retried', async (t) => {
  captureConsole(t);
  for (const status of [400, 401, 403, 404, 409]) {
    const jira = await withMock(t, { fail: { comment: status } });
    await runReporter(new Reporter({ baseUrl: jira.url, retryBaseDelay: 1 }), [makeTest({ title: 'one @PROJ-1' })]);
    assert.equal(jira.requests.filter((r) => r.path.endsWith('/comment')).length, 1, `HTTP ${status}`);
  }
});

test('parseRetryAfter reads seconds and HTTP dates', () => {
  const now = Date.parse('Sun, 06 Dec 2026 12:00:00 GMT');
  assert.equal(parseRetryAfter('5', now), 5000);
  assert.equal(parseRetryAfter(' 0 ', now), 0);
  assert.equal(parseRetryAfter('Sun, 06 Dec 2026 12:00:30 GMT', now), 30_000);
  assert.equal(parseRetryAfter('Sun, 06 Dec 2026 11:00:00 GMT', now), 0, 'a date in the past means now');
  assert.equal(parseRetryAfter('soon', now), undefined);
  assert.equal(parseRetryAfter(null, now), undefined);
});

test('invalid options stop the run at startup, in the constructor', () => {
  // @ts-expect-error deliberately the wrong type
  assert.throws(() => new Reporter({ totalTimeout: '2m' }), /invalid option: totalTimeout must be a positive number/);
  assert.throws(() => new Reporter({ requestTimeout: 0 }), /requestTimeout must be a positive number/);
  // @ts-expect-error deliberately the wrong type
  assert.throws(() => new Reporter({ screenshots: 'some' }), /screenshots must be 'all', 'failed' or 'none'/);
  // @ts-expect-error deliberately the wrong type
  assert.throws(() => new Reporter({ attachments: 'overwrite' }), /attachments must be 'append' or 'replace'/);
  assert.throws(() => new Reporter({ maxAttempts: 0 }), /maxAttempts must be a whole number of 1 or more/);
  assert.throws(() => new Reporter({ maxRetryWait: -1 }), /maxRetryWait must be a number of milliseconds/);
  assert.throws(() => new Reporter({ keyPattern: '^A-\\d+|^B-\\d+' }), /keyPattern must not contain/);
  // @ts-expect-error deliberately the wrong type
  assert.throws(() => new Reporter({ projects: 'PROJ' }), /projects must be an array/);
  assert.throws(() => new Reporter({ baseUrl: 'https://u:hunter22@jira.example.com' }), (e) => !e.message.includes('hunter22'));
});

test('a comment over the size limit is cut to fit, and dropped rows upload nothing', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  const tests = [];
  for (let i = 0; i < 150; i++) {
    tests.push(makeTest({
      title: `case ${i} @PROJ-9`,
      results: [{ status: 'failed', errors: [{ message: `Error ${i}: ${'x'.repeat(4000)}` }], attachments: [{ name: 'screenshot', contentType: 'image/png', body: PNG }] }],
    }));
  }
  await runReporter(new Reporter({ baseUrl: jira.url }), tests);
  const comment = jira.requests.find((r) => r.path.endsWith('/comment'))!;
  const body = JSON.parse(comment.body.toString()).body;
  assert.ok(body.length <= 32_767, `comment is ${body.length} characters`);
  assert.match(body, /_\d+ more tests not shown \(\d+ failed\) to keep this comment under Jira's size limit, see the CI run\._/);
  const uploads = jira.requests.filter((r) => r.path.endsWith('/attachments'));
  const embedded = body.match(/\|thumbnail!/g) || [];
  assert.ok(uploads.length > 0 && uploads.length < 150);
  assert.equal(uploads.length, embedded.length, 'one upload per embedded image, none for dropped rows');
  assert.ok(out.log.some((l) => l.includes('rows left out')));
});

test('a baseUrl with a query string or a fragment is refused', async (t) => {
  const out = captureConsole(t);
  for (const bad of ['https://example.atlassian.net/?tenant=1', 'https://example.atlassian.net/#top']) {
    assert.throws(() => new Reporter({ baseUrl: bad }), /baseUrl must not have a query string or a fragment/);
  }
  const jira = await withMock(t);
  setEnv(t, { JIRA_BASE_URL: `${jira.url}/?x=1` });
  await runReporter(new Reporter({}), scenario());
  assert.equal(jira.requests.length, 0);
  assert.ok(out.warn.some((l) => l.includes('query string or a fragment')));
});

test('a long title gives an upload name with a 40-character slug', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), [
    makeTest({ title: `${'a'.repeat(100)} @PROJ-1`, results: [{ status: 'passed', attachments: [{ name: 's', contentType: 'image/png', body: PNG }] }] }),
  ]);
  const up = jira.requests.find((r) => r.path.endsWith('/attachments'))!;
  const { filename } = parseMultipart(up.headers['content-type'], up.body)[0];
  assert.match(filename, /^pwjc-[0-9a-f]{10}-a{40}-[0-9a-z]+-1\.png$/);
});

test('the note for a screenshot that was not uploaded shows the first 60 characters of its name', async (t) => {
  captureConsole(t);
  const jira = await withMock(t, { fail: { attachments: 413 } });
  await runReporter(new Reporter({ baseUrl: jira.url }), [
    makeTest({ title: 'a @PROJ-1', results: [{ status: 'passed', attachments: [{ name: 'n'.repeat(100), contentType: 'image/png', body: PNG }] }] }),
  ]);
  const body = JSON.parse(jira.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.ok(body.includes(`_Screenshot "${'n'.repeat(60)}" could not be uploaded._`), body);
});

test('a prose annotation is quoted in the warning up to 80 characters', async (t) => {
  const out = captureConsole(t);
  const description = `see the notes ${'w'.repeat(200)}`;
  await runReporter(new Reporter({ dryRun: true, outputDir: tmpDirFor(t) }), [
    makeTest({ title: 'x', annotations: [{ type: 'jira', description }] }),
  ]);
  const line = out.warn.find((l) => l.includes('not a list of issue keys'))!;
  assert.ok(line.includes(`"${description.slice(0, 80)}..."`), line);
});

test('the "not reported" warning lists only issues that had tests to report', { timeout: 20_000 }, async (t) => {
  const out = captureConsole(t);
  const hung = await startHangingServer();
  t.after(() => hung.close());
  await runReporter(new Reporter({ baseUrl: hung.url, requestTimeout: 300 }), [
    makeTest({ title: 'first @PROJ-1' }),
    makeTest({ title: 'second @PROJ-2' }),
    makeTest({ title: 'never ran @PROJ-3', results: [] }),
  ]);
  const line = out.warn.find((l) => l.includes('not reported:'))!;
  assert.ok(line.endsWith('not reported: PROJ-2'), line);
});

test('a dry run refuses a key that would not make one folder under outputDir', async (t) => {
  const out = captureConsole(t);
  const dir = tmpDirFor(t);
  const outputDir = path.join(dir, 'out');
  // A key pattern loose enough to accept "..", or a key with a path separator.
  await runReporter(new Reporter({ dryRun: true, outputDir, keyPattern: /\.\.|[A-Z]\/[A-Z]|[A-Z]+-\d+/ }), [
    makeTest({ title: 'up', tags: ['@..'] }),
    makeTest({ title: 'nested', tags: ['@A/B'] }),
    makeTest({ title: 'fine', tags: ['@PROJ-1'] }),
  ]);
  assert.ok(out.warn.some((l) => l.includes('".." cannot be used as a folder name')));
  assert.ok(out.warn.some((l) => l.includes('"A/B" cannot be used as a folder name')));
  assert.deepEqual(fs.readdirSync(dir), ['out'], 'nothing written next to outputDir');
  assert.deepEqual(fs.readdirSync(outputDir), ['PROJ-1']);
});

test('an annotation that is prose, not a key list, is a warning and links nothing', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), [
    makeTest({ title: 'reads a file', annotations: [{ type: 'jira', description: 'Uses UTF-8, see SHA-256 check' }] }),
  ]);
  assert.equal(jira.requests.length, 0);
  assert.ok(out.warn.some((l) => l.includes('not a list of issue keys') && l.includes('Uses UTF-8')));
});

test('a shard comments but never transitions or reassigns, and says why', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  await runReporter(
    new Reporter({ baseUrl: jira.url, transitions: { pass: '31', fail: '41' }, assignOnFail: { accountId: 'x' } }),
    scenario(),
    { shard: { current: 2, total: 3 } },
  );
  assert.deepEqual(jira.requests.filter((r) => !r.path.endsWith('/attachments')).map((r) => `${r.key} ${r.path.split('/').pop()}`), ['PROJ-123 comment', 'PROJ-200 comment']);
  assert.ok(out.log.some((l) => l.includes('running in shard 2 of 3') && l.includes('merge-reports')));
  const body = JSON.parse(jira.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.ok(body.includes('this is shard 2 of 3'));

  // shard 1 of 1 is the whole run
  const jira2 = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira2.url, transitions: { fail: '41' } }), scenario(), { shard: { current: 1, total: 1 } });
  assert.ok(jira2.requests.some((r) => r.path.endsWith('/transitions')));
});

test('expectedShards holds back transitions when merge-reports merged fewer shard reports', async (t) => {
  const out = captureConsole(t);
  const options = { transitions: { pass: '31', fail: '41' }, assignOnFail: { accountId: 'x' }, expectedShards: 3 };
  const jira = await withMock(t);
  // Two shard reports, each with both projects: chromium twice, firefox twice.
  await runReporter(new Reporter({ baseUrl: jira.url, ...options }), scenario(), { projectSuites: ['chromium', 'firefox', 'chromium', 'firefox'] });
  assert.deepEqual(
    jira.requests.filter((r) => !r.path.endsWith('/attachments')).map((r) => `${r.key} ${r.path.split('/').pop()}`),
    ['PROJ-123 comment', 'PROJ-200 comment'],
  );
  assert.ok(out.warn.some((l) => l.includes('2 of 3 expected shard reports were merged') && l.includes('not transitioned')));
  const body = JSON.parse(jira.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.ok(body.includes('2 of 3 expected shard reports were merged'));

  // All three merged: transitions run.
  const jira3 = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira3.url, ...options }), scenario(), { projectSuites: ['chromium', 'chromium', 'chromium'] });
  assert.ok(jira3.requests.some((r) => r.path.endsWith('/transitions') && r.method === 'POST'));
});

test('expectedShards from JIRA_EXPECTED_SHARDS, and a merge whose report count cannot be told is held back', async (t) => {
  const out = captureConsole(t);
  setEnv(t, { JIRA_EXPECTED_SHARDS: '2' });
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url, transitions: { fail: '41' } }), scenario(), { projectSuites: ['chromium', 'chromium'] });
  assert.ok(jira.requests.some((r) => r.path.endsWith('/transitions') && r.method === 'POST'));

  const jira2 = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira2.url, transitions: { fail: '41' } }), scenario());
  assert.ok(!jira2.requests.some((r) => r.path.endsWith('/transitions')));
  assert.ok(out.warn.some((l) => l.includes('how many shard reports were merged cannot be told')));

  setEnv(t, { JIRA_EXPECTED_SHARDS: 'three' });
  const jira3 = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira3.url }), scenario());
  assert.equal(jira3.requests.length, 0);
  assert.ok(out.warn.some((l) => l.includes('expectedShards must be a whole number')));
  assert.throws(() => new Reporter({ expectedShards: 0 }), /expectedShards must be a whole number of 1 or more/);
});

test('commentInShards: false sends nothing from a shard, so the merge step posts the only comment', async (t) => {
  const out = captureConsole(t);
  const jira = await withMock(t);
  const reporter = () => new Reporter({ baseUrl: jira.url, commentInShards: false });
  await runReporter(reporter(), scenario(), { shard: { current: 2, total: 3 } });
  assert.equal(jira.requests.length, 0);
  assert.ok(out.log.some((l) => l.includes('commentInShards: false') && l.includes('nothing is sent')));
  // The merge step (no shard) comments as usual.
  await runReporter(reporter(), scenario());
  assert.deepEqual(jira.requests.filter((r) => r.path.endsWith('/comment')).map((r) => r.key), ['PROJ-123', 'PROJ-200']);
  // @ts-expect-error deliberately the wrong type
  assert.throws(() => new Reporter({ commentInShards: 'no' }), /commentInShards must be true or false/);
});

test('a test that failed every retry shows the attempt count', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), [
    makeTest({ title: 'a @PROJ-1', results: [{ status: 'failed', errors: [{ message: 'first' }] }, { status: 'timedOut', errors: [{ message: 'second' }] }, { status: 'failed', errors: [{ message: 'third' }] }] }),
  ]);
  const body = JSON.parse(jira.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.ok(body.includes('|(x) failed (all 3 attempts)|'));
  assert.ok(body.includes('{code}\nthird\n{code}'), 'the error of the final attempt');
});

test('when the last attempt was interrupted, the error comes from the failed attempt before it', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), [
    makeTest({ title: 'a @PROJ-1', results: [{ status: 'failed', errors: [{ message: 'the real failure' }] }, { status: 'interrupted', errors: [] }] }),
  ], { status: 'interrupted' });
  const body = JSON.parse(jira.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.match(body, /\*FAIL\*\{color\}: 0 of 1 test passed, 1 failed/);
  assert.ok(body.includes('|(x) failed (last attempt interrupted)|'));
  assert.ok(body.includes('{code}\nthe real failure\n{code}'));
});

test('the Run line uses the run start time Playwright reports', async (t) => {
  captureConsole(t);
  const jira = await withMock(t);
  await runReporter(new Reporter({ baseUrl: jira.url }), [makeTest({ title: 'a @PROJ-1' })], { startTime: new Date('2026-03-04T05:06:07.890Z') });
  const body = JSON.parse(jira.requests.find((r) => r.path.endsWith('/comment'))!.body.toString()).body;
  assert.ok(body.includes('Run: 2026-03-04T05:06:07Z, took 5.0s'));
});

test('a dry run empties the issue folder first', async (t) => {
  captureConsole(t);
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'PROJ-123'));
  fs.writeFileSync(path.join(dir, 'PROJ-123', 'old-run-1.png'), PNG);
  fs.writeFileSync(path.join(dir, 'keep-me.txt'), 'not ours');
  await runReporter(new Reporter({ dryRun: true, outputDir: dir }), scenario());
  const files = fs.readdirSync(path.join(dir, 'PROJ-123'));
  assert.ok(!files.includes('old-run-1.png'));
  assert.ok(files.includes('comment.txt'));
  assert.ok(fs.existsSync(path.join(dir, 'keep-me.txt')), 'only the issue folder is cleared');
});
