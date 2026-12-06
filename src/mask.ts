// Kept in sync with playwright-jira-comments, which copies this file and tests/mask-table.test.ts.
import type { Env } from './types';

// The variables that hold credentials. Their values never appear in output.
const SECRET_VARS = ['JIRA_API_TOKEN', 'JIRA_PAT', 'LINEAR_API_KEY', 'GITHUB_TOKEN'];

// Token shapes worth hiding even when they did not come from those variables.
const TOKEN_SHAPES = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|lin_(?:api|oauth)_[A-Za-z0-9]{16,}|ATATT[A-Za-z0-9_=-]{16,})\b/g;

/** Remove anything that looks like a credential from text before it is printed or written. */
export function mask(text: unknown, env: Env = process.env): string {
  let out = String(text);
  out = out.replace(/(\/\/)[^/\s@]+@/g, '$1***@');
  out = out.replace(/\b(Bearer|Basic|token)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2***');
  for (const name of SECRET_VARS) {
    const secret = env[name];
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join('***');
    if (name === 'JIRA_API_TOKEN' && env.JIRA_EMAIL) {
      const basic = Buffer.from(`${env.JIRA_EMAIL}:${secret}`).toString('base64');
      out = out.split(basic).join('***');
    }
  }
  return out.replace(TOKEN_SHAPES, '***');
}
