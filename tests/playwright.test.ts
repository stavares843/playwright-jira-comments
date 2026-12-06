// Runs real Playwright (chromium) on tests/playwright/checkout.pw.ts with this
// reporter, against the local mock Jira.

import test = require('node:test');
import assert = require('node:assert/strict');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import { spawn } from 'node:child_process';
import { startMockJira, parseMultipart } from './helpers/mock-jira';
import { isolateEnv } from './helpers/env';

isolateEnv();

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function runPlaywright(env: Record<string, string>, args: string[] = []): Promise<{ code: number | null; output: string }> {
  const cli = require.resolve('@playwright/test/cli');
  const config = path.join(__dirname, '..', 'tests', 'playwright', 'playwright.config.ts');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'test', '-c', config, ...args], {
      env: { ...process.env, ...env },
      cwd: path.join(__dirname, '..'),
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

async function setup(t: test.TestContext) {
  const jira = await startMockJira();
  t.after(() => jira.close());
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-jira-comments-run-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const env = {
    JIRA_BASE_URL: jira.url,
    JIRA_EMAIL: 'qa@example.com',
    JIRA_API_TOKEN: 'secret-token',
    PW_OUTPUT_DIR: outDir,
  };
  return { jira, env };
}

test('real Playwright run posts comments, screenshots and transitions to the mock', { timeout: 180_000 }, async (t) => {
  const { jira, env } = await setup(t);
  const { code, output } = await runPlaywright(env);
  assert.equal(code, 1, `one test fails on purpose; output:\n${output}`);
  assert.match(output, /PROJ-123: FAIL, comment posted, 2\/2 screenshots/);

  // PROJ-123: one attached screenshot from the passing test, one automatic
  // screenshot from the failing one.
  const uploads = jira.requests.filter((r) => r.key === 'PROJ-123' && r.path.endsWith('/attachments'));
  assert.equal(uploads.length, 2);
  const files = uploads.map((r) => {
    assert.equal(r.headers['x-atlassian-token'], 'no-check');
    const [part] = parseMultipart(r.headers['content-type'] as string, r.body);
    assert.equal(part.headers['content-type'], 'image/png');
    assert.deepEqual(part.data.subarray(0, 8), PNG_SIGNATURE);
    return part.filename;
  });

  const comment = jira.requests.find((r) => r.key === 'PROJ-123' && r.path.endsWith('/comment'))!;
  const body = JSON.parse(comment!.body.toString('utf8')).body;
  assert.match(body, /\*FAIL\*\{color\}: 1 of 2 tests passed, 1 failed, 0 skipped\./);
  assert.match(body, /\|checkout › shows the total\|\(\/\) passed\|[\d.]+m?s\|/);
  assert.match(body, /\|checkout › applies a \\\{discount\\\} code \\\[PROJ\\-123\\\]\|\(x\) failed\|/);
  assert.match(body, /\{code\}\n[^]*toHaveText[^]*10% off[^]*\n\{code\}/);
  assert.ok(!body.includes('\u001b'));
  for (const f of files) assert.ok(body.includes(`!${f}|thumbnail!`), `embeds ${f}`);

  const fail = jira.requests.filter((r) => r.key === 'PROJ-123' && r.path.endsWith('/transitions'));
  assert.deepEqual(fail.map((r) => r.method), ['GET', 'POST']);
  assert.deepEqual(JSON.parse(fail[1].body.toString()), { transition: { id: '41' } });

  // PROJ-200 is linked by tag, passes, has no screenshots.
  const pass = jira.requests.filter((r) => r.key === 'PROJ-200');
  assert.deepEqual(pass.map((r) => `${r.method} ${r.path.split('/').pop()}`), ['POST comment', 'GET PROJ-200', 'GET transitions', 'POST transitions']);
  assert.match(JSON.parse(pass[0].body.toString()).body, /\*PASS\*/);
  assert.deepEqual(JSON.parse(pass[3].body.toString()), { transition: { id: '31' } });
});

test('real Playwright --list sends nothing to Jira', { timeout: 180_000 }, async (t) => {
  const { jira, env } = await setup(t);
  const { code, output } = await runPlaywright(env, ['--list']);
  assert.equal(code, 0, output);
  assert.match(output, /no test ran/);
  assert.equal(jira.requests.length, 0);
});

test('real Playwright --max-failures: an issue whose tests did not run gets nothing', { timeout: 180_000 }, async (t) => {
  const { jira, env } = await setup(t);
  const { code, output } = await runPlaywright(env, ['--max-failures=1']);
  assert.equal(code, 1, output);
  assert.match(output, /PROJ-200: none of its tests ran/);
  assert.equal(jira.requests.filter((r) => r.key === 'PROJ-200').length, 0);

  // Both PROJ-123 tests ran before the run stopped, so its evidence is complete.
  const comment = jira.requests.find((r) => r.key === 'PROJ-123' && r.path.endsWith('/comment'))!;
  assert.match(JSON.parse(comment.body.toString()).body, /\*FAIL\*\{color\}: 1 of 2 tests passed, 1 failed, 0 skipped\./);
  const posted = jira.requests.filter((r) => r.key === 'PROJ-123' && r.method === 'POST' && r.path.endsWith('/transitions'));
  assert.deepEqual(posted.map((r) => JSON.parse(r.body.toString())), [{ transition: { id: '41' } }]);
});

test('real Playwright --shard: comments are posted, nothing is transitioned', { timeout: 180_000 }, async (t) => {
  const { jira, env } = await setup(t);
  const { code, output } = await runPlaywright(env, ['--shard=1/2']);
  assert.equal(code, 1, output);
  assert.match(output, /running in shard 1 of 2/);
  assert.deepEqual(jira.requests.filter((r) => r.path.endsWith('/comment')).map((r) => r.key).sort(), ['PROJ-123', 'PROJ-200']);
  assert.equal(jira.requests.filter((r) => r.path.endsWith('/transitions')).length, 0);
});
