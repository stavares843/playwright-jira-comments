'use strict';

const http = require('node:http');
const net = require('node:net');

/**
 * A local stand-in for the Jira REST API v2. It records every request and
 * answers the handful of endpoints the reporter calls. Nothing leaves the
 * machine.
 *
 * options.transitions: the workflow's transitions; GET .../transitions returns
 *   the ones that do not lead to the issue's current status, and a POST
 *   moves the issue to the transition's target status
 * options.listAll: list every transition, also those into the current status
 *   (a global transition)
 * options.status: the status every issue starts in (default 'In QA')
 * options.fail: { [routeName]: statusCode } to make a route return an error
 *   routeName is one of issue, attachments, comment, transitionsGet, transitionsPost, assignee
 */
async function startMockJira(options = {}) {
  const requests = [];
  const transitions = options.transitions || [
    { id: '11', name: 'Start QA', to: { name: 'In QA' } },
    { id: '31', name: 'Passed QA', to: { name: 'Ready for Release' } },
    { id: '41', name: 'Back to dev', to: { name: 'To Do' } },
  ];
  const fail = options.fail || {};
  const statuses = new Map();
  const statusOf = (key) => statuses.get(key) || options.status || 'In QA';
  let nextId = 10000;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://localhost');
      const m = url.pathname.match(/^\/rest\/api\/2\/issue\/([^/]+)(?:\/(attachments|comment|transitions|assignee))?$/);
      const record = {
        method: req.method,
        path: url.pathname,
        key: m ? decodeURIComponent(m[1]) : undefined,
        headers: req.headers,
        body,
      };
      requests.push(record);

      const send = (status, data) => {
        res.writeHead(status, data === undefined ? {} : { 'Content-Type': 'application/json' });
        res.end(data === undefined ? undefined : JSON.stringify(data));
      };

      if (!m) return send(404, { errorMessages: ['not found'] });
      const key = decodeURIComponent(m[1]);
      const route = m[2] === 'transitions' ? (req.method === 'GET' ? 'transitionsGet' : 'transitionsPost') : (m[2] || 'issue');
      if (fail[route]) return send(fail[route], { errorMessages: [`mock ${route} failure`] });

      switch (route) {
        case 'issue':
          return send(200, { key, fields: { status: { name: statusOf(key) } } });
        case 'attachments': {
          const filename = (body.toString('latin1').match(/filename="([^"]+)"/) || [])[1];
          return send(200, [{ id: String(nextId++), filename }]);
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
        default:
          return send(404, {});
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    statuses,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Split a multipart/form-data body into its parts. */
function parseMultipart(contentType, body) {
  const boundary = (contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/) || []).slice(1).find(Boolean);
  if (!boundary) throw new Error(`no boundary in ${contentType}`);
  const delimiter = Buffer.from(`--${boundary}`);
  const parts = [];
  let start = body.indexOf(delimiter);
  while (start !== -1) {
    const next = body.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break;
    const chunk = body.subarray(start + delimiter.length + 2, next - 2); // skip CRLF after delimiter and before next
    const headerEnd = chunk.indexOf('\r\n\r\n');
    const rawHeaders = chunk.subarray(0, headerEnd).toString('utf8');
    const headers = {};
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

/**
 * A server that accepts connections and reads requests but never answers:
 * what a hung Jira or a proxy black hole looks like to a client.
 */
async function startHangingServer() {
  const sockets = new Set();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('data', () => {});
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    get connections() { return connections; },
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(resolve);
    }),
  };
}

module.exports = { startMockJira, startHangingServer, parseMultipart };
