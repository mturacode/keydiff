import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { compareSchemas, DiffError, DiffSession } from '../src/diff.js';
import { Engine } from '../src/engine.js';
import { fixtureDir, type FixtureDir } from './helpers.js';

let fx: FixtureDir;
let engine: Engine | null = null;
beforeAll(async () => {
  fx = await fixtureDir();
});
afterAll(() => fx.cleanup());
afterEach(() => {
  engine?.close();
  engine = null;
});

async function diff(oldSql: string, newSql: string, keys: string[], ext = 'parquet'): Promise<DiffSession> {
  const tag = Math.random().toString(36).slice(2);
  const o = await fx.write(`old-${tag}.${ext}`, oldSql);
  const n = await fx.write(`new-${tag}.${ext}`, newSql);
  engine = await Engine.create();
  const d = await DiffSession.run(engine, o, n, keys);
  await engine.lockdown([o, n]);
  return d;
}

/** V("(1, 'a') t(id, s)") -> SELECT * FROM (VALUES (1, 'a')) t(id, s) */
const V = (spec: string): string => {
  const at = spec.lastIndexOf(' t(');
  return `SELECT * FROM (VALUES ${spec.slice(0, at)})${spec.slice(at)}`;
};

describe('compareSchemas', () => {
  it('splits columns into keys, compared, added, removed and retyped', () => {
    const s = compareSchemas(
      [
        { name: 'id', type: 'BIGINT' },
        { name: 'a', type: 'INTEGER' },
        { name: 'gone', type: 'VARCHAR' },
      ],
      [
        { name: 'id', type: 'BIGINT' },
        { name: 'a', type: 'DOUBLE' },
        { name: 'fresh', type: 'DATE' },
      ],
      ['id'],
    );
    expect(s.keys).toEqual([{ name: 'id', oldType: 'BIGINT', newType: 'BIGINT', retyped: false }]);
    expect(s.compared).toEqual([{ name: 'a', oldType: 'INTEGER', newType: 'DOUBLE', retyped: true }]);
    expect(s.removedColumns).toEqual([{ name: 'gone', type: 'VARCHAR' }]);
    expect(s.addedColumns).toEqual([{ name: 'fresh', type: 'DATE' }]);
  });

  it('fails clearly when a key column is missing', () => {
    expect(() => compareSchemas([{ name: 'x', type: 'INTEGER' }], [{ name: 'id', type: 'INTEGER' }], ['id'])).toThrow(
      /key column "id" is missing in the old file/,
    );
  });
});

describe('DiffSession classification', () => {
  it('classifies added, removed, changed and unchanged rows', async () => {
    const d = await diff(
      V("(1, 'a', 10), (2, 'b', 20), (3, 'c', 30), (4, 'd', 40) t(id, name, v)"),
      V("(1, 'a', 10), (2, 'B', 20), (3, 'c', 31), (5, 'e', 50) t(id, name, v)"),
      ['id'],
    );
    expect(d.summary.counts).toEqual({ added: 1, removed: 1, changed: 2, unchanged: 1 });
    expect(d.summary.columnChanges).toEqual([
      { name: 'name', changed: 1 },
      { name: 'v', changed: 1 },
    ]);
    expect(d.summary.hasDifferences).toBe(true);
    const rows = await d.rows({ offset: 0, limit: 100 });
    // Layout: status, mask, k0, o0, n0, o1, n1 ; ordered by key.
    expect(rows).toEqual([
      ['changed', '10', '2', 'b', 'B', '20', '20'],
      ['changed', '01', '3', 'c', 'c', '30', '31'],
      ['removed', null, '4', 'd', null, '40', null],
      ['added', null, '5', null, 'e', null, '50'],
    ]);
  });

  it('treats NULL = NULL as unchanged and NULL vs value as changed', async () => {
    const d = await diff(
      V("(1, NULL::VARCHAR), (2, NULL), (3, 'x'), (4, 'y') t(id, s)"),
      V("(1, NULL::VARCHAR), (2, 'now'), (3, NULL), (4, 'y') t(id, s)"),
      ['id'],
    );
    expect(d.summary.counts).toEqual({ added: 0, removed: 0, changed: 2, unchanged: 2 });
    const rows = await d.rows({ offset: 0, limit: 10 });
    expect(rows.map((r) => r[2])).toEqual(['2', '3']);
  });

  it('matches NULL keys to each other instead of reporting add+remove', async () => {
    const d = await diff(V("(NULL::INTEGER, 'a'), (1, 'b') t(id, s)"), V("(NULL::INTEGER, 'a'), (1, 'c') t(id, s)"), ['id']);
    expect(d.summary.counts).toEqual({ added: 0, removed: 0, changed: 1, unchanged: 1 });
  });

  it('supports composite keys', async () => {
    const d = await diff(
      V("(1, 'x', 1), (1, 'y', 2), (2, 'x', 3) t(a, b, v)"),
      V("(1, 'x', 1), (1, 'y', 9), (2, 'y', 3) t(a, b, v)"),
      ['a', 'b'],
    );
    expect(d.summary.counts).toEqual({ added: 1, removed: 1, changed: 1, unchanged: 1 });
    const changed = await d.rows({ offset: 0, limit: 10, status: 'changed' });
    expect(changed).toEqual([['changed', '1', '1', 'y', '2', '9']]);
  });

  it('reports identical inputs as no differences', async () => {
    const sql = 'SELECT range AS id, range * 2 AS v FROM range(100)';
    const d = await diff(sql, sql, ['id']);
    expect(d.summary.counts).toEqual({ added: 0, removed: 0, changed: 0, unchanged: 100 });
    expect(d.summary.hasDifferences).toBe(false);
    expect(await d.rows({ offset: 0, limit: 10 })).toEqual([]);
  });

  it('works across formats (CSV old vs CSV new)', async () => {
    const d = await diff(
      'SELECT range AS id, range % 3 AS v FROM range(50)',
      'SELECT range AS id, CASE WHEN range = 7 THEN 99 ELSE range % 3 END AS v FROM range(1, 51)',
      ['id'],
      'csv',
    );
    expect(d.summary.counts).toEqual({ added: 1, removed: 1, changed: 1, unchanged: 48 });
  });
});

describe('DiffSession schema changes', () => {
  it('reports added, removed and retyped columns and compares retyped values by value', async () => {
    const d = await diff(
      V("(1, 10::INTEGER, 'old-only'), (2, 20::INTEGER, 'z') t(id, amount, legacy)"),
      V("(1, 10.0::DOUBLE, DATE '2024-01-01'), (2, 20.5::DOUBLE, NULL) t(id, amount, created)"),
      ['id'],
    );
    const s = d.summary.schema;
    expect(s.removedColumns.map((c) => c.name)).toEqual(['legacy']);
    expect(s.addedColumns.map((c) => c.name)).toEqual(['created']);
    expect(s.compared).toEqual([{ name: 'amount', oldType: 'INTEGER', newType: 'DOUBLE', retyped: true }]);
    // 10 vs 10.0 is the same value after the numeric cast; 20 vs 20.5 is not.
    expect(d.summary.counts).toEqual({ added: 0, removed: 0, changed: 1, unchanged: 1 });
    expect(d.summary.hasDifferences).toBe(true);
    const rows = await d.rows({ offset: 0, limit: 10 });
    // status, mask, k0, o0, n0, r0, a0
    expect(rows).toEqual([['changed', '1', '2', '20', '20.5', 'z', null]]);
  });

  it('flags a schema-only change as a difference even when no row changed', async () => {
    const d = await diff(V('(1, 2) t(id, a)'), V('(1, 2, 3) t(id, a, b)'), ['id']);
    expect(d.summary.counts).toEqual({ added: 0, removed: 0, changed: 0, unchanged: 1 });
    expect(d.summary.hasDifferences).toBe(true);
  });

  it('joins keys whose type changed between files', async () => {
    const d = await diff(V("(1, 'a'), (2, 'b') t(id, s)"), V("('1', 'a'), ('2', 'c') t(id, s)"), ['id']);
    expect(d.summary.schema.keys[0]?.retyped).toBe(true);
    expect(d.summary.counts).toEqual({ added: 0, removed: 0, changed: 1, unchanged: 1 });
  });

  it('fails on a missing key column', async () => {
    await expect(diff(V('(1, 2) t(id, a)'), V('(1, 2) t(pk, a)'), ['id'])).rejects.toThrow(DiffError);
  });
});

describe('DiffSession duplicate keys', () => {
  it('detects duplicates, reports them and refuses to compute counts', async () => {
    const d = await diff(
      V("(1, 'a'), (1, 'b'), (2, 'c'), (3, 'd'), (3, 'e'), (3, 'f') t(id, s)"),
      V("(1, 'a'), (2, 'c') t(id, s)"),
      ['id'],
    );
    expect(d.summary.counts).toBeNull();
    expect(d.summary.duplicateKeys?.old).toEqual({
      groups: 2,
      rows: 5,
      samples: [
        { key: ['3'], count: 3 },
        { key: ['1'], count: 2 },
      ],
    });
    expect(d.summary.duplicateKeys?.new.groups).toBe(0);
    expect(d.summary.hasDifferences).toBe(true);
    expect(await d.rows({ offset: 0, limit: 10 })).toEqual([]);
  });
});

describe('DiffSession windows and filters', () => {
  it('pages through statuses and per-column filters exactly', async () => {
    // 1000 rows; remove ids < 10, add 1000..1019, change a for id % 50 == 0 (>=50)
    // and b for id % 70 == 0 (>=70).
    const d = await diff(
      'SELECT range AS id, range AS a, range * 2 AS b FROM range(1000)',
      `SELECT range AS id,
              CASE WHEN range % 50 = 0 AND range >= 50 THEN -1 ELSE range END AS a,
              CASE WHEN range % 70 = 0 AND range >= 70 THEN -1 ELSE range * 2 END AS b
       FROM range(10, 1020)`,
      ['id'],
    );
    // changed: ids in [50,999] with %50==0 -> 19; %70==0 in [70,999] -> 14; both (%350) -> 350,700 -> 2
    expect(d.summary.counts).toEqual({ added: 20, removed: 10, changed: 31, unchanged: 959 });
    expect(d.summary.columnChanges).toEqual([
      { name: 'a', changed: 19 },
      { name: 'b', changed: 14 },
    ]);
    expect(await d.total({ status: 'all' })).toBe(61);
    expect(await d.total({ status: 'changed', column: 1 })).toBe(14);

    const all: string[] = [];
    for (let off = 0; off < 61; off += 7) {
      for (const r of await d.rows({ offset: off, limit: 7 })) all.push(`${r[0]}:${r[2]}`);
    }
    expect(all).toHaveLength(61);
    expect(new Set(all).size).toBe(61);
    expect(all[0]).toBe('removed:0');
    expect(all.at(-1)).toBe('added:1019');

    const bOnly = await d.rows({ offset: 0, limit: 100, status: 'changed', column: 1 });
    expect(bOnly.map((r) => Number(r[2]))).toEqual([70, 140, 210, 280, 350, 420, 490, 560, 630, 700, 770, 840, 910, 980]);
    const added = await d.rows({ offset: 15, limit: 100, status: 'added' });
    expect(added.map((r) => r[2])).toEqual(['1015', '1016', '1017', '1018', '1019']);
  });

  it('rejects bad filters', async () => {
    const d = await diff(V('(1, 2) t(id, a)'), V('(1, 3) t(id, a)'), ['id']);
    await expect(d.rows({ offset: 0, limit: 1, column: 5 })).rejects.toThrow(DiffError);
    await expect(d.rows({ offset: 0, limit: 1, status: 'bogus' as never })).rejects.toThrow(DiffError);
  });
});
