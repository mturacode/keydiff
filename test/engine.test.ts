import { existsSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine, plain } from '../src/engine.js';
import { TableSource } from '../src/table.js';
import { fixtureDir, type FixtureDir } from './helpers.js';

describe('plain', () => {
  it('turns safe bigints into numbers and large ones into strings', () => {
    expect(plain(5n)).toBe(5);
    expect(plain(2n ** 60n)).toBe('1152921504606846976');
    expect(plain(undefined)).toBeNull();
  });
});

describe('Engine lockdown', () => {
  let fx: FixtureDir;
  let engine: Engine;
  let secret: string;
  beforeAll(async () => {
    fx = await fixtureDir();
    await fx.write('a.parquet', 'SELECT range AS id FROM range(100)');
    secret = fx.path('secret.csv');
    writeFileSync(secret, 'x\nsecret\n');
    engine = await Engine.create();
    const t = await TableSource.open(engine, fx.path('a.parquet'), 'data');
    await engine.lockdown([t.absPath]);
  });
  afterAll(() => {
    engine.close();
    fx.cleanup();
  });

  it('still reads the allowed input file through the view', async () => {
    const rows = await engine.query('SELECT count(*) AS n FROM data');
    expect(rows[0]?.n).toBe(100);
  });

  it('blocks reading any other file, even in the same directory', async () => {
    await expect(engine.query(`SELECT * FROM read_csv('${secret}')`)).rejects.toThrow(/disabled by configuration/);
    await expect(engine.query("SELECT * FROM read_text('/etc/hosts')")).rejects.toThrow(/disabled/);
    await expect(engine.query("SELECT * FROM glob('/etc/*')")).rejects.toThrow(/disabled/);
  });

  it('blocks writing files and attaching databases', async () => {
    const out = fx.path('out.csv');
    await expect(engine.query(`COPY data TO '${out}'`)).rejects.toThrow(/disabled/);
    expect(existsSync(out)).toBe(false);
    await expect(engine.query(`ATTACH '${fx.path('x.db')}'`)).rejects.toThrow(/disabled/);
  });

  it('cannot be undone by a later statement', async () => {
    await expect(engine.query('SET enable_external_access = true')).rejects.toThrow(/locked/);
  });

  it('refuses multiple statements in one query', async () => {
    await expect(engine.query('SELECT 1; SELECT 2')).rejects.toThrow(/multiple statements/);
  });

  it('refuses setup DDL after lockdown', async () => {
    await expect(engine.exec('CREATE TABLE z (a INT)')).rejects.toThrow(/locked/);
  });

  it('sorts more data than memory_limit after lockdown (needs the spill directory)', async () => {
    const small = await Engine.create();
    try {
      await small.exec("SET memory_limit = '64MB'");
      await small.exec('SET threads = 1');
      await small.lockdown([]);
      // Verified by hand: this query fails with "Out of Memory" at 64MB when
      // temp_directory is '' (no spilling), and succeeds when it can spill.
      const rows = await small.query(
        "SELECT max(rn) AS n FROM (SELECT row_number() OVER (ORDER BY s DESC) AS rn FROM (SELECT 'pad-' || range AS s FROM range(4000000)))",
      );
      expect(rows[0]?.n).toBe(4_000_000);
    } finally {
      small.close();
    }
  });

  it('removes its temp directory on close', async () => {
    const e = await Engine.create();
    const dir = e.tempDir;
    expect(existsSync(dir)).toBe(true);
    e.close();
    expect(existsSync(dir)).toBe(false);
  });
});
