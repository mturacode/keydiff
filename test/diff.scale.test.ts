// Scale test: 10M-row Parquet pair with a few thousand planted changes.
// Run with `pnpm test:scale`. Writes about 0.3 GB under the OS temp dir and
// deletes it afterwards. Prints wall times; they depend on the machine.
import { cpus, totalmem } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DiffSession } from '../src/diff.js';
import { Engine } from '../src/engine.js';
import { TableSource } from '../src/table.js';
import { fixtureDir, type FixtureDir } from './helpers.js';

const N = 10_000_000;
const timings: Record<string, number> = {};

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  const out = await fn();
  timings[label] = Math.round(performance.now() - t0);
  return out;
}

let fx: FixtureDir;
let oldPath: string;
let newPath: string;

beforeAll(async () => {
  fx = await fixtureDir();
  const base = `SELECT range AS id, CAST(hash(range) % 1000 AS INTEGER) AS a, 's' || (range % 100000) AS s,
    range / 3.0 AS d FROM range(${N})`;
  oldPath = await timed('write old.parquet', () => fx.write('old.parquet', base));
  // Planted: removed id%10000=1 (1000 rows); a changed on id%10000=2 (1000);
  // s changed on id%10000=3 (1000); d set to NULL on id%10000=4 (1000);
  // 1000 brand-new ids appended.
  newPath = await timed('write new.parquet', () =>
    fx.write(
      'new.parquet',
      `SELECT id,
              CASE WHEN id % 10000 = 2 THEN a + 1 ELSE a END AS a,
              CASE WHEN id % 10000 = 3 THEN s || '!' ELSE s END AS s,
              CASE WHEN id % 10000 = 4 THEN NULL ELSE d END AS d
       FROM (${base}) WHERE id % 10000 <> 1
       UNION ALL SELECT ${N} + range, 0, 'new', 0.0 FROM range(1000)`,
    ),
  );
}, 600_000);

afterAll(() => fx?.cleanup());

describe(`diff at ${N.toLocaleString('en-US')} rows`, () => {
  it('finds exactly the planted changes', async () => {
    const engine = await Engine.create();
    try {
      const d = await timed('diff (open + join + classify)', () => DiffSession.run(engine, oldPath, newPath, ['id']));
      await engine.lockdown([oldPath, newPath]);
      expect(d.summary.duplicateKeys).toBeNull();
      expect(d.summary.old.rows).toBe(N);
      expect(d.summary.new.rows).toBe(N);
      expect(d.summary.counts).toEqual({ added: 1000, removed: 1000, changed: 3000, unchanged: N - 4000 });
      expect(d.summary.columnChanges).toEqual([
        { name: 'a', changed: 1000 },
        { name: 's', changed: 1000 },
        { name: 'd', changed: 1000 },
      ]);

      const first = await timed('diff rows: first page', () => d.rows({ offset: 0, limit: 256 }));
      expect(first[0]?.slice(0, 3)).toEqual(['removed', null, '1']);
      const last = await timed('diff rows: last page', () => d.rows({ offset: 4744, limit: 256 }));
      expect(last.at(-1)?.slice(0, 3)).toEqual(['added', null, String(N + 999)]);
      const nulls = await timed('diff rows: column d filter', () => d.rows({ offset: 0, limit: 5, column: 2 }));
      expect(nulls[0]?.[2]).toBe('4');
      // Old value present, new value NULL: a NULL change counts as a change.
      expect(nulls[0]?.at(-2)).not.toBeNull();
      expect(nulls[0]?.at(-1)).toBeNull();
    } finally {
      engine.close();
    }
  });

  it('serves windows from the 10M-row file', async () => {
    const engine = await Engine.create();
    try {
      const t = await TableSource.open(engine, oldPath, 'data');
      await engine.lockdown([oldPath]);
      expect(await timed('view: count', () => t.count())).toBe(N);
      const head = await timed('view: page at offset 0', () => t.rows({ offset: 0, limit: 256 }));
      expect(head[0]?.[0]).toBe('0');
      const deep = await timed('view: page at offset 9,999,744', () => t.rows({ offset: N - 256, limit: 256 }));
      expect(deep.at(-1)?.[0]).toBe(String(N - 1));
      const sorted = await timed('view: sorted page (a desc) at offset 5M', () =>
        t.rows({ offset: 5_000_000, limit: 256, sort: { column: 'a', desc: true } }),
      );
      expect(sorted).toHaveLength(256);
      const filtered = await timed('view: filtered count (a < 10)', () => t.count('a < 10'));
      expect(filtered).toBeGreaterThan(90_000);
      expect(filtered).toBeLessThan(110_000);
    } finally {
      engine.close();
    }
  });

  afterAll(() => {
    const cpu = cpus()[0]?.model ?? 'unknown CPU';
    process.stderr.write(
      `\nscale timings on ${cpu}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GiB RAM, node ${process.version}:\n`,
    );
    for (const [k, v] of Object.entries(timings)) process.stderr.write(`  ${k.padEnd(44)} ${String(v).padStart(7)} ms\n`);
  });
});
