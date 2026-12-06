import http = require('node:http');
import net = require('node:net');

export interface MockRecord {
  method: string | undefined;
  path: string;
  query: string;
  key: string | undefined;
  headers: Record<string, string>;
  body: Buffer;
  at: number;
}

export interface MockTransition {
  id: string;
  name: string;
  to?: { name: string };
}

type Route = 'issue' | 'attachments' | 'comment' | 'transitionsGet' | 'transitionsPost' | 'assignee' | 'attachmentDelete';

/**
 * A local Jira REST v2 stand-in that records every request. fail and script give a route
 * error answers; hang keeps routes from answering. Nothing leaves the machine.
 */
export interface MockOptions {
  transitions?: MockTransition[];
  /** List every transition, also those into the current status (a global transition). */
  listAll?: boolean;
  status?: string;
  fail?: Partial<Record<Route, number>>;
  /** Answers given, in order, to a route's first calls before it behaves normally. */
  script?: Partial<Record<Route, { status: number; headers?: Record<string, string> }[]>>;
  delay?: number;
  hang?: Route[];
  attachments?: Record<string, { id: string; filename?: string }[]>;
}

export async function startMockJira(options: MockOptions = {}) {
  const requests: MockRecord[] = [];
  const transitions: MockTransition[] = options.transitions || [
    { id: '11', name: 'Start QA', to: { name: 'In QA' } },
    { id: '31', name: 'Passed QA', to: { name: 'Ready for Release' } },
    { id: '41', name: 'Back to dev', to: { name: 'To Do' } },
  ];
  const fail: Partial<Record<string, number>> = options.fail || {};
  const script: Partial<Record<string, { status: number; headers?: Record<string, string> }[]>> = Object.fromEntries(Object.entries(options.script || {}).map(([k, v]) => [k, [...v]]));
  const attachments = new Map(Object.entries(options.attachments || {}).map(([k, v]) => [k, [...v]]));
  const attachmentsOf = (key: string) => {
    if (!attachments.has(key)) attachments.set(key, []);
    return attachments.get(key)!;
  };
  const statuses = new Map<string, string>();
  const statusOf = (key: string) => statuses.get(key) || options.status || 'In QA';
  let nextId = 10000;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url as string, 'http://localhost');
      const m = url.pathname.match(/^\/rest\/api\/2\/issue\/([^/]+)(?:\/(attachments|comment|transitions|assignee))?$/);
      const del = req.method === 'DELETE' && url.pathname.match(/^\/rest\/api\/2\/attachment\/([^/]+)$/);
      const record: MockRecord = {
        method: req.method,
        path: url.pathname,
        query: url.search,
        key: m ? decodeURIComponent(m[1]) : undefined,
        headers: req.headers as Record<string, string>,
        body,
        at: Date.now(),
      };
      requests.push(record);

      const answer = (status: number, data?: unknown) => {
        res.writeHead(status, data === undefined ? {} : { 'Content-Type': 'application/json' });
        res.end(data === undefined ? undefined : JSON.stringify(data));
      };
      const send = (status: number, data?: unknown) => (options.delay ? setTimeout(answer, options.delay, status, data) : answer(status, data));

      const route: Route | undefined = del ? 'attachmentDelete'
        : !m ? undefined
          : m[2] === 'transitions' ? (req.method === 'GET' ? 'transitionsGet' : 'transitionsPost')
            : (m[2] || 'issue') as Route;
      if (!route) return send(404, { errorMessages: ['not found'] });
      const key = record.key || '';
      if (script[route] && script[route]!.length) {
        const next = script[route]!.shift()!;
        res.writeHead(next.status, { 'Content-Type': 'application/json', ...(next.headers || {}) });
        return res.end(JSON.stringify({ errorMessages: [`mock ${route} answer ${next.status}`] }));
      }
      if ((options.hang || []).includes(route)) return undefined;
      if (fail[route]) return send(fail[route], { errorMessages: [`mock ${route} failure`] });

      switch (route) {
        case 'issue':
          return send(200, { key, fields: { status: { name: statusOf(key) }, attachment: attachmentsOf(key) } });
        case 'attachments': {
          const filename = (body.toString('latin1').match(/filename="([^"]+)"/) || [])[1];
          const record = { id: String(nextId++), filename };
          attachmentsOf(key).push(record);
          return send(200, [record]);
        }
        case 'comment':
          return send(201, { id: String(nextId++), body: JSON.parse(body.toString('utf8')).body });
        case 'transitionsGet':
          return send(200, { transitions: options.listAll ? transitions : transitions.filter((t) => !t.to || t.to.name !== statusOf(key)) });
        case 'transitionsPost': {
          const id = JSON.parse(body.toString('utf8')).transition.id;
          const t = transitions.find((x) => String(x.id) === String(id));
          if (!t || (!options.listAll && t.to && t.to.name === statusOf(key))) {
            return send(400, { errorMessages: [`Transition id '${id}' is not valid for this issue.`] });
          }
          if (t.to) statuses.set(key, t.to.name);
          return send(204);
        }
        case 'assignee':
          return send(204);
        case 'attachmentDelete': {
          const id = del ? decodeURIComponent(del[1]) : '';
          for (const list of attachments.values()) {
            const i = list.findIndex((a) => a.id === id);
            if (i !== -1) {
              list.splice(i, 1);
              return send(204);
            }
          }
          return send(404, { errorMessages: [`The attachment with id '${id}' does not exist`] });
        }
        default:
          return send(404, {});
      }
    });
  });

  return {
    url: await listen(server),
    requests,
    statuses,
    attachments,
    close: () => new Promise<void>((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

export type Mock = Awaited<ReturnType<typeof startMockJira>>;

/** The posted comment's text, from a recorded comment request. */
export function commentBody(record: MockRecord): string {
  return JSON.parse(record.body.toString('utf8')).body;
}

/** Listen on a free loopback port; returns the server's URL. */
export async function listen(server: { listen(port: number, host: string, callback: () => void): unknown; address(): unknown }): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** Split a multipart/form-data body into its parts. */
export interface Part {
  headers: Record<string, string>;
  name: string | undefined;
  filename: string | undefined;
  data: Buffer;
}

export function parseMultipart(contentType: string, body: Buffer): Part[] {
  const boundary = (contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/) || []).slice(1).find(Boolean);
  if (!boundary) throw new Error(`no boundary in ${contentType}`);
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Part[] = [];
  let start = body.indexOf(delimiter);
  while (start !== -1) {
    const next = body.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break;
    const chunk = body.subarray(start + delimiter.length + 2, next - 2); // skip CRLF after delimiter and before next
    const headerEnd = chunk.indexOf('\r\n\r\n');
    const rawHeaders = chunk.subarray(0, headerEnd).toString('utf8');
    const headers: Record<string, string> = {};
    for (const line of rawHeaders.split('\r\n')) {
      const i = line.indexOf(':');
      headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    const disposition = headers['content-disposition'] || '';
    parts.push({
      headers,
      name: (disposition.match(/\bname="([^"]*)"/) || [])[1],
      filename: (disposition.match(/filename="([^"]*)"/) || [])[1],
      data: chunk.subarray(headerEnd + 4),
    });
    start = next;
  }
  return parts;
}

/** A server that reads requests and never answers: a hung Jira or a proxy black hole. */
export async function startHangingServer() {
  const sockets = new Set<net.Socket>();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('data', () => {});
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  return {
    url: await listen(server),
    get connections() { return connections; },
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(resolve);
    }),
  };
}

