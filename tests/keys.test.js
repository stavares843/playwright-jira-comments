'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { compileKeyMatchers, issueKeysForTest } = require('../lib/keys');
const { resolveConfig } = require('../lib/config');
const { findTransition } = require('../lib/jira-client');
const { makeTest } = require('./helpers/fake-playwright');
const { isolateEnv } = require('./helpers/env');

isolateEnv();

const matchers = compileKeyMatchers();
const keys = (t) => issueKeysForTest(t, t.results[0], { matchers });

test('reads keys from a jira annotation, including several in one description', () => {
  assert.deepEqual(keys(makeTest({ title: 'x', annotations: [{ type: 'jira', description: 'PROJ-1' }] })), ['PROJ-1']);
  assert.deepEqual(keys(makeTest({ title: 'x', annotations: [{ type: 'jira', description: 'PROJ-1, PROJ-2' }] })), ['PROJ-1', 'PROJ-2']);
  assert.deepEqual(keys(makeTest({ title: 'x', annotations: [{ type: 'issue', description: 'PROJ-1' }] })), []);
});

test('reads keys from annotations added at run time', () => {
  const t = makeTest({ title: 'x', results: [{ status: 'passed', annotations: [{ type: 'jira', description: 'PROJ-9' }] }] });
  assert.deepEqual(keys(t), ['PROJ-9']);
});

test('reads keys from tags', () => {
  assert.deepEqual(keys(makeTest({ title: 'x', tags: ['@smoke', '@PROJ-7'] })), ['PROJ-7']);
});

test('reads @KEY and [KEY] tokens from the title and describe blocks', () => {
  assert.deepEqual(keys(makeTest({ title: 'login @PROJ-3' })), ['PROJ-3']);
  assert.deepEqual(keys(makeTest({ title: '[PROJ-4] login' })), ['PROJ-4']);
  assert.deepEqual(keys(makeTest({ title: 'login', describes: ['[AB_C-12] auth'] })), ['AB_C-12']);
});

test('ignores bare keys in titles and keys in the file path', () => {
  assert.deepEqual(keys(makeTest({ title: 'login PROJ-3 works' })), []);
  assert.deepEqual(keys(makeTest({ title: 'login', file: '[PROJ-5]/a.spec.ts' })), []);
  assert.deepEqual(keys(makeTest({ title: 'mail me@PROJ-5x' })), []);
});

test('deduplicates keys found in several places', () => {
  const t = makeTest({ title: '[PROJ-1] a @PROJ-1', tags: ['@PROJ-1'], annotations: [{ type: 'jira', description: 'PROJ-1' }] });
  assert.deepEqual(keys(t), ['PROJ-1']);
});

test('a custom key pattern and annotation type', () => {
  const custom = compileKeyMatchers('QA-\\d+');
  const t = makeTest({ title: '[QA-5] [PROJ-6]', annotations: [{ type: 'ticket', description: 'QA-8' }] });
  assert.deepEqual(issueKeysForTest(t, t.results[0], { matchers: custom, annotationType: 'ticket' }), ['QA-8', 'QA-5']);
  const fromRegExp = compileKeyMatchers(/(?:QA|OPS)-\d+/);
  assert.deepEqual(issueKeysForTest(makeTest({ title: '@OPS-2' }), undefined, { matchers: fromRegExp }), ['OPS-2']);
});

test('resolveConfig: options win over env, env over defaults', () => {
  const env = { JIRA_BASE_URL: 'https://env.example.atlassian.net', JIRA_EMAIL: 'e@example.com', JIRA_API_TOKEN: 't', JIRA_DRY_RUN: '1' };
  const c = resolveConfig({ baseUrl: 'https://opt.example.atlassian.net', apiToken: 'from-option' }, env);
  assert.equal(c.baseUrl, 'https://opt.example.atlassian.net');
  assert.equal(c.apiToken, undefined, 'credentials are never part of the config');
  assert.equal(c.email, undefined);
  assert.equal(c.dryRun, true);
  assert.equal(c.partialIsFail, true);
  assert.equal(c.screenshots, 'all');
  assert.equal(resolveConfig({}, { JIRA_DRY_RUN: 'false' }).dryRun, false);
});

test('resolveConfig picks up the GitHub Actions run URL', () => {
  const c = resolveConfig({}, { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '7' });
  assert.equal(c.runUrl, 'https://github.com/o/r/actions/runs/7');
});

test('resolveConfig rejects an unknown screenshots value', () => {
  assert.throws(() => resolveConfig({ screenshots: 'some' }, {}), /screenshots must be/);
});

test('findTransition matches by transition name, then target status, ignoring case', () => {
  const list = [
    { id: '11', name: 'Start QA', to: { name: 'In QA' } },
    { id: '31', name: 'Passed', to: { name: 'Done' } },
  ];
  assert.equal(findTransition(list, 'passed').id, '31');
  assert.equal(findTransition(list, 'in qa').id, '11');
  assert.equal(findTransition(list, 'Nope'), null);
});

test('checkBaseUrl rejects user info, other schemes and junk, and trims the slash', () => {
  const { checkBaseUrl, isInsecureBaseUrl, redact } = require('../lib/config');
  assert.equal(checkBaseUrl('https://example.atlassian.net/'), 'https://example.atlassian.net');
  assert.throws(() => checkBaseUrl('https://me:secret@example.atlassian.net'), (e) => /user name or password/.test(e.message) && !e.message.includes('secret'));
  assert.throws(() => checkBaseUrl('https://me@example.atlassian.net'), /user name or password/);
  assert.throws(() => checkBaseUrl('ftp://example.com'), /https:\/\//);
  assert.throws(() => checkBaseUrl('not a url secret'), (e) => e.message === 'baseUrl is not a valid URL');
  assert.equal(isInsecureBaseUrl('http://jira.example.com'), true);
  assert.equal(isInsecureBaseUrl('http://localhost:8080'), false);
  assert.equal(isInsecureBaseUrl('https://jira.example.com'), false);
  assert.equal(redact('GET https://u:p@x.example/y', {}), 'GET https://***@x.example/y');
  assert.equal(redact('token abcd1234 here', { JIRA_PAT: 'abcd1234' }), 'token *** here');
});
