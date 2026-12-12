import { extname, resolve } from 'node:path';

export type FileFormat = 'parquet' | 'csv' | 'json';

export class InputError extends Error {
  override name = 'InputError';
}

/** SQL string literal with single quotes doubled. */
export function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Double-quoted SQL identifier with embedded quotes doubled. */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

const COMPRESSION_SUFFIXES = new Set(['.gz', '.zst']);

export function detectFormat(path: string): FileFormat {
  let lower = path.toLowerCase();
  const outer = extname(lower);
  if (COMPRESSION_SUFFIXES.has(outer)) lower = lower.slice(0, -outer.length);
  const ext = extname(lower);
  switch (ext) {
    case '.parquet':
    case '.pq':
      return 'parquet';
    case '.csv':
    case '.tsv':
    case '.txt':
      return 'csv';
    case '.json':
    case '.jsonl':
    case '.ndjson':
      return 'json';
    default:
      throw new InputError(
        `cannot tell the format of "${path}" from its extension; use .parquet, .csv, .tsv, .json, .jsonl or .ndjson`,
      );
  }
}

// DuckDB expands these characters as glob patterns inside read_* paths and
// offers no escape for them, so a file literally named "a[1].csv" would be
// read as a pattern. Refuse instead of reading the wrong files.
const GLOB_CHARS = /[*?[\]{}]/;

/** Absolute path plus the DuckDB table-function call that reads it. */
export function readExpression(path: string): { absPath: string; format: FileFormat; sql: string } {
  const absPath = resolve(path);
  if (GLOB_CHARS.test(absPath)) {
    throw new InputError(`file paths containing glob characters (* ? [ ] { }) are not supported: ${absPath}`);
  }
  const format = detectFormat(absPath);
  const lit = sqlString(absPath);
  const sql =
    format === 'parquet'
      ? `read_parquet(${lit}, file_row_number = true)`
      : format === 'csv'
        ? `read_csv(${lit}, auto_detect = true)`
        : `read_json_auto(${lit})`;
  return { absPath, format, sql };
}

const NUMERIC_TYPES = new Set([
  'TINYINT',
  'SMALLINT',
  'INTEGER',
  'BIGINT',
  'HUGEINT',
  'UTINYINT',
  'USMALLINT',
  'UINTEGER',
  'UBIGINT',
  'UHUGEINT',
  'FLOAT',
  'DOUBLE',
]);

export function isNumericType(type: string): boolean {
  return NUMERIC_TYPES.has(type) || type.startsWith('DECIMAL');
}

export function isNestedType(type: string): boolean {
  return /^(STRUCT|MAP|UNION)\b/.test(type) || type.endsWith(']');
}
