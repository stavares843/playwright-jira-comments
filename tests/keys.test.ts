import test = require('node:test');
import assert = require('node:assert/strict');
import { compileKeyMatchers, issueKeysForTest } from '../dist/keys';
import { resolveConfig, checkBaseUrl } from '../dist/config';
import { mask } from '../dist/mask';
import { findTransition } from '../dist/jira-client';
import { makeTest } from './helpers/fake-playwright';
import type { FakeTest } from './helpers/fake-playwright';
import type { Options } from '../dist/types';
import { isolateEnv } from './helpers/env';


isolateEnv();

const matchers = compileKeyMatchers();
const keys = (t: FakeTest) => issueKeysForTest(t, t.results[0], { matchers });

test('reads keys from a jira annotation, including several in one description', () => {
  assert.deepEqual(keys(makeTest({ title: 'x', annotations: [{ type: 'jira', description: 'PROJ-1' }] })), ['PROJ-1']);
  assert.deepEqual(keys(makeTest({ title: 'x', annotations: [{ type: 'jira', description: 'PROJ-1, PROJ-2' }] })), ['PROJ-1', 'PROJ-2']);
  assert.deepEqual(keys(makeTest({ title: 'x', annotations: [{ type: 'issue', description: 'PROJ-1' }] })), []);
});

test('an annotation accepts @KEY, [KEY], trailing punctuation, /browse/ links and more separators', () => {
  const read = (description: string) => keys(makeTest({ title: 'x', annotations: [{ type: 'jira', description }] }));
  assert.deepEqual(read('@PROJ-1'), ['PROJ-1']);
  assert.deepEqual(read('[PROJ-1]'), ['PROJ-1']);
  assert.deepEqual(read('PROJ-1.'), ['PROJ-1']);
  assert.deepEqual(read('PROJ-1:'), ['PROJ-1']);
  assert.deepEqual(read('PROJ-1; PROJ-2'), ['PROJ-1', 'PROJ-2']);
  assert.deepEqual(read('PROJ-1|PROJ-2'), ['PROJ-1', 'PROJ-2']);
  assert.deepEqual(read('PROJ-1 / PROJ-2'), ['PROJ-1', 'PROJ-2']);
  assert.deepEqual(read('[PROJ-1], @PROJ-2.'), ['PROJ-1', 'PROJ-2']);
  assert.deepEqual(read('https://example.atlassian.net/browse/PROJ-1'), ['PROJ-1']);
  assert.deepEqual(read('https://example.atlassian.net/browse/PROJ-1?focusedId=3#c, PROJ-2'), ['PROJ-1', 'PROJ-2']);
  assert.deepEqual(read('https://jira.example.com/jira/browse/PROJ-7/.'), ['PROJ-7']);
});

test('an annotation that is still prose links nothing', () => {
  const read = (description: string) => keys(makeTest({ title: 'x', annotations: [{ type: 'jira', description }] }));
  assert.deepEqual(read('see PROJ-1'), []);
  assert.deepEqual(read('PROJ-1/PROJ-2'), [], 'a slash without spaces is not a separator');
  assert.deepEqual(read('https://example.atlassian.net/issues/PROJ-1'), [], 'only /browse/ links are keys');
  assert.deepEqual(read('https://example.atlassian.net/browse/see-this'), []);
  assert.deepEqual(read('@'), []);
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

test('a bracket group in a title can list several keys', () => {
  assert.deepEqual(keys(makeTest({ title: '[PROJ-1, PROJ-2] login' })), ['PROJ-1', 'PROJ-2']);
  assert.deepEqual(keys(makeTest({ title: 'login [PROJ-1; PROJ-2 / PROJ-3]' })), ['PROJ-1', 'PROJ-2', 'PROJ-3']);
  assert.deepEqual(keys(makeTest({ title: 'login [PROJ-1 | @PROJ-2] @PROJ-4' })), ['PROJ-1', 'PROJ-2', 'PROJ-4']);
  // A bracket group with anything but keys in it links nothing.
  assert.deepEqual(keys(makeTest({ title: '[see PROJ-1] login' })), []);
  assert.deepEqual(keys(makeTest({ title: '[a] [PROJ-5]' })), ['PROJ-5']);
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
  // A credential option, which the types refuse, is dropped at run time too.
  const c = resolveConfig({ baseUrl: 'https://opt.example.atlassian.net', apiToken: 'from-option' } as Options, env);
  assert.equal(c.baseUrl, 'https://opt.example.atlassian.net');
  assert.equal((c as unknown as Record<string, unknown>).apiToken, undefined, 'credentials are never part of the config');
  assert.equal((c as unknown as Record<string, unknown>).email, undefined);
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
  // @ts-expect-error not a screenshots mode
  assert.throws(() => resolveConfig({ screenshots: 'some' }, {}), /screenshots must be/);
});

test('findTransition matches by transition name, then target status, ignoring case', () => {
  const list = [
    { id: '11', name: 'Start QA', to: { name: 'In QA' } },
    { id: '31', name: 'Passed', to: { name: 'Done' } },
  ];
  assert.equal(findTransition(list, 'passed')!.id, '31');
  assert.equal(findTransition(list, 'in qa')!.id, '11');
  assert.equal(findTransition(list, 'Nope'), null);
});

test('checkBaseUrl rejects user info, other schemes and junk, and trims the slash', () => {
  assert.equal(checkBaseUrl('https://example.atlassian.net/'), 'https://example.atlassian.net');
  assert.throws(() => checkBaseUrl('https://me:secret@example.atlassian.net'), (e) => /user name or password/.test(e.message) && !e.message.includes('secret'));
  assert.throws(() => checkBaseUrl('https://me@example.atlassian.net'), /user name or password/);
  assert.throws(() => checkBaseUrl('ftp://example.com'), /https:\/\//);
  assert.throws(() => checkBaseUrl('not a url secret'), (e) => e.message === 'baseUrl is not a valid URL');
  assert.equal(mask('GET https://u:p@x.example/y', {}), 'GET https://***@x.example/y');
  assert.equal(mask('token abcd1234 here', { JIRA_PAT: 'abcd1234' }), 'token *** here');
});

test('checkBaseUrl refuses http:// to another machine and allows it to this one', () => {
  for (const url of ['http://jira.example.com', 'http://192.0.2.1:8080', 'http://localhost.example.com', 'http://[::2]']) {
    assert.throws(() => checkBaseUrl(url), /must use https:\/\//, url);
  }
  for (const url of ['http://localhost:8080', 'http://LOCALHOST', 'http://127.0.0.1:9', 'http://127.1.2.3', 'http://[::1]:8080', 'http://jira.localhost']) {
    assert.equal(checkBaseUrl(url), url, url);
  }
  assert.equal(checkBaseUrl('https://jira.example.com'), 'https://jira.example.com');
});

test('an annotation description is a list of whole keys, or gives none', () => {
  const ignored: string[] = [];
  const k = (description: string) => {
    const t = makeTest({ title: 'x', annotations: [{ type: 'jira', description }] });
    return issueKeysForTest(t, t.results[0], { matchers, onIgnoredAnnotation: (d) => ignored.push(d) });
  };
  assert.deepEqual(k('PROJ-1 PROJ-2,PROJ-3 ,  PROJ-4'), ['PROJ-1', 'PROJ-2', 'PROJ-3', 'PROJ-4']);
  assert.deepEqual(k('Reads files as UTF-8 and checks the SHA-256'), []);
  assert.deepEqual(k('see PROJ-1'), [], 'prose around a key is not a key list');
  assert.deepEqual(k('PROJ-1x'), []);
  assert.deepEqual(ignored, ['Reads files as UTF-8 and checks the SHA-256', 'see PROJ-1', 'PROJ-1x']);
});

test('projects restricts keys to an allow-list, wherever they are found', () => {
  const only = compileKeyMatchers(undefined, { projects: ['proj'] });
  const t = makeTest({
    title: 'parses [ISO-8601] dates @PROJ-1',
    tags: ['@SHA-256', '@PROJ-2'],
    annotations: [{ type: 'jira', description: 'UTF-8, PROJ-3' }],
  });
  assert.deepEqual(issueKeysForTest(t, t.results[0], { matchers: only }), ['PROJ-3', 'PROJ-2', 'PROJ-1']);
  assert.deepEqual(keys(makeTest({ title: 'parses [ISO-8601] dates' })), ['ISO-8601'], 'without projects it matches, hence the option');
  assert.throws(() => compileKeyMatchers(undefined, { projects: 'PROJ' }), /projects must be an array/);
});

test('a RegExp keyPattern keeps its i flag, and keys come out upper case', () => {
  const ci = compileKeyMatchers(/proj-\d+/i);
  const t = makeTest({ title: '[proj-5] and @Proj-6', tags: ['@PROJ-7'], annotations: [{ type: 'jira', description: 'pRoJ-8' }] });
  assert.deepEqual(issueKeysForTest(t, t.results[0], { matchers: ci }), ['PROJ-8', 'PROJ-7', 'PROJ-5', 'PROJ-6']);
  assert.deepEqual(issueKeysForTest(makeTest({ title: '[proj-5]' }), undefined, { matchers: compileKeyMatchers(/PROJ-\d+/) }), []);
});

test('anchors at the ends of a keyPattern are stripped; anchors inside are rejected', () => {
  const anchored = compileKeyMatchers('^QA-\\d+$');
  assert.deepEqual(issueKeysForTest(makeTest({ title: 'x [QA-5]' }), undefined, { matchers: anchored }), ['QA-5']);
  const fromRegExp = compileKeyMatchers(/^QA-\d+$/);
  assert.deepEqual(issueKeysForTest(makeTest({ title: 'x @QA-6' }), undefined, { matchers: fromRegExp }), ['QA-6']);
  assert.deepEqual(issueKeysForTest(makeTest({ title: 'x @QA-6' }), undefined, { matchers: compileKeyMatchers('QA-[^x]\\$?\\d*') }), ['QA-6'], 'a ^ in a class and an escaped $ are not anchors');
  assert.throws(() => compileKeyMatchers('^QA-\\d+|^OPS-\\d+$'), /must not contain \^ or \$/);
  assert.throws(() => compileKeyMatchers('QA-('), /not a valid regular expression/);
});
