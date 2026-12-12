import { describe, expect, it } from 'vitest';
import { ArgError, parseArgs } from '../src/args.js';

describe('parseArgs', () => {
  it('opens one file in view mode with defaults', () => {
    expect(parseArgs(['data.parquet'])).toEqual({ kind: 'view', file: 'data.parquet', open: true, port: 0 });
  });

  it('handles --no-open and --port', () => {
    expect(parseArgs(['d.csv', '--no-open', '--port', '8123'])).toEqual({
      kind: 'view',
      file: 'd.csv',
      open: false,
      port: 8123,
    });
  });

  it('parses diff with comma and repeated keys', () => {
    expect(parseArgs(['diff', 'a.parquet', 'b.parquet', '--key', 'id,region', '-k', 'day', '--json'])).toEqual({
      kind: 'diff',
      oldFile: 'a.parquet',
      newFile: 'b.parquet',
      keys: ['id', 'region', 'day'],
      json: true,
      open: true,
      port: 0,
    });
  });

  it('returns help for no args, -h, and version for -v', () => {
    expect(parseArgs([])).toEqual({ kind: 'help' });
    expect(parseArgs(['-h'])).toEqual({ kind: 'help' });
    expect(parseArgs(['--version'])).toEqual({ kind: 'version' });
  });

  it.each([
    [['diff', 'a.csv', 'b.csv'], /--key/],
    [['diff', 'a.csv', '--key', 'id'], /exactly two files/],
    [['diff', 'a.csv', 'b.csv', 'c.csv', '--key', 'id'], /exactly two files/],
    [['diff', 'a.csv', 'b.csv', '--key', 'id,id'], /duplicate/],
    [['a.csv', 'b.csv'], /one file/],
    [['a.csv', '--key', 'id'], /only applies to diff/],
    [['a.csv', '--json'], /only applies to diff/],
    [['a.csv', '--port', 'abc'], /invalid --port/],
    [['a.csv', '--port', '70000'], /invalid --port/],
    [['a.csv', '--bogus'], /bogus/],
  ])('rejects %j', (argv, msg) => {
    expect(() => parseArgs(argv)).toThrow(ArgError);
    expect(() => parseArgs(argv)).toThrow(msg);
  });
});
