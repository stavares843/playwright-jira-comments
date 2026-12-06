import { redact } from './config';
import { messageOf } from './errors';
import type { Credentials } from './config';

export class JiraError extends Error {
  declare status: number | undefined;
  /** No HTTP answer at all (network error or timeout), as opposed to an error answer. */
  declare noAnswer: boolean;

  constructor(message: string, { status, noAnswer }: { status?: number; noAnswer?: boolean } = {}) {
    super(message);
    this.name = 'JiraError';
    this.status = status;
    this.noAnswer = Boolean(noAnswer);
  }
}

interface SendOptions {
  json?: unknown;
  /** A request body fetch accepts, such as FormData. */
  body?: unknown;
  headers?: Record<string, string>;
  breaker?: boolean;
}

interface JiraTransition {
  id: string | number;
  name?: string;
  to?: { name?: string };
}

/**
 * The Jira REST v2 calls this reporter needs. 429 and 5xx are retried within maxRetryWait and the deadline.
 * A breaker stops all calls after Jira looks down, so an outage costs one timeout; uploads never trip it.
 */
export class JiraClient {
  declare baseUrl: string;
  declare requestTimeout: number;
  declare deadline: number | undefined;
  declare maxAttempts: number;
  declare maxRetryWait: number;
  declare retryBaseDelay: number;
  declare stopped: string | undefined;
  declare slowest: number;
  declare authorization: string;

  constructor({
    baseUrl, credentials, requestTimeout = 30_000, deadline,
    maxAttempts = 3, maxRetryWait = 30_000, retryBaseDelay = 1000,
  }: {
    baseUrl: string;
    credentials: Credentials;
    requestTimeout?: number;
    deadline?: number;
    maxAttempts?: number;
    maxRetryWait?: number;
    retryBaseDelay?: number;
  }) {
    // checkBaseUrl has already removed any trailing slash.
    this.baseUrl = baseUrl;
    this.requestTimeout = requestTimeout;
    this.deadline = deadline;
    this.maxAttempts = Math.max(1, Math.floor(maxAttempts));
    this.maxRetryWait = maxRetryWait;
    this.retryBaseDelay = retryBaseDelay;
    this.stopped = undefined;
    // The slowest answer so far, to estimate how long the remaining calls take.
    this.slowest = 0;
    this.authorization = credentials.type === 'basic'
      ? `Basic ${Buffer.from(`${credentials.email}:${credentials.apiToken}`).toString('base64')}`
      : `Bearer ${credentials.token}`;
  }

  /** Milliseconds left before the deadline (totalTimeout), or Infinity. */
  timeLeft(): number {
    return this.deadline === undefined ? Infinity : this.deadline - Date.now();
  }

  /** Open the circuit: no further calls are made. */
  stop(reason: string): void {
    if (!this.stopped) this.stopped = reason;
  }

  /** Send one call, retrying a 429 or 5xx answer; returns the parsed body. */
  async request<T = unknown>(method: string, path: string, options: SendOptions = {}): Promise<T> {
    const { breaker = true } = options;
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
      const outcome = await this.send(method, path, options);
      // The parsed JSON of a successful answer, in the shape the caller expects.
      if (!outcome.error) return outcome.data as T;
      const { error, retryAfter } = outcome;
      const retryable = error.status !== undefined && (error.status === 429 || error.status >= 500);
      if (!retryable) throw error;

      let wait = retryAfter !== undefined ? retryAfter : this.retryBaseDelay * 2 ** (attempt - 1);
      const remaining = this.timeLeft();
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

  /** One HTTP call: { data }, or { error, retryAfter } for an error answer; throws when there is no answer. */
  async send(method: string, path: string, { json, body, headers = {}, breaker = true }: SendOptions = {}): Promise<{ data?: unknown; error?: undefined } | { error: JiraError; retryAfter: number | undefined; data?: undefined }> {
    if (this.stopped) {
      throw new JiraError(`${method} ${path} not sent: Jira calls stopped after an earlier problem (${this.stopped})`);
    }
    const remaining = this.timeLeft();
    if (remaining <= 0) {
      this.stop('totalTimeout reached');
      throw new JiraError(`${method} ${path} not sent: totalTimeout reached`);
    }
    const byDeadline = remaining < this.requestTimeout;
    const limit = byDeadline ? remaining : this.requestTimeout;

    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    const init: { method: string; headers: Record<string, string>; signal: AbortSignal; body?: BodyInit } = {
      method,
      headers: { Accept: 'application/json', Authorization: this.authorization, ...headers },
      signal: controller.signal,
    };
    if (json !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(json);
    } else if (body !== undefined) {
      init.body = body as BodyInit;
    }

    let res: Response;
    let text: string;
    const started = Date.now();
    try {
      res = await fetch(url, init);
      text = await res.text();
      this.slowest = Math.max(this.slowest, Date.now() - started);
    } catch (err: unknown) {
      let reason: string;
      if (controller.signal.aborted) {
        reason = byDeadline ? 'totalTimeout reached' : `no answer within requestTimeout (${this.requestTimeout}ms)`;
      } else {
        reason = fetchFailure(err);
      }
      reason = redact(reason);
      if (byDeadline && controller.signal.aborted) this.stop('totalTimeout reached');
      else if (breaker) this.stop(`${method} ${path}: ${reason}`);
      throw new JiraError(`${method} ${path} failed: ${reason}`, { noAnswer: true });
    } finally {
      clearTimeout(timer);
    }

    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // not JSON; keep the text for the error message
    }
    if (!res.ok) {
      const errorBody = data && typeof data === 'object' ? data as { errorMessages?: unknown[]; errors?: Record<string, unknown> } : undefined;
      const detail = errorBody
        ? [...(errorBody.errorMessages || []), ...Object.values(errorBody.errors || {})].join('; ')
        : redact(String(text).slice(0, 300));
      const message = `${method} ${path} returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
      return {
        error: new JiraError(message, { status: res.status }),
        retryAfter: parseRetryAfter(res.headers.get('retry-after')),
      };
    }
    return { data };
  }

  issuePath(key: string, suffix?: string): string {
    return `/rest/api/2/issue/${encodeURIComponent(key)}${suffix ? `/${suffix}` : ''}`;
  }

  /** Upload one file. A failed upload never opens the breaker; the comment after it decides. */
  async addAttachment(key: string, { filename, contentType, data }: { filename: string; contentType?: string; data: Uint8Array | string }): Promise<void> {
    const form = new FormData();
    form.append('file', new Blob([data as BlobPart], { type: contentType || 'application/octet-stream' }), filename);
    await this.request('POST', this.issuePath(key, 'attachments'), {
      body: form,
      headers: { 'X-Atlassian-Token': 'no-check' },
      breaker: false,
    });
  }

  async addComment(key: string, body: string): Promise<void> {
    await this.request('POST', this.issuePath(key, 'comment'), { json: { body } });
  }

  /** The name of the issue's current status. */
  async getStatus(key: string): Promise<string | undefined> {
    const data = await this.request<{ fields?: { status?: { name?: unknown } } } | null>('GET', `${this.issuePath(key)}?fields=status`);
    return data && data.fields && data.fields.status ? String(data.fields.status.name) : undefined;
  }

  /** The issue's attachments, as [{ id, filename }]. */
  async getAttachments(key: string): Promise<{ id: string | number; filename?: string }[]> {
    const data = await this.request<{ fields?: { attachment?: { id: string | number; filename?: string }[] } } | null>('GET', `${this.issuePath(key)}?fields=attachment`);
    return (data && data.fields && data.fields.attachment) || [];
  }

  async deleteAttachment(id: string | number): Promise<void> {
    await this.request('DELETE', `/rest/api/2/attachment/${encodeURIComponent(String(id))}`);
  }

  async getTransitions(key: string): Promise<JiraTransition[]> {
    const data = await this.request<{ transitions?: JiraTransition[] } | null>('GET', this.issuePath(key, 'transitions'));
    return (data && data.transitions) || [];
  }

  async doTransition(key: string, id: string | number): Promise<void> {
    await this.request('POST', this.issuePath(key, 'transitions'), { json: { transition: { id: String(id) } } });
  }

  /** assignee is { accountId } on Cloud or { name } on Server/Data Center. */
  async assign(key: string, assignee: { accountId: string } | { name: string }): Promise<void> {
    await this.request('PUT', this.issuePath(key, 'assignee'), { json: assignee });
  }
}

/** A fetch that got no answer: its message, and the network cause when there is one. */
function fetchFailure(err: unknown): string {
  const cause = err instanceof Error ? err.cause as { code?: string; message?: string } | undefined : undefined;
  return cause ? `${messageOf(err)} (${cause.code || cause.message})` : messageOf(err);
}

/** Milliseconds from a Retry-After of seconds or an HTTP date; undefined when not understood. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined;
  const v = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const date = Date.parse(v);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

export function sameName(a: unknown, b: unknown): boolean {
  return a !== undefined && a !== null && b !== undefined && b !== null
    && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

/** A transition given as digits is an id; anything else is a name. */
export function isTransitionId(wanted: string): boolean {
  return /^\d+$/.test(wanted);
}

/** Digits match the id; anything else the transition name, then the status it leads to. */
export function findTransition(transitions: JiraTransition[], wanted: unknown): JiraTransition | null {
  const w = String(wanted).trim();
  if (isTransitionId(w)) return transitions.find((t) => String(t.id) === w) || null;
  return (
    transitions.find((t) => sameName(t.name, w)) ||
    transitions.find((t) => t.to && sameName(t.to.name, w)) ||
    null
  );
}
