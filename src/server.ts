import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { DiffError, type DiffSession, type RowStatus } from './diff.js';
import { GuardError } from './guard.js';
import { InputError } from './sql.js';
import type { TableSource } from './table.js';

export type App = { kind: 'view'; table: TableSource } | { kind: 'diff'; diff: DiffSession };

export interface ServerHandle {
  url: string;
  port: number;
  token: string;
  server: Server;
  close(): Promise<void>;
}

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url));

const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/grid.js': { file: 'grid.js', type: 'text/javascript; charset=utf-8' },
  '/core.js': { file: 'core.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// DuckDB errors caused by what the user typed (unknown column, bad literal).
const USER_DB_ERROR = /^(Binder|Parser|Conversion|Invalid Input|Permission|Out of Range) Error/;

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...extra,
  });
  res.end(text);
}

function intParam(q: URLSearchParams, name: string, fallback: number): number {
  const raw = q.get(name);
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `invalid ${name}: ${raw}`);
  return n;
}

function optionalInt(q: URLSearchParams, name: string): number | undefined {
  return q.get(name) === null || q.get(name) === '' ? undefined : intParam(q, name, 0);
}

export function tokenMatches(expected: string, given: string | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Only accept Host headers naming the loopback address we bound (DNS rebinding defense). */
export function hostAllowed(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

async function api(app: App, path: string, q: URLSearchParams): Promise<unknown> {
  if (path === '/api/meta') {
    if (app.kind === 'view') {
      const t = app.table;
      return { mode: 'view', file: t.absPath, format: t.format, columns: await t.columns(), rows: await t.count() };
    }
    return { mode: 'diff', summary: app.diff.summary };
  }
  if (app.kind === 'view') {
    const t = app.table;
    const where = q.get('where') ?? undefined;
    switch (path) {
      case '/api/rows': {
        const sortCol = q.get('sort');
        const sort = sortCol ? { column: sortCol, desc: q.get('desc') === '1' } : undefined;
        return { rows: await t.rows({ offset: intParam(q, 'offset', 0), limit: intParam(q, 'limit', 100), sort, where }) };
      }
      case '/api/count':
        return { rows: await t.count(where) };
      case '/api/stats':
        return { stats: await t.stats() };
    }
  } else {
    const d = app.diff;
    const status = (q.get('status') ?? 'all') as RowStatus | 'all';
    const column = optionalInt(q, 'column');
    switch (path) {
      case '/api/diff/rows':
        return { rows: await d.rows({ offset: intParam(q, 'offset', 0), limit: intParam(q, 'limit', 100), status, column }) };
      case '/api/diff/count':
        return { rows: await d.total({ status, column }) };
    }
  }
  throw new HttpError(404, `no such endpoint: ${path}`);
}

async function handle(app: App, token: string, port: number, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!hostAllowed(req.headers.host, port)) {
    send(res, 403, { error: 'host not allowed' });
    return;
  }
  if (req.method !== 'GET') {
    send(res, 405, { error: 'method not allowed' });
    return;
  }
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  const asset = STATIC[url.pathname];
  if (asset) {
    const body = await readFile(WEB_DIR + asset.file);
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset.type, 'Content-Length': body.length });
    res.end(body);
    return;
  }
  if (!url.pathname.startsWith('/api/')) {
    send(res, 404, { error: 'not found' });
    return;
  }
  const given = req.headers['x-gridgpu-token'];
  if (!tokenMatches(token, Array.isArray(given) ? given[0] : given)) {
    send(res, 401, { error: 'missing or wrong token; open the URL printed by the CLI' });
    return;
  }
  const started = performance.now();
  try {
    const body = await api(app, url.pathname, url.searchParams);
    const ms = performance.now() - started;
    send(res, 200, body, { 'Server-Timing': `db;dur=${ms.toFixed(1)}` });
  } catch (err) {
    const e = err as Error;
    if (e instanceof HttpError) send(res, e.status, { error: e.message });
    else if (e instanceof GuardError || e instanceof DiffError || e instanceof InputError || USER_DB_ERROR.test(e.message)) {
      send(res, 400, { error: e.message });
    } else send(res, 500, { error: e.message });
  }
}

export async function startServer(app: App, options: { port?: number; token?: string } = {}): Promise<ServerHandle> {
  const token = options.token ?? randomBytes(18).toString('base64url');
  let port = 0;
  const server = createServer((req, res) => {
    handle(app, token, port, req, res).catch((err: unknown) => {
      if (!res.headersSent) send(res, 500, { error: (err as Error).message });
      else res.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/#t=${token}`,
    port,
    token,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
