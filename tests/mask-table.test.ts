// Kept in sync with playwright-jira-comments: the table below is copied there as is, with src/lib/mask.ts.
import test = require('node:test');
import assert = require('node:assert/strict');
import { mask } from '../dist/mask';

const CREDENTIALS = {
  JIRA_EMAIL: 'qa@example.com',
  JIRA_API_TOKEN: 'jira-secret-1',
  JIRA_PAT: 'pat-secret-2',
  LINEAR_API_KEY: 'linear-secret-3',
  GITHUB_TOKEN: 'gh-secret-4',
};
const BASIC = Buffer.from('qa@example.com:jira-secret-1').toString('base64');

/** What mask() must turn each input into, with the environment it reads. */
export const MASK_CASES: { name: string; input: string; env: Record<string, string>; expected: string }[] = [
  { name: 'every credential variable, and the Basic form of the Jira token', input: `a jira-secret-1 b pat-secret-2 c linear-secret-3 d gh-secret-4 e ${BASIC}`, env: CREDENTIALS, expected: 'a *** b *** c *** d *** e ***' },
  { name: 'a Bearer Authorization value', input: 'Authorization: Bearer abcdefgh12345', env: {}, expected: 'Authorization: Bearer ***' },
  { name: 'a Basic Authorization value', input: 'Basic cWFAZXhhbXBsZS5jb206eA==', env: {}, expected: 'Basic ***' },
  { name: 'user info in a URL', input: 'https://user:pw@example.atlassian.net/x', env: {}, expected: 'https://***@example.atlassian.net/x' },
  { name: 'GitHub token shapes', input: `token ghp_${'a'.repeat(36)} and github_pat_${'b'.repeat(40)}`, env: {}, expected: 'token *** and ***' },
  { name: 'Linear and Atlassian token shapes', input: `lin_api_${'c'.repeat(40)} ATATT${'d'.repeat(30)}`, env: {}, expected: '*** ***' },
  { name: 'ordinary text, and a value too short to mask', input: 'PROJ-123 is Done', env: { JIRA_PAT: 'abc' }, expected: 'PROJ-123 is Done' },
];

for (const c of MASK_CASES) {
  test(`mask: ${c.name}`, () => {
    assert.equal(mask(c.input, c.env), c.expected);
  });
}
