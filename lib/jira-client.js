'use strict';

const { redact } = require('./config');

class JiraError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'JiraError';
    this.status = status;
    this.body = body;
  }
}

/**
 * A small Jira REST API v2 client: only the calls this reporter needs.
 * Uses the global fetch, FormData and Blob (Node 18+).
 */
class JiraClient {
  /**
   * credentials is { type: 'basic', email, apiToken } or { type: 'bearer', token },
   * as returned by resolveCredentials().
   */
  constructor({ baseUrl, credentials, requestTimeout = 30_000 }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.requestTimeout = requestTimeout;
    if (credentials && credentials.type === 'basic' && credentials.email && credentials.apiToken) {
      this.authorization = `Basic ${Buffer.from(`${credentials.email}:${credentials.apiToken}`).toString('base64')}`;
    } else if (credentials && credentials.type === 'bearer' && credentials.token) {
      this.authorization = `Bearer ${credentials.token}`;
    } else {
      throw new Error('no Jira credentials: set JIRA_EMAIL and JIRA_API_TOKEN (Cloud) or JIRA_PAT (Server/Data Center)');
    }
  }

  async request(method, path, { json, body, headers = {} } = {}) {
    const url = `${this.baseUrl}${path}`;
    const init = {
      method,
      headers: { Accept: 'application/json', Authorization: this.authorization, ...headers },
      signal: AbortSignal.timeout(this.requestTimeout),
    };
    if (json !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(json);
    } else if (body !== undefined) {
      init.body = body;
    }

    let res;
    try {
      res = await fetch(url, init);
    } catch (err) {
      const reason = err && err.cause ? `${err.message} (${err.cause.code || err.cause.message})` : String(err && err.message);
      throw new JiraError(`${method} ${path} failed: ${redact(reason)}`);
    }

    const text = await res.text();
    let data = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // not JSON; keep the text for the error message
    }
    if (!res.ok) {
      const detail = data && typeof data === 'object'
        ? [...(data.errorMessages || []), ...Object.values(data.errors || {})].join('; ')
        : redact(String(text).slice(0, 300));
      throw new JiraError(`${method} ${path} returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`, { status: res.status, body: data });
    }
    return data;
  }

  issuePath(key, suffix) {
    return `/rest/api/2/issue/${encodeURIComponent(key)}/${suffix}`;
  }

  /** Upload one file. Returns Jira's attachment records. */
  addAttachment(key, { filename, contentType, data }) {
    const form = new FormData();
    form.append('file', new Blob([data], { type: contentType || 'application/octet-stream' }), filename);
    return this.request('POST', this.issuePath(key, 'attachments'), {
      body: form,
      headers: { 'X-Atlassian-Token': 'no-check' },
    });
  }

  addComment(key, body) {
    return this.request('POST', this.issuePath(key, 'comment'), { json: { body } });
  }

  async getTransitions(key) {
    const data = await this.request('GET', this.issuePath(key, 'transitions'));
    return (data && data.transitions) || [];
  }

  doTransition(key, id) {
    return this.request('POST', this.issuePath(key, 'transitions'), { json: { transition: { id: String(id) } } });
  }

  /** assignee is { accountId } on Cloud or { name } on Server/Data Center. */
  assign(key, assignee) {
    return this.request('PUT', this.issuePath(key, 'assignee'), { json: assignee });
  }
}

/**
 * Pick the transition to run. A value of digits is an id and is used as is,
 * without a lookup. Anything else is matched, case-insensitively, against the
 * transition's name and then against the name of the status it leads to.
 */
function findTransition(transitions, wanted) {
  const w = String(wanted).trim().toLowerCase();
  return (
    transitions.find((t) => String(t.name).toLowerCase() === w) ||
    transitions.find((t) => t.to && String(t.to.name).toLowerCase() === w) ||
    null
  );
}

module.exports = { JiraClient, JiraError, findTransition };
