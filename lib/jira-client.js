'use strict';

const { redact } = require('./config');

class JiraError extends Error {
  /**
   * noAnswer: the call got no HTTP answer at all (a network error or a
   * timeout), as opposed to an error answer from Jira.
   */
  constructor(message, { status, body, notSent, noAnswer } = {}) {
    super(message);
    this.name = 'JiraError';
    this.status = status;
    this.body = body;
    this.notSent = Boolean(notSent);
    this.noAnswer = Boolean(noAnswer);
  }
}

/**
 * A small Jira REST API v2 client: only the calls this reporter needs.
 * Uses the global fetch, FormData and Blob.
 *
 * A 429 (rate limited) or 5xx answer is retried, up to maxAttempts tries in
 * all, waiting as long as Retry-After asks (seconds or an HTTP date) or else
 * an exponential backoff from retryBaseDelay. The waits for one call add up
 * to at most maxRetryWait, and never run past the deadline; a Retry-After
 * longer than that is not waited for. Other 4xx answers are never retried.
 *
 * It has a circuit breaker: after the first network error or timeout, or a
 * 429 or 5xx answer that is still there after the retries, every later call
 * fails at once without touching the network, so a Jira that is down or
 * hanging costs one request timeout, not one per call. Any other 4xx answer
 * (a wrong key, a missing permission) is about that one call and does not
 * stop the others. A call made with { breaker: false } (screenshot uploads)
 * never opens it: an upload can fail for reasons of its own (its size, a proxy
 * limit on request bodies), so its failure goes back to the caller, and the
 * comment that follows, which does count, finds out whether Jira is down.
 * Reaching the deadline stops every call either way.
 *
 * deadline, when set, is a Date.now() value after which no call is started
 * and any call in flight is aborted.
 */
class JiraClient {
  /**
   * credentials is { type: 'basic', email, apiToken } or { type: 'bearer', token },
   * as returned by resolveCredentials().
   */
  constructor({
    baseUrl, credentials, requestTimeout = 30_000, deadline,
    maxAttempts = 3, maxRetryWait = 30_000, retryBaseDelay = 1000,
  }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.requestTimeout = requestTimeout;
    this.deadline = deadline;
    this.maxAttempts = Math.max(1, Math.floor(maxAttempts));
    this.maxRetryWait = maxRetryWait;
    this.retryBaseDelay = retryBaseDelay;
    this.stopped = undefined;
    // The longest Jira has taken to answer one request so far, in ms. Used to
    // estimate how long the calls still to make will take.
    this.slowest = 0;
    if (credentials && credentials.type === 'basic' && credentials.email && credentials.apiToken) {
      this.authorization = `Basic ${Buffer.from(`${credentials.email}:${credentials.apiToken}`).toString('base64')}`;
    } else if (credentials && credentials.type === 'bearer' && credentials.token) {
      this.authorization = `Bearer ${credentials.token}`;
    } else {
      throw new Error('no Jira credentials: set JIRA_EMAIL and JIRA_API_TOKEN (Cloud) or JIRA_PAT (Server/Data Center)');
    }
  }

  /** Milliseconds left before the deadline (totalTimeout), or Infinity. */
  timeLeft() {
    return this.deadline === undefined ? Infinity : this.deadline - Date.now();
  }

  /** Open the circuit: no further calls are made. */
  stop(reason) {
    if (!this.stopped) this.stopped = reason;
  }

  /**
   * Send one call, retrying a 429 or 5xx answer. Returns the parsed body.
   * breaker: false keeps a failure of this call from opening the circuit
   * breaker.
   */
  async request(method, path, options = {}) {
    const { breaker = true } = options;
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
      const outcome = await this.send(method, path, options);
      if (!outcome.error) return outcome.data;
      const { error, retryAfter } = outcome;
      const retryable = error.status === 429 || error.status >= 500;
      if (!retryable) throw error;

      let wait = retryAfter !== undefined ? retryAfter : this.retryBaseDelay * 2 ** (attempt - 1);
      const remaining = this.deadline === undefined ? Infinity : this.deadline - Date.now();
      const giveUp = attempt >= this.maxAttempts
        ? `after ${attempt} attempt${attempt === 1 ? '' : 's'}`
        : waited + wait > this.maxRetryWait
          ? `a retry would wait ${wait}ms, over maxRetryWait (${this.maxRetryWait}ms)`
          : wait >= remaining
            ? 'a retry would run past totalTimeout'
            : undefined;
      if (giveUp) {
        if (breaker) this.stop(`${method} ${path}: HTTP ${error.status}`);
        if (attempt > 1 || this.maxAttempts > 1) error.message += ` (gave up ${giveUp})`;
        throw error;
      }
      wait = Math.max(0, wait);
      waited += wait;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  /**
   * One HTTP call. Returns { data } on success, or { error, retryAfter } for
   * an HTTP error answer; throws on a network error or timeout.
   */
  async send(method, path, { json, body, headers = {}, breaker = true } = {}) {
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
    const started = Date.now();
    try {
      res = await fetch(url, init);
      text = await res.text();
      this.slowest = Math.max(this.slowest, Date.now() - started);
    } catch (err) {
      let reason;
      if (controller.signal.aborted) {
        reason = byDeadline ? 'totalTimeout reached' : `no answer within requestTimeout (${this.requestTimeout}ms)`;
      } else {
        reason = err && err.cause ? `${err.message} (${err.cause.code || err.cause.message})` : String(err && err.message);
      }
      reason = redact(reason);
      if (byDeadline && controller.signal.aborted) this.stop('totalTimeout reached');
      else if (breaker) this.stop(`${method} ${path}: ${reason}`);
      throw new JiraError(`${method} ${path} failed: ${reason}`, { noAnswer: true });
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
      return {
        error: new JiraError(message, { status: res.status, body: data }),
        retryAfter: parseRetryAfter(res.headers.get('retry-after')),
      };
    }
    return { data };
  }

  issuePath(key, suffix) {
    return `/rest/api/2/issue/${encodeURIComponent(key)}/${suffix}`;
  }

  /**
   * Upload one file. Returns Jira's attachment records. A failed upload never
   * opens the circuit breaker; the comment that follows it decides.
   */
  addAttachment(key, { filename, contentType, data }) {
    const form = new FormData();
    form.append('file', new Blob([data], { type: contentType || 'application/octet-stream' }), filename);
    return this.request('POST', this.issuePath(key, 'attachments'), {
      body: form,
      headers: { 'X-Atlassian-Token': 'no-check' },
      breaker: false,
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

  /** The issue's attachments, as [{ id, filename }]. */
  async getAttachments(key) {
    const data = await this.request('GET', `/rest/api/2/issue/${encodeURIComponent(key)}?fields=attachment`);
    return (data && data.fields && data.fields.attachment) || [];
  }

  deleteAttachment(id) {
    return this.request('DELETE', `/rest/api/2/attachment/${encodeURIComponent(id)}`);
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
 * Milliseconds to wait from a Retry-After header: a number of seconds or an
 * HTTP date. undefined when the header is missing or not understood.
 */
function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined) return undefined;
  const v = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const date = Date.parse(v);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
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

module.exports = { JiraClient, JiraError, findTransition, sameName, parseRetryAfter };
