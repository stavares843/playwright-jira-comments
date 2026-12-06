import test = require('node:test');

// A developer's shell or a CI job can set any of these, so every test file starts clean.
const READ_BY_REPORTER = /^(JIRA_|CI$|GITHUB_(SERVER_URL|REPOSITORY|RUN_ID)$)/;

/** Unset the given variables and return a function that puts them back. */
export function clearEnv(names: string[]): () => void {
  const saved = new Map<string, string | undefined>();
  for (const name of names) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** Set variables for one test, restored when it ends. undefined unsets. */
export function setEnv(t: test.TestContext, values: Record<string, string | undefined>): void {
  const saved = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(values)) {
    saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** Clear every variable the reporter reads for the whole file, and restore them after. */
export function isolateEnv(): void {
  let restore: (() => void) | undefined;
  test.before(() => {
    restore = clearEnv(Object.keys(process.env).filter((k) => READ_BY_REPORTER.test(k)));
  });
  test.after(() => restore && restore());
}

