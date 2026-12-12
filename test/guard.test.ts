import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.js';
import { checkWhere, GuardError, verifyWithParser } from '../src/guard.js';

describe('checkWhere (lexical)', () => {
  it.each([
    'price > 10',
    "name = 'O''Brien'",
    "\"order\" = 3 AND city IN ('a', 'b')",
    'coalesce(x, 0) BETWEEN 1 AND 5',
    "name ILIKE '%drop table%'",
    "note = 'a; b -- c /* d */ $1'",
    'a IS NOT DISTINCT FROM b',
    'extract(year FROM d) = 2024',
  ])('accepts %s', (expr) => {
    expect(checkWhere(expr)).toBe(expr);
  });

  it('returns empty string for blank input', () => {
    expect(checkWhere('   ')).toBe('');
  });

  it.each([
    ['1=1; DROP TABLE x', /";"/],
    ['1=1 -- comment', /comments/],
    ['1=1 /* x */', /comments/],
    ['(1=1', /unbalanced/],
    ['1=1) OR (1=1', /unbalanced/],
    ['x = 1) UNION ALL (SELECT 1', /unbalanced|UNION|SELECT/],
    ['id IN (SELECT id FROM read_csv(\'/etc/passwd\'))', /SELECT/],
    ["x = $$a$$", /dollar|"\$"/],
    ['x = ?', /parameters/],
    ["x = E'\\''", /prefixed|backslash/],
    ["x = 'unterminated", /unterminated/],
    ['x = 1 ORDER BY 1', /ORDER/],
    ['x = 1 LIMIT 1', /LIMIT/],
    ["ATTACH 'x'", /ATTACH/],
    ['a'.repeat(5000), /longer/],
  ])('rejects %s', (expr, msg) => {
    expect(() => checkWhere(expr)).toThrow(GuardError);
    expect(() => checkWhere(expr)).toThrow(msg);
  });
});

describe('verifyWithParser', () => {
  let engine: Engine;
  beforeAll(async () => {
    engine = await Engine.create();
    await engine.exec('CREATE VIEW v AS SELECT range AS id, range * 2 AS x FROM range(10)');
  });
  afterAll(() => engine.close());

  it('accepts a plain predicate', async () => {
    await expect(verifyWithParser(engine, 'v', 'x > 3 AND id < 8')).resolves.toBeUndefined();
  });

  it('reports syntax errors as GuardError', async () => {
    await expect(verifyWithParser(engine, 'v', 'x > > 3')).rejects.toThrow(GuardError);
  });

  it('rejects subqueries that slip past the lexer via the parser check', async () => {
    // The lexer would block this (SELECT), so call the parser check directly.
    await expect(verifyWithParser(engine, 'v', 'x IN (SELECT 1)')).rejects.toThrow(/subqueries/);
  });

  it('rejects DuckDB FROM-first subqueries, which the lexer allows', async () => {
    const expr = checkWhere('exists(FROM v)');
    await expect(verifyWithParser(engine, 'v', expr)).rejects.toThrow(/subqueries/);
    const expr2 = checkWhere("x IN (FROM read_csv('/etc/hosts'))");
    await expect(verifyWithParser(engine, 'v', expr2)).rejects.toThrow(GuardError);
  });

  it('accepts IS DISTINCT FROM and extract(... FROM ...)', async () => {
    await expect(verifyWithParser(engine, 'v', 'x IS DISTINCT FROM id')).resolves.toBeUndefined();
    await expect(verifyWithParser(engine, 'v', "extract(year FROM DATE '2024-01-01') = 2024")).resolves.toBeUndefined();
  });
});
