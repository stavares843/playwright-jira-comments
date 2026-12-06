'use strict';

const test = require('node:test');

// Variables the reporter reads. A developer's shell or a CI job can have any of
// them set, so every test file starts from a clean slate.
const READ_BY_REPORTER = /^(JIRA_|CI$|GITHUB_(SERVER_URL|REPOSITORY|RUN_ID)$)/;

/** Unset the given variables and return a function that puts them back. */
function clearEnv(names) {
  const saved = new Map();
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
function setEnv(t, values) {
  const saved = new Map();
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

/**
 * Register a top-level before hook that clears every variable the reporter
 * reads, and an after hook that restores them. Call once at the top of a file.
 */
function isolateEnv() {
  let restore;
  test.before(() => {
    restore = clearEnv(Object.keys(process.env).filter((k) => READ_BY_REPORTER.test(k)));
  });
  test.after(() => restore && restore());
}

module.exports = { isolateEnv, setEnv, clearEnv };
