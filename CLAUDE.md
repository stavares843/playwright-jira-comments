# CLAUDE.md

Playwright reporter that posts one Jira wiki markup comment per linked issue, with a results table, errors and uploaded screenshots.

## Commands

- `npm run build` cleans `dist/` and compiles `src/` with `tsc -p tsconfig.json`. This is also the typecheck.
- `npm test` builds the package, compiles `tests/` into `build-tests/` with `tsconfig.test.json`, then runs `node --test build-tests/*.test.js`.
- The tests use a local mock Jira only, never a real site.
- There is no lint script.

## CI

- `.github/workflows/ci.yml` runs on push to `main` and on pull requests.
- Matrix: Node 20, 22, 24 and 26.
- Steps: `npm install`, `npx playwright install --with-deps chromium`, `npm test`.

## Release

- Published to npm as `playwright-jira-comments` (0.1.0 on 2026-12-08, from her account). No release workflow yet.
- `prepublishOnly` runs `npm test`.

## Rules

- Source is TypeScript in `src/`. Do not edit `dist/` or `build-tests/`.
- Credentials come from environment variables only (`JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_PAT`). Do not add options that take a token: Playwright writes reporter options into report files.
- `src/mask.ts` and `tests/mask-table.test.ts` are shared with stavares843/stale-skips. Change them there first, then copy them here unchanged.
- Keep `engines.node >=20` and the `@playwright/test >=1.42.0` peer range working.
