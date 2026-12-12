import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiffSession } from '../src/diff.js';
import { Engine } from '../src/engine.js';
import { hostAllowed, startServer, tokenMatches, type ServerHandle } from '../src/server.js';
import { TableSource } from '../src/table.js';
import { fixtureDir, type FixtureDir } from './helpers.js';

function rawGet(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('server helpers', () => {
  it('compares tokens exactly', () => {
    expect(tokenMatches('abc', 'abc')).toBe(true);
    expect(tokenMatches('abc', 'abd')).toBe(false);
    expect(tokenMatches('abc', 'ab')).toBe(false);
    expect(tokenMatches('abc', undefined)).toBe(false);
  });
  it('accepts only loopback Host headers with the bound port', () => {
    expect(hostAllowed('127.0.0.1:4000', 4000)).toBe(true);
    expect(hostAllowed('localhost:4000', 4000)).toBe(true);
    expect(hostAllowed('evil.example:4000', 4000)).toBe(false);
    expect(hostAllowed('127.0.0.1:4001', 4000)).toBe(false);
    expect(hostAllowed(undefined, 4000)).toBe(false);
  });
});

describe('view server', () => {
  let fx: FixtureDir;
  let engine: Engine;
  let srv: ServerHandle;
  let base: string;
  const api = async (path: string, token = srv.token): Promise<Response> =>
    fetch(base + path, { headers: { 'X-Keydiff-Token': token } });

  beforeAll(async () => {
    fx = await fixtureDir();
    const file = await fx.write('t.parquet', `SELECT range AS id, range % 5 AS g, 'n' || range AS name FROM range(500)`);
    engine = await Engine.create();
    const table = await TableSource.open(engine, file, 'data');
    await engine.lockdown([table.absPath]);
    srv = await startServer({ kind: 'view', table });
    base = `http://127.0.0.1:${srv.port}`;
  });
  afterAll(async () => {
    await srv.close();
    engine.close();
    fx.cleanup();
  });

  it('prints a loopback URL carrying the token in the hash', () => {
    expect(srv.url).toBe(`http://127.0.0.1:${srv.port}/#t=${srv.token}`);
    expect(srv.token.length).toBeGreaterThanOrEqual(20);
  });

  it('serves the page with a strict CSP and no token needed', async () => {
    const res = await fetch(base + '/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await res.text()).toContain('<script type="module" src="/app.js"></script>');
    expect((await fetch(base + '/core.js')).status).toBe(200);
  });

  it('does not serve arbitrary files', async () => {
    expect((await fetch(base + '/../package.json')).status).toBe(404);
    expect((await fetch(base + '/server.ts')).status).toBe(404);
  });

  it('requires the token for the API', async () => {
    expect((await fetch(base + '/api/meta')).status).toBe(401);
    expect((await api('/api/meta', 'wrong')).status).toBe(401);
  });

  it('rejects foreign Host headers (DNS rebinding)', async () => {
    const r = await rawGet(srv.port, '/api/meta', { Host: 'attacker.example', 'X-Keydiff-Token': srv.token });
    expect(r.status).toBe(403);
  });

  it('rejects non-GET methods', async () => {
    const res = await fetch(base + '/api/meta', { method: 'POST', headers: { 'X-Keydiff-Token': srv.token } });
    expect(res.status).toBe(405);
  });

  it('returns meta, rows, counts and stats', async () => {
    const meta = (await (await api('/api/meta')).json()) as { mode: string; rows: number; columns: unknown[] };
    expect(meta).toMatchObject({ mode: 'view', rows: 500 });
    expect(meta.columns).toHaveLength(3);

    const page = (await (await api('/api/rows?offset=495&limit=10')).json()) as { rows: string[][] };
    expect(page.rows.map((r) => r[0])).toEqual(['495', '496', '497', '498', '499']);

    const sorted = (await (await api('/api/rows?offset=0&limit=2&sort=id&desc=1')).json()) as { rows: string[][] };
    expect(sorted.rows.map((r) => r[0])).toEqual(['499', '498']);

    const filtered = (await (await api(`/api/count?where=${encodeURIComponent('g = 2')}`)).json()) as { rows: number };
    expect(filtered.rows).toBe(100);

    const stats = (await (await api('/api/stats')).json()) as { stats: Array<{ name: string; max: string }> };
    expect(stats.stats.find((s) => s.name === 'id')?.max).toBe('499');
  });

  it('turns bad filters into 400s, not 500s', async () => {
    for (const where of ['1; DROP TABLE x', 'id IN (SELECT 1)', 'nosuchcol = 1', "read_csv('/etc/hosts') IS NULL"]) {
      const res = await api(`/api/rows?where=${encodeURIComponent(where)}`);
      expect(res.status, where).toBe(400);
      expect(((await res.json()) as { error: string }).error.length).toBeGreaterThan(0);
    }
    expect((await api('/api/rows?offset=-1')).status).toBe(400);
    expect((await api('/api/rows?sort=nope')).status).toBe(400);
    expect((await api('/api/nope')).status).toBe(404);
  });
});

describe('diff server', () => {
  let fx: FixtureDir;
  let engine: Engine;
  let srv: ServerHandle;
  const api = async (path: string): Promise<unknown> =>
    (await fetch(`http://127.0.0.1:${srv.port}${path}`, { headers: { 'X-Keydiff-Token': srv.token } })).json();

  beforeAll(async () => {
    fx = await fixtureDir();
    const a = await fx.write('a.parquet', `SELECT range AS id, range % 3 AS v FROM range(100)`);
    const b = await fx.write(
      'b.parquet',
      `SELECT range AS id, CASE WHEN range IN (10, 20) THEN 42 ELSE range % 3 END AS v FROM range(1, 101)`,
    );
    engine = await Engine.create();
    const diff = await DiffSession.run(engine, a, b, ['id']);
    await engine.lockdown([diff.oldSource.absPath, diff.newSource.absPath]);
    srv = await startServer({ kind: 'diff', diff });
  });
  afterAll(async () => {
    await srv.close();
    engine.close();
    fx.cleanup();
  });

  it('serves the summary and filtered windows', async () => {
    const meta = (await api('/api/meta')) as { mode: string; summary: { counts: unknown } };
    expect(meta.mode).toBe('diff');
    expect(meta.summary.counts).toEqual({ added: 1, removed: 1, changed: 2, unchanged: 97 });

    expect(await api('/api/diff/count')).toEqual({ rows: 4 });
    expect(await api('/api/diff/count?status=changed')).toEqual({ rows: 2 });
    expect(await api('/api/diff/count?column=0')).toEqual({ rows: 2 });
    const rows = (await api('/api/diff/rows?status=changed')) as { rows: Array<Array<string | null>> };
    expect(rows.rows.map((r) => r.slice(0, 5))).toEqual([
      ['changed', '1', '10', '1', '42'],
      ['changed', '1', '20', '2', '42'],
    ]);
  });

  it('rejects unknown status and column filters', async () => {
    expect(await api('/api/diff/rows?status=bogus')).toMatchObject({ error: expect.stringMatching(/status/) });
    expect(await api('/api/diff/rows?column=9')).toMatchObject({ error: expect.stringMatching(/column/) });
  });
});
