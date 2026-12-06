'use strict';

const { redact } = require('./config');

class JiraError extends Error {
  constructor(message, { status, body, notSent } = {}) {
    super(message);
    this.name = 'JiraError';
    this.status = status;
    this.body = body;
    this.notSent = Boolean(notSent);
  }
}

/**
 * A small Jira REST API v2 client: only the calls this reporter needs.
 * Uses the global fetch, FormData and Blob.
 *
 * It has a circuit breaker: after the first network error, timeout or 5xx
 * answer, every later call fails at once without touching the network, so a
 * Jira that is down or hanging costs one request timeout, not one per call.
 * A 4xx answer (a wrong key, a missing permission) is about that one call and
 * does not stop the others.
 *
 * deadline, when set, is a Date.now() value after which no call is started
 * and any call in flight is aborted.
 */
class JiraClient {
  /**
   * credentials is { type: 'basic', email, apiToken } or { type: 'bearer', token },
   * as returned by resolveCredentials().
   */
  constructor({ baseUrl, credentials, requestTimeout = 30_000, deadline }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.requestTimeout = requestTimeout;
    this.deadline = deadline;
    this.stopped = undefined;
    if (credentials && credentials.type === 'basic' && credentials.email && credentials.apiToken) {
      this.authorization = `Basic ${Buffer.from(`${credentials.email}:${credentials.apiToken}`).toString('base64')}`;
    } else if (credentials && credentials.type === 'bearer' && credentials.token) {
      this.authorization = `Bearer ${credentials.token}`;
    } else {
      throw new Error('no Jira credentials: set JIRA_EMAIL and JIRA_API_TOKEN (Cloud) or JIRA_PAT (Server/Data Center)');
    }
  }

  /** Open the circuit: no further calls are made. */
  stop(reason) {
    if (!this.stopped) this.stopped = reason;
  }

  async request(method, path, { json, body, headers = {} } = {}) {
    if (this.stopped) {
      throw new JiraError(`${method} ${path} not sent: Jira calls stopped after an earlier problem (${this.stopped})`, { notSent: true });
    }
    const remaining = this.deadline === undefined ? Infinity : this.deadline - Date.now();
    if (remaining <= 0) {
      this.stop('totalTimeout reached');
      throw new JiraError(`${method} ${path} not sent: totalTimeout reached`, { notSent: true });
    }
    const byDeadline = remaining < this.requestTimeout;
    const limit = byDeadline ? remaining : this.requestTimeout;

    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    const init = {
      method,
      headers: { Accept: 'application/json', Authorization: this.authorization, ...headers },
      signal: controller.signal,
    };
    if (json !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(json);
    } else if (body !== undefined) {
      init.body = body;
    }

    let res;
    let text;
    try {
      res = await fetch(url, init);
      text = await res.text();
    } catch (err) {
      let reason;
      if (controller.signal.aborted) {
        reason = byDeadline ? 'totalTimeout reached' : `no answer within requestTimeout (${this.requestTimeout}ms)`;
      } else {
        reason = err && err.cause ? `${err.message} (${err.cause.code || err.cause.message})` : String(err && err.message);
      }
      reason = redact(reason);
      this.stop(`${method} ${path}: ${reason}`);
      throw new JiraError(`${method} ${path} failed: ${reason}`);
    } finally {
      clearTimeout(timer);
    }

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
      const message = `${method} ${path} returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
      if (res.status >= 500) this.stop(`${method} ${path}: HTTP ${res.status}`);
      throw new JiraError(message, { status: res.status, body: data });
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

  /** The name of the issue's current status. */
  async getStatus(key) {
    const data = await this.request('GET', `/rest/api/2/issue/${encodeURIComponent(key)}?fields=status`);
    return data && data.fields && data.fields.status ? String(data.fields.status.name) : undefined;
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

function sameName(a, b) {
  return a !== undefined && a !== null && b !== undefined && b !== null
    && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

/**
 * Pick the transition to run. A value of digits is matched against the
 * transition id. Anything else is matched, ignoring case and surrounding
 * spaces, against the transition's name and then against the name of the
 * status it leads to.
 */
function findTransition(transitions, wanted) {
  const w = String(wanted).trim();
  if (/^\d+$/.test(w)) return transitions.find((t) => String(t.id) === w) || null;
  return (
    transitions.find((t) => sameName(t.name, w)) ||
    transitions.find((t) => t.to && sameName(t.to.name, w)) ||
    null
  );
}

module.exports = { JiraClient, JiraError, findTransition, sameName };
