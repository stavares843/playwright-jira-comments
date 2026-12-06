import test = require('node:test');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');

// A developer's shell or a CI job can set any of these, so every test file starts clean.
const READ_BY_REPORTER = /^(JIRA_|CI$|GITHUB_(SERVER_URL|REPOSITORY|RUN_ID)$)/;

function put(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** Set variables, undefined to unset, and return a function that puts the old values back. */
function swapEnv(values: Record<string, string | undefined>): () => void {
  const saved = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) put(name, value);
  return () => {
    for (const [name, value] of saved) put(name, value);
  };
}

function clearEnv(names: string[]): () => void {
  return swapEnv(Object.fromEntries(names.map((name) => [name, undefined])));
}

const restores = new WeakMap<test.TestContext, (() => void)[]>();

/** Set variables for one test, restored when it ends, the last set first. undefined unsets. */
export function setEnv(t: test.TestContext, values: Record<string, string | undefined>): void {
  let stack = restores.get(t);
  if (!stack) {
    const list: (() => void)[] = [];
    restores.set(t, list);
    t.after(() => list.reverse().forEach((restore) => restore()));
    stack = list;
  }
  stack.push(swapEnv(values));
}

/** Clear every variable the reporter reads for the whole file, and restore them after. */
export function isolateEnv(): void {
  let restore: (() => void) | undefined;
  test.before(() => {
    restore = clearEnv(Object.keys(process.env).filter((k) => READ_BY_REPORTER.test(k)));
  });
  test.after(() => restore && restore());
}

/** A temporary folder removed when the test ends. */
export function tmpDirFor(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-jira-comments-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
