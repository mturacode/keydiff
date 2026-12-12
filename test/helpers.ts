import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';

export interface FixtureDir {
  dir: string;
  path(name: string): string;
  /** Writes the result of `select` to `name`; format comes from the extension. */
  write(name: string, select: string): Promise<string>;
  cleanup(): void;
}

export async function fixtureDir(): Promise<FixtureDir> {
  const dir = mkdtempSync(join(tmpdir(), 'keydiff-test-'));
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  return {
    dir,
    path: (name) => join(dir, name),
    async write(name, select) {
      const p = join(dir, name);
      const fmt = name.endsWith('.parquet')
        ? 'FORMAT parquet'
        : name.endsWith('.csv')
          ? 'FORMAT csv, HEADER true'
          : 'FORMAT json';
      await conn.run(`COPY (${select}) TO '${p.replaceAll("'", "''")}' (${fmt})`);
      return p;
    },
    cleanup() {
      conn.closeSync();
      inst.closeSync();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
