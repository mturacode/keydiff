import { describe, expect, it } from 'vitest';
import { detectFormat, InputError, isNestedType, isNumericType, quoteIdent, readExpression, sqlString } from '../src/sql.js';

describe('quoting', () => {
  it('doubles single quotes in string literals', () => {
    expect(sqlString("it's")).toBe("'it''s'");
  });
  it('doubles double quotes in identifiers', () => {
    expect(quoteIdent('a"b')).toBe('"a""b"');
  });
});

describe('detectFormat', () => {
  it.each([
    ['a.parquet', 'parquet'],
    ['a.PQ', 'parquet'],
    ['a.csv', 'csv'],
    ['a.tsv', 'csv'],
    ['a.csv.gz', 'csv'],
    ['a.json', 'json'],
    ['a.ndjson.zst', 'json'],
    ['a.jsonl', 'json'],
  ] as const)('%s -> %s', (file, fmt) => {
    expect(detectFormat(file)).toBe(fmt);
  });
  it('rejects unknown extensions', () => {
    expect(() => detectFormat('a.xlsx')).toThrow(InputError);
  });
});

describe('readExpression', () => {
  it('builds read_parquet with an absolute, escaped path', () => {
    const r = readExpression("/data/o'brien.parquet");
    expect(r.sql).toBe("read_parquet('/data/o''brien.parquet', file_row_number = true)");
  });
  it('refuses glob characters', () => {
    expect(() => readExpression('/data/*.parquet')).toThrow(/glob/);
    expect(() => readExpression('/data/a[1].csv')).toThrow(/glob/);
  });
});

describe('type helpers', () => {
  it('classifies numeric and nested types', () => {
    expect(isNumericType('DECIMAL(18,3)')).toBe(true);
    expect(isNumericType('VARCHAR')).toBe(false);
    expect(isNestedType('INTEGER[]')).toBe(true);
    expect(isNestedType('STRUCT(a INTEGER)')).toBe(true);
    expect(isNestedType('DATE')).toBe(false);
  });
});
