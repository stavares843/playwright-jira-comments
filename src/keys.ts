import { messageOf } from './errors';

export const DEFAULT_KEY_PATTERN = /[A-Z][A-Z0-9_]+-\d+/;

interface KeyMatchers {
  exact: RegExp;
  inTitle: RegExp;
  asTag: RegExp;
  ignoreCase: boolean;
  projects: Set<string> | undefined;
}

interface Annotation {
  type: string;
  description?: string;
}

/** The parts of a Playwright TestCase that carry keys. */
export interface KeyedTest {
  title: string;
  titlePath?: () => string[];
  annotations?: Annotation[];
  tags?: string[];
}

/** Positions of unescaped ^ and $ outside a character class. */
function anchorPositions(src: string): number[] {
  const found: number[] = [];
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

/** The pattern is embedded in larger expressions, so outer anchors go and inner ones are an error. */
function keySource(pattern: unknown): { src: string; flags: string } {
  let src: string;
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
    new RegExp(src, flags);
  } catch (err: unknown) {
    throw new Error(`keyPattern is not a valid regular expression: ${messageOf(err)}`);
  }
  return { src, flags };
}

function normaliseProjects(projects: unknown): Set<string> | undefined {
  if (projects === undefined || projects === null) return undefined;
  if (!Array.isArray(projects) || !projects.every((p) => typeof p === 'string' && p.trim())) {
    throw new Error('projects must be an array of project keys, such as [\'PROJ\']');
  }
  return new Set((projects as string[]).map((p) => p.trim().toUpperCase()));
}

/** Matchers for a whole annotation token, "@KEY" or "[KEY, ...]" in a title, and a "@KEY" tag. */
export function compileKeyMatchers(pattern?: unknown, { projects }: { projects?: unknown } = {}): KeyMatchers {
  const { src, flags } = keySource(pattern);
  return {
    exact: new RegExp(`^(?:${src})$`, flags),
    inTitle: new RegExp(`@(${src})(?![A-Za-z0-9])|\\[([^\\[\\]\\n]+)\\]`, `g${flags}`),
    asTag: new RegExp(`^@(${src})$`, flags),
    ignoreCase: flags.includes('i'),
    projects: normaliseProjects(projects),
  };
}

/** The keys in a title: @KEY tokens, and bracket groups that are key lists. */
function keysInTitle(text: string, matchers: KeyMatchers): string[] {
  const found: string[] = [];
  const regex = matchers.inTitle;
  regex.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    if (m[1]) found.push(m[1]);
    else if (m[2]) found.push(...(keysInDescription(m[2], matchers) || []));
    if (m[0] === '') regex.lastIndex++;
  }
  return found;
}

/** Describe and test titles; root, project and file are not authored and could hold a key by accident. */
export function authoredTitles(test: { title: string; titlePath?: () => string[] }): string[] {
  if (typeof test.titlePath === 'function') {
    const path = test.titlePath();
    if (path.length > 3) return path.slice(3);
  }
  return [test.title];
}

// Between keys: commas, semicolons, pipes or whitespace, or a slash with
// spaces around it (a slash without them is part of a URL).
const SEPARATORS = /\s+\/\s+|[\s,;|]+/;

/** "@PROJ-1", "[PROJ-1]", "PROJ-1." and a /browse/PROJ-1 link all name PROJ-1. */
function keyToken(token: string): string {
  let t = token.replace(/[.,;:]+$/, '');
  const browse = /^https?:\/\/\S*?\/browse\/([^/?#\s]+)\/?(?:[?#]\S*)?$/i.exec(t);
  if (browse) return decodeURIComponentSafe(browse[1]);
  const bracket = /^\[(.+)\]$/.exec(t);
  if (bracket) t = bracket[1];
  if (t.startsWith('@')) t = t.slice(1);
  return t.replace(/[.,;:]+$/, '');
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A description is a key list only if every token is a key: prose can hold "UTF-8". */
function keysInDescription(description: string, matchers: KeyMatchers): string[] | undefined {
  const tokens = String(description).split(SEPARATORS).filter(Boolean).map(keyToken);
  if (!tokens.length || !tokens.every((t) => matchers.exact.test(t))) return undefined;
  return tokens;
}

/** Every issue key a test and its result are linked to, first seen first. */
export function issueKeysForTest(
  test: KeyedTest,
  result: { annotations?: Annotation[] } | undefined,
  options: { matchers: KeyMatchers; annotationType?: string; onIgnoredAnnotation?: (description: string) => void },
): string[] {
  const { matchers, annotationType = 'jira', onIgnoredAnnotation } = options;
  const found: string[] = [];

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

  for (const title of authoredTitles(test)) found.push(...keysInTitle(title, matchers));

  const keys = new Set<string>();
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
