'use strict';

const DEFAULT_KEY_PATTERN = /[A-Z][A-Z0-9_]+-\d+/;

function keySource(pattern) {
  if (!pattern) return DEFAULT_KEY_PATTERN.source;
  if (pattern instanceof RegExp) return pattern.source;
  return String(pattern);
}

/**
 * Compile the matchers used to find issue keys.
 *
 * - inText: any key in a free-text value (an annotation description)
 * - inTitle: a key written as "@PROJ-123" or "[PROJ-123]" in a title
 * - asTag: a whole Playwright tag, "@PROJ-123"
 */
function compileKeyMatchers(pattern) {
  const src = keySource(pattern);
  return {
    inText: new RegExp(`(?<![A-Za-z0-9])(${src})(?![A-Za-z0-9])`, 'g'),
    inTitle: new RegExp(`(?:@(${src})(?![A-Za-z0-9])|\\[(${src})\\])`, 'g'),
    asTag: new RegExp(`^@(${src})$`),
  };
}

function allMatches(regex, text) {
  const found = [];
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const key = m.slice(1).find(Boolean);
    if (key) found.push(key);
    if (m[0] === '') regex.lastIndex++;
  }
  return found;
}

/**
 * The titles a test was written with: its describe blocks and its own title.
 * titlePath() is [root, project, file, ...describes, title]; the first three are
 * not written by the author, and the file path could contain a key by accident.
 */
function authoredTitles(test) {
  if (typeof test.titlePath === 'function') {
    const path = test.titlePath();
    if (path.length > 3) return path.slice(3);
  }
  return [test.title];
}

/**
 * Find every issue key a test is linked to, in first-seen order.
 *
 * @param {object} test a Playwright TestCase
 * @param {object} [result] a Playwright TestResult; its annotations are read too
 * @param {object} options { matchers, annotationType }
 */
function issueKeysForTest(test, result, options) {
  const { matchers, annotationType = 'jira' } = options;
  const keys = new Set();

  const annotations = [...(test.annotations || []), ...((result && result.annotations) || [])];
  for (const a of annotations) {
    if (a && a.type === annotationType && a.description) {
      for (const k of allMatches(matchers.inText, a.description)) keys.add(k);
    }
  }

  for (const tag of test.tags || []) {
    const m = matchers.asTag.exec(tag);
    if (m) keys.add(m[1]);
  }

  for (const title of authoredTitles(test)) {
    for (const k of allMatches(matchers.inTitle, title)) keys.add(k);
  }

  return [...keys];
}

module.exports = {
  DEFAULT_KEY_PATTERN,
  compileKeyMatchers,
  issueKeysForTest,
  authoredTitles,
};
