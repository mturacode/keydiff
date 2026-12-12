import type { Engine } from './engine.js';

export class GuardError extends Error {
  override name = 'GuardError';
}

export const MAX_WHERE_LENGTH = 4000;

// Words that turn an expression into something other than a row predicate.
// Quoting a column name ("order") still works because quoted identifiers are
// skipped by the scanner below. FROM is not listed: it is legal inside
// expressions (IS DISTINCT FROM, extract(year FROM d)). DuckDB's FROM-first
// subqueries such as exists(FROM t) are caught by verifyWithParser instead,
// which is why both checks always run together.
const BANNED_WORDS = new Set([
  'SELECT', 'UNION', 'INTERSECT', 'EXCEPT', 'WITH', 'INSERT', 'UPDATE', 'DELETE',
  'CREATE', 'DROP', 'ALTER', 'ATTACH', 'DETACH', 'COPY', 'EXPORT', 'IMPORT', 'PRAGMA',
  'SET', 'RESET', 'CALL', 'INSTALL', 'LOAD', 'FORCE', 'CHECKPOINT', 'VACUUM', 'BEGIN', 'COMMIT',
  'ROLLBACK', 'TRANSACTION', 'EXECUTE', 'PREPARE', 'DEALLOCATE', 'GRANT', 'USE',
  'SUMMARIZE', 'DESCRIBE', 'SHOW', 'PIVOT', 'UNPIVOT', 'LIMIT', 'OFFSET', 'ORDER',
  'GROUP', 'HAVING', 'WINDOW', 'QUALIFY', 'RETURNING', 'TABLE', 'VALUES', 'MACRO',
  'FUNCTION', 'SECRET', 'EXPLAIN', 'ANALYZE', 'UNNEST',
]);

/**
 * Lexical check of a user-typed WHERE expression. It must be a single
 * predicate: no statement separators, comments, parameters, dollar or escape
 * strings, unbalanced parentheses, or statement keywords. Returns the trimmed
 * expression, or '' when the input is blank.
 */
export function checkWhere(input: string): string {
  const expr = input.trim();
  if (expr === '') return '';
  if (expr.length > MAX_WHERE_LENGTH) throw new GuardError(`filter is longer than ${MAX_WHERE_LENGTH} characters`);

  let depth = 0;
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === "'" || ch === '"') {
      const prev = i > 0 ? expr[i - 1]! : '';
      if (ch === "'" && /[A-Za-z0-9_]/.test(prev)) {
        // E'..' escape strings and similar prefixed literals change quoting rules.
        throw new GuardError('prefixed string literals (such as E\'...\') are not allowed');
      }
      let j = i + 1;
      for (;;) {
        if (j >= expr.length) throw new GuardError('unterminated quoted string or identifier');
        if (expr[j] === ch) {
          if (expr[j + 1] === ch) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      i = j + 1;
      continue;
    }
    if (ch === ';') throw new GuardError('";" is not allowed: the filter must be one expression');
    if (ch === '$' || ch === '?') throw new GuardError(`"${ch}" is not allowed (no parameters or dollar-quoted strings)`);
    if (ch === '\\') throw new GuardError('backslash is not allowed outside quoted strings');
    if (ch === '-' && expr[i + 1] === '-') throw new GuardError('SQL comments are not allowed');
    if (ch === '/' && expr[i + 1] === '*') throw new GuardError('SQL comments are not allowed');
    if (ch === '(') depth++;
    if (ch === ')') {
      depth--;
      if (depth < 0) throw new GuardError('unbalanced parentheses');
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j]!)) j++;
      const word = expr.slice(i, j).toUpperCase();
      if (BANNED_WORDS.has(word)) throw new GuardError(`"${word}" is not allowed in a filter expression`);
      i = j;
      continue;
    }
    i++;
  }
  if (depth !== 0) throw new GuardError('unbalanced parentheses');
  return expr;
}

function walk(node: unknown, visit: (obj: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
  } else if (node !== null && typeof node === 'object') {
    visit(node as Record<string, unknown>);
    for (const child of Object.values(node)) walk(child, visit);
  }
}

/**
 * Second line of defense: ask DuckDB's own parser what the composed query is.
 * It must be exactly one plain SELECT over the given base table, and the
 * filter may not contain subqueries or table functions.
 */
export async function verifyWithParser(engine: Engine, table: string, expr: string): Promise<void> {
  if (expr === '') return;
  const composed = `SELECT * FROM ${table} WHERE (${expr})`;
  const rows = await engine.query('SELECT json_serialize_sql(?::VARCHAR) AS ast', [composed]);
  const raw = rows[0]?.ast;
  if (typeof raw !== 'string') throw new GuardError('filter could not be parsed');
  const ast = JSON.parse(raw) as {
    error?: boolean;
    error_message?: string;
    statements?: Array<{ node?: { type?: string; from_table?: { type?: string } } }>;
  };
  if (ast.error) throw new GuardError(`filter does not parse: ${ast.error_message ?? 'syntax error'}`);
  const stmts = ast.statements ?? [];
  if (stmts.length !== 1) throw new GuardError('filter must form exactly one statement');
  const node = stmts[0]?.node;
  if (node?.type !== 'SELECT_NODE' || node.from_table?.type !== 'BASE_TABLE') {
    throw new GuardError('filter changed the shape of the query');
  }
  walk(node, (obj) => {
    if (obj.type === 'SUBQUERY' || obj.class === 'SUBQUERY') throw new GuardError('subqueries are not allowed');
    if (obj.type === 'TABLE_FUNCTION' || obj.type === 'JOIN') throw new GuardError('table references are not allowed');
  });
}
