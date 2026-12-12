import { mkdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { GuardError } from '../src/guard.js';
import { InputError } from '../src/sql.js';
import { clampWindow, MAX_PAGE, TableSource } from '../src/table.js';
import { fixtureDir, type FixtureDir } from './helpers.js';

const SELECT_1000 = `SELECT range AS id, (range % 7) AS grp, CASE WHEN range % 10 = 0 THEN NULL ELSE 'n' || range END AS name,
  range / 4.0 AS val, DATE '2024-01-01' + CAST(range AS INTEGER) AS day FROM range(1000)`;

let fx: FixtureDir;
beforeAll(async () => {
  fx = await fixtureDir();
  await fx.write('t.parquet', SELECT_1000);
  await fx.write('t.csv', SELECT_1000);
  await fx.write('t.json', SELECT_1000);
});
afterAll(() => fx.cleanup());

describe('clampWindow', () => {
  it('clamps negatives, NaN and oversized pages', () => {
    expect(clampWindow(-5, 10)).toEqual({ offset: 0, limit: 10 });
    expect(clampWindow(NaN, NaN)).toEqual({ offset: 0, limit: 0 });
    expect(clampWindow(3.7, 1e9)).toEqual({ offset: 3, limit: MAX_PAGE });
  });
});

describe.each(['t.parquet', 't.csv', 't.json'])('TableSource over %s', (file) => {
  let engine: Engine;
  let t: TableSource;
  beforeAll(async () => {
    engine = await Engine.create();
    t = await TableSource.open(engine, fx.path(file), 'data');
    await engine.lockdown([t.absPath]);
  });
  afterAll(() => engine.close());

  it('reports the schema without the hidden row number', async () => {
    const cols = await t.columns();
    expect(cols.map((c) => c.name)).toEqual(['id', 'grp', 'name', 'val', 'day']);
  });

  it('counts rows, with and without a filter', async () => {
    expect(await t.count()).toBe(1000);
    expect(await t.count('grp = 3')).toBe(143);
    expect(await t.count('name IS NULL')).toBe(100);
  });

  it('returns exact windows in file order', async () => {
    const page = await t.rows({ offset: 990, limit: 50 });
    expect(page).toHaveLength(10);
    expect(page[0]?.[0]).toBe('990');
    expect(page[9]?.[0]).toBe('999');
    expect(page[0]?.[2]).toBeNull(); // 990 % 10 == 0 -> NULL name
    const first = await t.rows({ offset: 0, limit: 3 });
    expect(first.map((r) => r[0])).toEqual(['0', '1', '2']);
  });

  it('pages through a filter without gaps or overlaps', async () => {
    const seen: string[] = [];
    for (let off = 0; off < 200; off += 37) {
      const page = await t.rows({ offset: off, limit: 37, where: 'grp = 3' });
      for (const r of page) seen.push(String(r[0]));
    }
    expect(seen).toHaveLength(143);
    expect(new Set(seen).size).toBe(143);
    expect(seen.every((id) => Number(id) % 7 === 3)).toBe(true);
    expect(seen.slice(0, 3)).toEqual(['3', '10', '17']);
  });

  it('sorts with a stable tiebreaker and NULLs last', async () => {
    const desc = await t.rows({ offset: 0, limit: 3, sort: { column: 'grp', desc: true } });
    expect(desc.map((r) => [r[0], r[1]])).toEqual([
      ['6', '6'],
      ['13', '6'],
      ['20', '6'],
    ]);
    const byName = await t.rows({ offset: 899, limit: 2, sort: { column: 'name', desc: false } });
    expect(byName[0]?.[2]).not.toBeNull();
    expect(byName[1]?.[2]).toBeNull();
  });

  it('rejects unknown sort columns and unsafe filters', async () => {
    await expect(t.rows({ offset: 0, limit: 1, sort: { column: 'nope', desc: false } })).rejects.toThrow(GuardError);
    await expect(t.rows({ offset: 0, limit: 1, where: '1=1; DROP VIEW data' })).rejects.toThrow(GuardError);
    await expect(t.count("id IN (FROM read_text('/etc/hosts'))")).rejects.toThrow(GuardError);
  });

  it('computes column stats', async () => {
    const stats = await t.stats();
    const byName = Object.fromEntries(stats.map((s) => [s.name, s]));
    expect(byName.id).toMatchObject({ nulls: 0, min: '0', max: '999' });
    expect(byName.name?.nulls).toBe(100);
    expect(byName.grp?.min).toBe('0');
    expect(byName.grp?.max).toBe('6');
    // approx_count_distinct is HyperLogLog: allow a few percent of error.
    expect(byName.id?.distinctApprox).toBeGreaterThan(950);
    expect(byName.id?.distinctApprox).toBeLessThan(1050);
    expect(byName.day?.min).toBe('2024-01-01');
  });
});

describe('TableSource.open errors', () => {
  it('reports missing files and directories as input errors', async () => {
    const engine = await Engine.create();
    try {
      await expect(TableSource.open(engine, fx.path('missing.parquet'), 'data')).rejects.toThrow(InputError);
      await expect(TableSource.open(engine, fx.path('missing.parquet'), 'data')).rejects.toThrow(/file not found/);
      mkdirSync(fx.path('dir.parquet'));
      await expect(TableSource.open(engine, fx.path('dir.parquet'), 'data')).rejects.toThrow(/not a regular file/);
    } finally {
      engine.close();
    }
  });
});
