# playwright-jira-comments

[![npm](https://img.shields.io/npm/v/playwright-jira-comments)](https://www.npmjs.com/package/playwright-jira-comments)

A Playwright reporter that posts your test results to the Jira issues they
cover: one comment per issue, in Jira wiki markup, with a results table, the
error for each failure and the screenshots shown inline.

![Terminal animation of playwright-jira-comments running](https://raw.githubusercontent.com/stavares843/playwright-jira-comments/main/docs/playwright-jira-comments.gif)

Tag a test with an issue key:

```js
test('applies a discount code', { annotation: { type: 'jira', description: 'PROJ-123' } }, async ({ page }) => {
  // ...
});
```

and at the end of the run PROJ-123 gets this comment:

```
h3. Playwright results
(x) {color:#de350b}*FAIL*{color}: 1 of 2 tests passed, 1 failed, 0 skipped.
Run: 2026-12-06T11:08:06Z, took 1.7s, [CI run|https://github.com/example/shop/actions/runs/123]

||Test||Status||Duration||
|checkout › shows the total|(/) passed|128ms|
|checkout › applies a \{discount\} code|(x) failed|589ms|

h4. (/) checkout › shows the total
!pwjc-3f9a1c0b7e-shows-the-total-mxbqms2f1fcf-1.png|thumbnail!

h4. (x) checkout › applies a \{discount\} code
{{checkout.spec.js:10}}
{code}
Error: expect(locator).toHaveText(expected) failed

Locator:  locator('#d')
Expected: "10% off"
Received: "no discount"
{code}
!pwjc-8d24e6a913-applies-a-discount-code-mxbqms2f1fcf-2.png|thumbnail!
```

Jira renders that as a red FAIL line, a table with tick and cross icons, the
error in a code panel and the screenshots as thumbnails you can click to open.
The two `.png` files are uploaded to the issue as attachments first, so the
image references resolve.

## How it differs from the other Jira reporters

Searching npm for Playwright and Jira finds these, and they solve a different
problem:

| Package | Where results go | What you need |
| --- | --- | --- |
| `playwright-xray` | Xray test executions | The Xray app, test case keys in titles |
| `@xray-app/playwright-junit-reporter` | A JUnit XML file to import into Xray | The Xray app |
| `playwright-zephyr` | Zephyr Scale test cycles | The Zephyr app |
| `@allurereport/plugin-jira` | The Allure Report app inside Jira, through its webhook | Allure 3 and the Allure Report for Jira app |

All of them feed a test management product. This one does not need one. It
writes a plain comment on the plain issue a test is about (a story, a bug, a
task), which is where a reviewer is already looking. The comment is proper
wiki markup (a table, `{code}` blocks, escaped titles), and the screenshots are
uploaded and embedded inline, not linked to a separate report.

## Install

```sh
npm install --save-dev playwright-jira-comments
```


Node 20 or newer, `@playwright/test` 1.42 or newer (the first version with test
tags). The package is written in TypeScript, and its types for the reporter
and its options ship with it.

## Configure

```js
// playwright.config.js
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  use: { screenshot: 'only-on-failure' },
  reporter: [
    ['list'],
    ['playwright-jira-comments', {
      baseUrl: 'https://example.atlassian.net',
      // credentials come from JIRA_EMAIL and JIRA_API_TOKEN (see below)
      transitions: { pass: 'Ready for Release', fail: 'To Do' },
      onlyOnCI: true,
    }],
  ],
});
```

### Credentials

| | Environment variable |
| --- | --- |
| Cloud: account email | `JIRA_EMAIL` |
| Cloud: [API token](https://id.atlassian.com/manage-profile/security/api-tokens) | `JIRA_API_TOKEN` |
| Server / Data Center: personal access token | `JIRA_PAT` |

Credentials are read from the environment only. There are no `email`,
`apiToken` or `personalAccessToken` options: Playwright copies every reporter's
options into the config it hands to other reporters, and the JSON reporter and
the blob reports used by `merge-reports` write that config to disk, so a token
passed as an option ends up in report files that are often uploaded as CI
artifacts. If one of those options is still passed, the reporter prints a
warning and ignores it.

When `JIRA_EMAIL` and `JIRA_API_TOKEN` are both set they are sent as Basic auth,
and `JIRA_PAT` is not used (the reporter prints a note if it is also set).
Otherwise `JIRA_PAT` is sent as `Authorization: Bearer`. If only one of
`JIRA_EMAIL` and `JIRA_API_TOKEN` is set and there is no `JIRA_PAT`, the warning
names the one that is missing.

The Jira URL comes from the `baseUrl` option or `JIRA_BASE_URL`; the option wins.
A URL with a user name or password in it (`https://me:token@...`) is rejected,
and so is an `http://` URL to anything other than this machine, because the
credentials would cross the network unencrypted. `http://` is accepted only for
`localhost`, `*.localhost`, `127.x.x.x` and `[::1]`. A refused URL in the
`baseUrl` option stops the run at startup; one in `JIRA_BASE_URL` is reported as
a warning at the end of the run and nothing is sent. Warnings name the
request path (`POST /rest/api/2/issue/PROJ-1/comment`), not the full URL, and
credentials are masked in anything printed: the values of `JIRA_API_TOKEN` and
`JIRA_PAT`, the base64 `JIRA_EMAIL:JIRA_API_TOKEN` pair, any `Bearer` or `Basic`
header value, any `user:password@` in a URL, and anything shaped like a GitHub,
Linear or Atlassian token (`ghp_...`, `lin_api_...`, `ATATT...`). The same
masking runs over each comment before it is posted (and over a dry run's
`comment.txt`), since error messages and titles come from your tests and a test
can print a secret.

### All options

Options are checked when Playwright loads the reporter, so a typo such as
`screenshots: 'some'` stops the run at startup with a message instead of being
found after the tests.

| Option | Default | What it does |
| --- | --- | --- |
| `keyPattern` | `/[A-Z][A-Z0-9_]+-\d+/` | What an issue key looks like. A RegExp or a string. A RegExp's `i` flag is kept (keys are then upper-cased); a `^` at the start and a `$` at the end are removed, and an anchor anywhere else is an error. |
| `projects` | none | An allow-list of project keys, such as `['PROJ', 'OPS']`. Keys of any other project are ignored. Recommended. |
| `annotationType` | `'jira'` | The annotation type that carries issue keys. |
| `partialIsFail` | `true` | A skipped test makes its issue FAIL. Set `false` to ignore skipped tests. |
| `transitions` | none | `{ pass, fail }`, each a transition id (`'31'`), a transition name or the name of the target status (`'Ready for Release'`). |
| `assignOnFail` | none | Reassign a failing issue: `{ accountId }` on Cloud, `{ name }` on Server/Data Center. |
| `screenshots` | `'all'` | `'all'`, `'failed'` (only from failing tests) or `'none'`. |
| `attachments` | `'append'` | `'append'` keeps every earlier screenshot on the issue. `'replace'` first deletes the screenshots this reporter uploaded in earlier runs for the same tests. See [Screenshots](#screenshots). |
| `imageWidth` | none | Embed images at this width (`!file.png\|width=600!`) instead of as thumbnails. |
| `maxErrorLength` | `3000` | Longer error messages are cut, with a note saying how much. |
| `commentHeader` | `'h3. Playwright results'` | Wiki markup above the summary line. A string, `''` for none, or a function `({ key, verdict, counts }) => string`. Cut to 2,000 characters at a line break. |
| `commentInShards` | `true` | Post comments when running inside one shard (`--shard=1/3`). Set `false` when the reporter also runs in the merge-reports step, so each issue gets one comment. See [Sharding](#sharding). |
| `expectedShards` | none (`JIRA_EXPECTED_SHARDS`) | In the merge-reports step, the number of shard reports that should be merged. When fewer (or more) were merged, issues are not transitioned or reassigned. See [A missing shard report](#a-missing-shard-report). |
| `runUrl` | GitHub Actions run URL | A link to the CI run, shown in the comment. Detected on GitHub Actions. |
| `dryRun` | `false` (`JIRA_DRY_RUN`) | Write the comments to disk and call nothing. |
| `outputDir` | `'jira-dry-run'` | Where a dry run writes. Each issue's folder is emptied before it is written. |
| `onlyOnCI` | `false` | Do nothing unless the `CI` environment variable is set to something other than `false`, `0`, `no` or `off`. |
| `failOnJiraError` | `false` | Mark the Playwright run as failed if anything sent to Jira fails. |
| `requestTimeout` | `30000` | Milliseconds per Jira request. |
| `totalTimeout` | `120000` | Milliseconds for all Jira calls of the run together. After that, nothing more is sent. |
| `maxAttempts` | `3` | Tries per Jira call when Jira answers 429 or 5xx, the first one included. `1` turns retries off. See [Retries](#retries). |
| `maxRetryWait` | `30000` | Milliseconds one call may spend waiting between retries, in total. A `Retry-After` that would go over it is not waited for. |
| `retryBaseDelay` | `1000` | Milliseconds before the first retry when Jira sends no `Retry-After`; doubled for each retry after that. |

## Linking tests to issues

Any of these works, and a test can be linked to several issues:

```js
// an annotation (several keys can share one description: 'PROJ-1, PROJ-2')
test('pays by card', { annotation: { type: 'jira', description: 'PROJ-123' } }, async () => {});

// a tag
test('pays by card', { tag: '@PROJ-123' }, async () => {});

// a token in the title or in a describe block
test('pays by card @PROJ-123', async () => {});
test.describe('[PROJ-123] checkout', () => { /* every test in here */ });
```

A bare `PROJ-123` in a title is not picked up; it needs the `@` or the square
brackets. Square brackets can hold a list, read like an annotation:
`'[PROJ-1, PROJ-2] checkout'`. Annotations added at run time with
`test.info().annotations.push()` count too.

An annotation's description must be a list of keys and nothing else. Keys are
separated by commas, semicolons, pipes, spaces, or a slash with spaces around
it (`'PROJ-1 / PROJ-2'`). A key may be written as `@PROJ-1` or `[PROJ-1]`, may
end in `.`, `,`, `;` or `:`, or may be a link to the issue
(`https://example.atlassian.net/browse/PROJ-1`). A description with any other
word in it (`'see PROJ-1'`, `'checks the SHA-256'`) links nothing and prints a
warning, because prose is full of things shaped like keys.

The default `keyPattern` matches anything shaped like `ABC-123`, and a title
such as `parses [ISO-8601] dates` contains one. Set `projects` to the projects
your tests really link to, and everything else is ignored:

```js
['playwright-jira-comments', { projects: ['PROJ'] }]
```

## PASS and FAIL

An issue is **FAIL** if any of its tests that ran failed, timed out or was
skipped, or if none of them passed. Partial results are a FAIL: three passes and one skip is
not a pass. Set `partialIsFail: false` to judge on passes and failures only.

Playwright's own outcome decides each test, so a test that fails and then
passes on retry counts as passed and is marked "flaky", and a `test.fail()` test
that fails as expected counts as passed. When a test was retried, the comment
shows the error and screenshots of the final attempt, and a test that failed
every attempt is marked "failed (all 3 attempts)". An interrupted attempt is
not evidence, so if the last attempt was interrupted, the comment shows the
failed attempt before it and marks the row "last attempt interrupted".

### Tests that did not run

A test with no completed attempt is counted as "did not run", which is not the
same as skipped. That covers `--list`, the tests left over when
`--max-failures` stops a run, and a test whose only attempt was interrupted.
These tests are listed in the comment and counted in the summary line, but they
never decide the verdict and never cause a transition:

- If no test in the whole run has a result (`--list`, or a shard with nothing
  to do), the reporter sends nothing at all.
- If none of an issue's tests ran, that issue gets no comment.
- If some of an issue's tests ran and some did not, the issue gets a comment
  with the verdict of the tests that ran, a line saying the results are
  incomplete, and no transition or reassignment.

### Interrupted and timed out runs

When the run ends with status `interrupted` (Ctrl+C, a signal) or `timedout`
(the global `timeout` was hit), each issue still gets its comment, so the
results that were gathered are not lost. The comment has a line under the
summary saying the run stopped early, and nothing is transitioned or
reassigned.

## Screenshots

Every image attachment on a test becomes a Jira attachment: the ones Playwright
takes with `screenshot: 'on'` or `'only-on-failure'`, and the ones you add with
`testInfo.attach(name, { body, contentType: 'image/png' })`. Traces, videos and
other files are not uploaded.

Each upload gets a filename built from `pwjc-`, a hash of the test's project,
file and titles, the test title, a run id and a counter
(`pwjc-3f9a1c0b7e-shows-the-total-mxbqms2f1fcf-1.png`). The hash stays the
same from run to run for the same test.

With `attachments: 'append'` (the default), a second run adds new attachments
next to the old ones, and every comment keeps showing its own images.

With `attachments: 'replace'`, before uploading for an issue the reporter
lists the issue's attachments and deletes the ones whose filename starts with
`pwjc-` and the hash of one of that issue's tests, then uploads the new ones.
Attachments added by people, by other tools or for other tests are left alone,
and so are screenshots uploaded by versions of this reporter that did not use
the `pwjc-` prefix. Earlier comments still point at the deleted files, so
their images show as missing; only the newest comment has its screenshots. A
delete that Jira refuses is a warning, and the upload and comment go ahead.
In a dry run, `attachments.json` lists the prefixes that would be deleted.

Uploads go to `POST /rest/api/2/issue/{key}/attachments` as multipart form data
with `X-Atlassian-Token: no-check`. If Jira refuses an upload with a 4xx (a file
over the size limit, for example), the comment is still posted, with a line
saying which screenshot is missing. The same goes for an upload that still
fails with a 429 or 5xx after the [retries](#retries), or that gets no answer:
an upload can fail for reasons of its own (its size, a proxy limit on request
bodies), so it never stops the other Jira calls. After an upload that got no
answer at all, the issue's other screenshots are not tried, the comment says
"(Jira did not answer)" for each of them, and the comment itself finds out
whether Jira is down; see [When Jira is down](#when-jira-is-down).

## Transitions

`transitions: { pass: 'Ready for Release', fail: 'To Do' }` moves the issue
after the comment is posted. For each issue the reporter:

1. reads the issue's current status (`GET /rest/api/2/issue/{key}?fields=status`);
2. stops there if the configured value is the name of that status, because the
   issue is already where it should be (this is what a rerun finds);
3. lists the transitions available from that status
   (`GET /rest/api/2/issue/{key}/transitions`) and picks one: a value made of
   digits is matched against the transition id, anything else against the
   transition name and then the name of the status it leads to, ignoring case
   and surrounding spaces;
4. does nothing if that transition leads to the current status, and otherwise
   posts it.

If nothing matches, the warning names the current status and lists the
transitions that are available. Give the name of the target status (`'To Do'`)
rather than a transition id or transition name if you want reruns to be a
no-op in every workflow: once an issue has moved, the transition that moved it
is usually no longer offered, so only the status name can still be recognised.

Transitions and reassignment are skipped when the results are incomplete; see
[Tests that did not run](#tests-that-did-not-run) and [Sharding](#sharding).

## Dry run

```sh
JIRA_DRY_RUN=1 npx playwright test
```

For each issue, `jira-dry-run/<KEY>/` gets `comment.txt` (the exact markup that
would be posted), `attachments.json` (verdict, counts, each attachment with its
upload filename, source and size, the transition and the reassignment that
would be attempted, and `heldBack`, the reasons they would be skipped) and a copy of each screenshot under its upload name. Nothing is
sent anywhere, and no credentials are needed.

## Sharding

Run this reporter only in the merge step, not in the shards. Each shard sees
only its own tests, so an issue whose tests are spread over several shards
would get one comment per shard, each judged on part of the evidence.

```js
// playwright.config.js: the shards write blob reports
reporter: process.env.CI ? [['blob']] : [['list']],
```

```js
// merge.config.js: used only by merge-reports
module.exports = {
  testDir: 'tests',
  reporter: [['playwright-jira-comments', { transitions: { pass: 'Ready for Release', fail: 'To Do' } }]],
};
```

```sh
npx playwright merge-reports --config merge.config.js ./all-blob-reports
```

If the reporter does run inside a shard (`--shard=1/3`), it still posts its
comments, but it never transitions or reassigns an issue there, and it prints a
note saying so.

Running it in both places (one `playwright.config.js` for the shards and the
merge, say) posts each comment twice: once from the shard that ran the test
and once from the merge step. Set `commentInShards: false` and the reporter
sends nothing from inside a shard, so the merge step's comment is the only
one:

```js
['playwright-jira-comments', { commentInShards: false }]
```

### A missing shard report

If one shard's blob report never reaches the merge step (the job was
cancelled, the artifact upload failed), `merge-reports` merges the others
without complaint, and the tests of the missing shard are simply absent: not
"did not run", just not there. An issue whose tests all ran in the other
shards would then be judged, and transitioned, on part of the evidence.

Set `expectedShards` (or `JIRA_EXPECTED_SHARDS`) in the merge step to the
number of shards:

```js
['playwright-jira-comments', { expectedShards: 3, transitions: { pass: 'Ready for Release', fail: 'To Do' } }]
```

The reporter counts the shard reports from what Playwright passes to every
reporter: in a merged report, each shard's projects are kept as separate
project objects, so each project name appears once per merged report. When
the count is not `expectedShards`, the comments are still posted, with a note
saying how many reports were merged, but no issue is transitioned or
reassigned, and a warning says why. When the count cannot be told (a reporter
API without project suites), it holds back too.

Two limits: a project that a shard's command left out (`--project`) is not
counted for that shard, and the count comes from Playwright's documented
handling of merged projects rather than from a field that states it. As a
second safeguard, have the CI job check the number of blob files before it
merges, for example `test "$(ls all-blob-reports | wc -l)" -eq 3`.

## When Jira is down

The reporter never fails your test run because of Jira. A wrong URL, a network
error, a 401 or a 500 prints a warning that names the issue and the HTTP status
or network error, and the run keeps the result your tests earned.

A 4xx answer is about one call (a wrong issue key, a missing permission), so
the other issues are still reported. A network error, a request that gets no
answer within `requestTimeout`, or a 429 or 5xx answer that is still there
after the [retries](#retries), on any call other than a screenshot upload,
means Jira itself is in trouble, so the reporter stops there: no further calls are made, and one warning lists the issues that
were not reported. `totalTimeout` (two minutes by
default) caps the time spent on Jira for the whole run, so a Jira that accepts
connections but never answers cannot hold up the end of a CI job. Within
it, screenshots are not allowed to use up the time the comments need: before
each upload, the reporter estimates the calls still to make for this issue
and the ones after it (the comment, and the transition and reassignment when
set) at the slowest answer Jira has given so far, and stops uploading when
the time left would not cover them. Each screenshot left out says "(time
limit)" in the comment, and a warning says how many there were.

### Retries

A 429 (rate limited) or 5xx answer is retried, up to `maxAttempts` tries per
call (3 by default). Between tries the reporter waits as long as Jira's
`Retry-After` header asks, in seconds or as an HTTP date; without the header it
waits `retryBaseDelay` (1 second), then twice that, and so on. It gives up
early, without waiting, when the wait would take the call's total waiting past
`maxRetryWait` (30 seconds) or the run past `totalTimeout`. Any other 4xx
(400, 401, 403, 404 and so on) is never retried, and neither is a network error
or a request timeout.

A retried upload or comment can, in rare cases, appear twice: if Jira saved it
and then answered 5xx anyway, the retry saves it again.

If you would rather know loudly, set `failOnJiraError: true` and the run is
marked failed when anything sent to Jira fails.

## Limits

- Titles, file names and notes are escaped for wiki markup: the characters
  with a meaning in markup (`| { } [ ] * _ + ^ ~ ? ! # -`) get a backslash, a
  backslash becomes `&#92;`, and emoticon shortcuts such as `(y)`, `(i)`, `(/)`
  and `:)` are broken with an HTML entity so they do not turn into icons. An
  `http://` or `https://` URL is left as it is, so Jira still links it; it
  ends at a space, `|`, `[`, `]`, `{`, `}` or a backslash, and punctuation
  right after it (`.`, `,`, a `)` it did not open) is not part of it. Error
  messages go inside `{code}` blocks unescaped, except that a `{code` or
  `{noformat` inside them gets a zero-width space so it cannot close the block. These rules were checked
  against Atlassian's wiki markup documentation; they have not been verified
  on a live Jira site, so report anything that renders oddly.
- Comments use the REST API v2 and wiki markup. Jira Cloud still accepts v2,
  and converts the markup for its new editor. Atlassian Document Format (v3) is
  not supported.
- Jira rejects a comment longer than 32,767 characters, so the reporter keeps
  each comment under about 30,000. It renders the comment before uploading
  anything, keeping room for the notes that replace screenshots whose upload
  fails, so the comment posted after the uploads has the same rows. If it is
  too long, the error blocks are cut shorter first; then each test shows only
  its first 5 errors, then its first one, with a line saying how many more
  there are; if that is not enough, rows are left out (passing and skipped
  ones first, then failures, from the end of the list) and replaced by a line
  such as "12 more tests not shown (12 failed) ..., see the CI run". The
  summary line still counts every test, and screenshots of rows left out are
  not uploaded. Titles longer than 300 characters are cut, and so is a
  `commentHeader` longer than 2,000 characters (at a line break, with any
  block it leaves open closed). If even that is too long, the comment is cut
  at a line break, any `{code}`, `{noformat}` or `{panel}` block left open is
  closed, and a note says the comment was cut.
- One comment per issue per run. Results are not merged with earlier comments,
  and old comments are never edited or deleted. Old attachments are deleted
  only with `attachments: 'replace'`, and only this reporter's own.
- When the same Playwright run uses several projects (browsers), each project's
  test is its own row, prefixed with the project name.
- Images larger than your Jira site's attachment limit are rejected by Jira and
  reported as a warning; the comment says which screenshot is missing.

## Contributing

The source is TypeScript in `src/`, compiled to `dist/` by `npm run build`.
`npm test` builds the package, compiles the tests in `tests/` against the
build, and runs them with `node --test`. The tests talk to a local mock Jira
only, never to a real site.

`src/mask.ts` is shared with
[stale-skips](https://github.com/stavares843/stale-skips), along with its
table of cases in `tests/mask-table.test.ts`. Change them there first and copy
them here as is, so the two tools mask the same things.

## License

MIT
