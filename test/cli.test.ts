import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';
import { EXIT_DIFFERENT, EXIT_ERROR, EXIT_SAME, run } from '../src/cli.js';
import { DiffError } from '../src/diff.js';
import { fixtureDir, type FixtureDir } from './helpers.js';

function capture(): { out: string[]; err: string[]; io: { out: (s: string) => void; err: (s: string) => void } } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s) => out.push(s), err: (s) => err.push(s) } };
}

let fx: FixtureDir;
beforeAll(async () => {
  fx = await fixtureDir();
  await fx.write('a.parquet', 'SELECT range AS id, range * 2 AS v FROM range(20)');
  await fx.write('same.csv', 'SELECT range AS id, range * 2 AS v FROM range(20)');
  await fx.write('b.parquet', 'SELECT range AS id, CASE WHEN range = 5 THEN -1 ELSE range * 2 END AS v FROM range(20)');
  await fx.write('dup.parquet', 'SELECT range % 10 AS id, range AS v FROM range(20)');
});
afterAll(() => fx.cleanup());

describe('run --json', () => {
  it('exits 0 and prints the summary when files match (parquet vs csv)', async () => {
    const c = capture();
    const code = await run(parseArgs(['diff', fx.path('a.parquet'), fx.path('same.csv'), '--key', 'id', '--json']), c.io);
    expect(code).toBe(EXIT_SAME);
    const summary = JSON.parse(c.out.join('\n'));
    expect(summary.counts).toEqual({ added: 0, removed: 0, changed: 0, unchanged: 20 });
    expect(summary.hasDifferences).toBe(false);
  });

  it('exits 1 when rows differ', async () => {
    const c = capture();
    const code = await run(parseArgs(['diff', fx.path('a.parquet'), fx.path('b.parquet'), '-k', 'id', '--json']), c.io);
    expect(code).toBe(EXIT_DIFFERENT);
    expect(JSON.parse(c.out.join('\n')).columnChanges).toEqual([{ name: 'v', changed: 1 }]);
  });

  it('exits 2 when keys are duplicated, with the duplicates in the summary', async () => {
    const c = capture();
    const code = await run(parseArgs(['diff', fx.path('a.parquet'), fx.path('dup.parquet'), '-k', 'id', '--json']), c.io);
    expect(code).toBe(EXIT_ERROR);
    const summary = JSON.parse(c.out.join('\n'));
    expect(summary.counts).toBeNull();
    expect(summary.duplicateKeys.new.groups).toBe(10);
  });

  it('throws a DiffError for an unknown key column', async () => {
    const c = capture();
    await expect(
      run(parseArgs(['diff', fx.path('a.parquet'), fx.path('b.parquet'), '-k', 'nope', '--json']), c.io),
    ).rejects.toThrow(DiffError);
  });
});

describe('run help and version', () => {
  it('prints usage and the package version', async () => {
    const c = capture();
    expect(await run({ kind: 'help' }, c.io)).toBe(0);
    expect(c.out[0]).toMatch(/^keydiff: /);
    const v = capture();
    expect(await run({ kind: 'version' }, v.io)).toBe(0);
    expect(v.out[0]).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
