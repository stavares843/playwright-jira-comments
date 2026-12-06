'use strict';

const DEFAULT_KEY_PATTERN = /[A-Z][A-Z0-9_]+-\d+/;

/**
 * Find the anchors (^ and $) in a pattern source that are outside a character
 * class and not escaped. Returns their positions.
 */
function anchorPositions(src) {
  const found = [];
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '^' || ch === '$') found.push(i);
  }
  return found;
}

/**
 * The source and flags to build matchers from. A leading ^ and a trailing $
 * are removed, because the pattern is embedded in larger expressions; an
 * anchor anywhere else is an error. Of a RegExp's flags, i, u and v are kept.
 */
function keySource(pattern) {
  let src;
  let flags = '';
  if (!pattern) src = DEFAULT_KEY_PATTERN.source;
  else if (pattern instanceof RegExp) {
    src = pattern.source;
    flags = pattern.flags.replace(/[^iuv]/g, '');
  } else if (typeof pattern === 'string') src = pattern;
  else throw new Error('keyPattern must be a RegExp or a string');

  let anchors = anchorPositions(src);
  if (anchors[0] === 0) src = src.slice(1);
  anchors = anchorPositions(src);
  if (anchors.length && anchors[anchors.length - 1] === src.length - 1) src = src.slice(0, -1);
  if (anchorPositions(src).length) {
    throw new Error('keyPattern must not contain ^ or $ except at its very start and end');
  }
  if (!src) throw new Error('keyPattern is empty');
  // Fail here, with a clear message, if the pattern does not compile.
  try {
    new RegExp(src, flags); // eslint-disable-line no-new
  } catch (err) {
    throw new Error(`keyPattern is not a valid regular expression: ${err.message}`);
  }
  return { src, flags };
}

function normaliseProjects(projects) {
  if (projects === undefined || projects === null) return undefined;
  if (!Array.isArray(projects) || !projects.every((p) => typeof p === 'string' && p.trim())) {
    throw new Error('projects must be an array of project keys, such as [\'PROJ\']');
  }
  return new Set(projects.map((p) => p.trim().toUpperCase()));
}

/**
 * Compile the matchers used to find issue keys.
 *
 * - exact: a whole token from an annotation description is a key
 * - inTitle: a key written as "@PROJ-123" or "[PROJ-123]" in a title
 * - asTag: a whole Playwright tag, "@PROJ-123"
 *
 * projects, when given, is an allow-list of project keys; keys of any other
 * project are ignored wherever they are found.
 */
function compileKeyMatchers(pattern, { projects } = {}) {
  const { src, flags } = keySource(pattern);
  return {
    exact: new RegExp(`^(?:${src})$`, flags),
    inTitle: new RegExp(`(?:@(${src})(?![A-Za-z0-9])|\\[(${src})\\])`, `g${flags}`),
    asTag: new RegExp(`^@(${src})$`, flags),
    ignoreCase: flags.includes('i'),
    projects: normaliseProjects(projects),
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
 * Read an annotation description as a list of keys separated by commas or
 * whitespace. Every token must be a whole key; if one is not, the description
 * is not a key list (it is prose, which can contain things like "UTF-8") and
 * gives no keys. Returns undefined in that case.
 */
function keysInDescription(description, matchers) {
  const tokens = String(description).split(/[\s,]+/).filter(Boolean);
  if (!tokens.length || !tokens.every((t) => matchers.exact.test(t))) return undefined;
  return tokens;
}

/**
 * Find every issue key a test is linked to, in first-seen order.
 *
 * @param {object} test a Playwright TestCase
 * @param {object} [result] a Playwright TestResult; its annotations are read too
 * @param {object} options { matchers, annotationType, onIgnoredAnnotation }
 *   onIgnoredAnnotation(description) is called for an annotation of the
 *   right type that is not a list of keys.
 */
function issueKeysForTest(test, result, options) {
  const { matchers, annotationType = 'jira', onIgnoredAnnotation } = options;
  const found = [];

  const annotations = [...(test.annotations || []), ...((result && result.annotations) || [])];
  for (const a of annotations) {
    if (a && a.type === annotationType && a.description) {
      const listed = keysInDescription(a.description, matchers);
      if (listed) found.push(...listed);
      else if (onIgnoredAnnotation) onIgnoredAnnotation(a.description);
    }
  }

  for (const tag of test.tags || []) {
    const m = matchers.asTag.exec(tag);
    if (m) found.push(m[1]);
  }

  for (const title of authoredTitles(test)) found.push(...allMatches(matchers.inTitle, title));

  const keys = new Set();
  for (const raw of found) {
    const key = matchers.ignoreCase ? raw.toUpperCase() : raw;
    if (matchers.projects) {
      const dash = key.lastIndexOf('-');
      if (dash <= 0 || !matchers.projects.has(key.slice(0, dash).toUpperCase())) continue;
    }
    keys.add(key);
  }
  return [...keys];
}

module.exports = {
  DEFAULT_KEY_PATTERN,
  compileKeyMatchers,
  issueKeysForTest,
  authoredTitles,
};
