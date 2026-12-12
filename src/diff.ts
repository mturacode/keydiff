import type { Cell, Engine } from './engine.js';
import { clampWindow, RN, TableSource, type ColumnInfo } from './table.js';
import { isNumericType, quoteIdent } from './sql.js';

export class DiffError extends Error {
  override name = 'DiffError';
}

export type RowStatus = 'added' | 'removed' | 'changed';
export const STATUSES: readonly RowStatus[] = ['added', 'removed', 'changed'];

export interface ComparedColumn {
  name: string;
  oldType: string;
  newType: string;
  retyped: boolean;
}

export interface SchemaDiff {
  keys: ComparedColumn[];
  compared: ComparedColumn[];
  addedColumns: ColumnInfo[];
  removedColumns: ColumnInfo[];
}

export interface DuplicateReport {
  groups: number;
  rows: number;
  samples: Array<{ key: Cell[]; count: number }>;
}

export interface DiffSummary {
  old: { path: string; rows: number };
  new: { path: string; rows: number };
  keys: string[];
  schema: SchemaDiff;
  /** null when both sides have unique keys. */
  duplicateKeys: { old: DuplicateReport; new: DuplicateReport } | null;
  /** null when the row diff was not computed (duplicate keys). */
  counts: { added: number; removed: number; changed: number; unchanged: number } | null;
  columnChanges: Array<{ name: string; changed: number }>;
  hasDifferences: boolean;
  elapsedMs: number;
}

export interface DiffRowsRequest {
  offset: number;
  limit: number;
  status?: RowStatus | 'all' | undefined;
  /** Index into schema.compared: only rows where that column changed. */
  column?: number | undefined;
}

const TABLE = 'gg_diff';

/** Expression pair that makes two columns comparable across a type change. */
function comparable(col: ComparedColumn, alias: 'o' | 'n'): string {
  const ref = `${alias}.${quoteIdent(col.name)}`;
  if (!col.retyped) return ref;
  if (isNumericType(col.oldType) && isNumericType(col.newType)) return `CAST(${ref} AS DOUBLE)`;
  return `CAST(${ref} AS VARCHAR)`;
}

function display(ref: string): string {
  return `left(CAST(${ref} AS VARCHAR), 500)`;
}

export function compareSchemas(oldCols: ColumnInfo[], newCols: ColumnInfo[], keys: string[]): SchemaDiff {
  const oldMap = new Map(oldCols.map((c) => [c.name, c.type]));
  const newMap = new Map(newCols.map((c) => [c.name, c.type]));
  for (const k of keys) {
    const missing = [!oldMap.has(k) ? 'old' : null, !newMap.has(k) ? 'new' : null].filter(Boolean);
    if (missing.length > 0) throw new DiffError(`key column "${k}" is missing in the ${missing.join(' and ')} file`);
  }
  const pair = (name: string): ComparedColumn => {
    const oldType = oldMap.get(name)!;
    const newType = newMap.get(name)!;
    return { name, oldType, newType, retyped: oldType !== newType };
  };
  const keySet = new Set(keys);
  return {
    keys: keys.map(pair),
    compared: oldCols.filter((c) => !keySet.has(c.name) && newMap.has(c.name)).map((c) => pair(c.name)),
    removedColumns: oldCols.filter((c) => !newMap.has(c.name)),
    addedColumns: newCols.filter((c) => !oldMap.has(c.name)),
  };
}

/**
 * Builds the SQL that materializes every differing row. Unchanged rows are
 * counted but not stored, so the temp table is as small as the diff.
 * Row layout: __status, __mask, k0..kN, then o_i/n_i per compared column,
 * then r_i per removed column and a_i per added column.
 */
export function buildDiffSql(schema: SchemaDiff, oldView: string, newView: string): string {
  const keyJoin = schema.keys
    .map((k) => `${comparable(k, 'o')} IS NOT DISTINCT FROM ${comparable(k, 'n')}`)
    .join(' AND ');
  const distinct = schema.compared.map((c) => `(${comparable(c, 'o')} IS DISTINCT FROM ${comparable(c, 'n')})`);
  const mask =
    distinct.length === 0
      ? `''`
      : `concat(${distinct.map((d) => `CASE WHEN ${d} THEN '1' ELSE '0' END`).join(', ')})`;
  const anyChange = distinct.length === 0 ? 'false' : distinct.join(' OR ');
  const cols: string[] = [
    `CASE WHEN o.__gg_o IS NULL THEN 'added' WHEN n.__gg_n IS NULL THEN 'removed' ELSE 'changed' END AS __status`,
    `CASE WHEN o.__gg_o IS NULL OR n.__gg_n IS NULL THEN NULL ELSE ${mask} END AS __mask`,
  ];
  schema.keys.forEach((k, i) => {
    const o = display(`o.${quoteIdent(k.name)}`);
    const n = display(`n.${quoteIdent(k.name)}`);
    cols.push(`CASE WHEN o.__gg_o IS NULL THEN ${n} ELSE ${o} END AS k${i}`);
  });
  schema.compared.forEach((c, i) => {
    const q = quoteIdent(c.name);
    cols.push(`${display(`o.${q}`)} AS o${i}`, `${display(`n.${q}`)} AS n${i}`);
  });
  schema.removedColumns.forEach((c, i) => cols.push(`${display(`o.${quoteIdent(c.name)}`)} AS r${i}`));
  schema.addedColumns.forEach((c, i) => cols.push(`${display(`n.${quoteIdent(c.name)}`)} AS a${i}`));
  // Order by the typed key so the diff reads like the source data.
  const order = schema.keys
    .map((k) => `CASE WHEN o.__gg_o IS NULL THEN ${comparable(k, 'n')} ELSE ${comparable(k, 'o')} END`)
    .join(', ');
  return (
    `CREATE TEMP TABLE ${TABLE} AS SELECT ${cols.join(', ')} ` +
    `FROM (SELECT * EXCLUDE (${RN}), true AS __gg_o FROM ${quoteIdent(oldView)}) o ` +
    `FULL OUTER JOIN (SELECT * EXCLUDE (${RN}), true AS __gg_n FROM ${quoteIdent(newView)}) n ON ${keyJoin} ` +
    `WHERE o.__gg_o IS NULL OR n.__gg_n IS NULL OR ${anyChange} ` +
    `ORDER BY ${order} NULLS FIRST`
  );
}

async function duplicates(engine: Engine, view: string, keys: string[]): Promise<DuplicateReport> {
  const keyList = keys.map(quoteIdent).join(', ');
  const v = quoteIdent(view);
  const agg = await engine.query(
    `SELECT count(*) AS g, coalesce(sum(c), 0) AS r FROM (SELECT count(*) AS c FROM ${v} GROUP BY ${keyList} HAVING count(*) > 1)`,
  );
  const groups = Number(agg[0]?.g ?? 0);
  const rows = Number(agg[0]?.r ?? 0);
  if (groups === 0) return { groups, rows, samples: [] };
  const sample = await engine.query(
    `SELECT ${keys.map((k, i) => `CAST(${quoteIdent(k)} AS VARCHAR) AS k${i}`).join(', ')}, count(*) AS c ` +
      `FROM ${v} GROUP BY ${keyList} HAVING count(*) > 1 ORDER BY c DESC, ${keyList} LIMIT 5`,
  );
  return {
    groups,
    rows,
    samples: sample.map((r) => ({ key: keys.map((_, i) => r[`k${i}`] ?? null), count: Number(r.c) })),
  };
}

export class DiffSession {
  private readonly totalCache = new Map<string, number>();

  private constructor(
    readonly engine: Engine,
    readonly oldSource: TableSource,
    readonly newSource: TableSource,
    readonly summary: DiffSummary,
  ) {}

  get computed(): boolean {
    return this.summary.counts !== null;
  }

  static async run(engine: Engine, oldPath: string, newPath: string, keys: string[]): Promise<DiffSession> {
    if (keys.length === 0) throw new DiffError('at least one key column is required (--key)');
    const started = performance.now();
    const oldSource = await TableSource.open(engine, oldPath, 'old');
    const newSource = await TableSource.open(engine, newPath, 'new');
    const schema = compareSchemas(await oldSource.columns(), await newSource.columns(), keys);
    const oldRows = await oldSource.count();
    const newRows = await newSource.count();

    const schemaChanged =
      schema.addedColumns.length > 0 ||
      schema.removedColumns.length > 0 ||
      schema.compared.some((c) => c.retyped) ||
      schema.keys.some((c) => c.retyped);

    const dupOld = await duplicates(engine, 'old', keys);
    const dupNew = await duplicates(engine, 'new', keys);
    const base = {
      old: { path: oldSource.absPath, rows: oldRows },
      new: { path: newSource.absPath, rows: newRows },
      keys,
      schema,
    };
    if (dupOld.groups > 0 || dupNew.groups > 0) {
      // A keyed diff over non-unique keys multiplies rows in the join and
      // would report wrong counts. Report the problem instead.
      const summary: DiffSummary = {
        ...base,
        duplicateKeys: { old: dupOld, new: dupNew },
        counts: null,
        columnChanges: [],
        hasDifferences: true,
        elapsedMs: Math.round(performance.now() - started),
      };
      return new DiffSession(engine, oldSource, newSource, summary);
    }

    await engine.exec(buildDiffSql(schema, 'old', 'new'));
    const byStatus = await engine.query(`SELECT __status AS s, count(*) AS c FROM ${TABLE} GROUP BY 1`);
    const count = (s: RowStatus): number => Number(byStatus.find((r) => r.s === s)?.c ?? 0);
    const added = count('added');
    const removed = count('removed');
    const changed = count('changed');
    let columnChanges: Array<{ name: string; changed: number }> = [];
    if (schema.compared.length > 0) {
      const sums = schema.compared
        .map((_, i) => `coalesce(sum(CASE WHEN substr(__mask, ${i + 1}, 1) = '1' THEN 1 ELSE 0 END), 0) AS c${i}`)
        .join(', ');
      const r = (await engine.query(`SELECT ${sums} FROM ${TABLE} WHERE __status = 'changed'`))[0] ?? {};
      columnChanges = schema.compared.map((c, i) => ({ name: c.name, changed: Number(r[`c${i}`] ?? 0) }));
    }
    const summary: DiffSummary = {
      ...base,
      duplicateKeys: null,
      counts: { added, removed, changed, unchanged: oldRows - removed - changed },
      columnChanges,
      hasDifferences: schemaChanged || added + removed + changed > 0,
      elapsedMs: Math.round(performance.now() - started),
    };
    return new DiffSession(engine, oldSource, newSource, summary);
  }

  /** Column names of a row returned by rows(), in order. */
  rowLayout(): string[] {
    const s = this.summary.schema;
    return [
      '__status',
      '__mask',
      ...s.keys.map((_, i) => `k${i}`),
      ...s.compared.flatMap((_, i) => [`o${i}`, `n${i}`]),
      ...s.removedColumns.map((_, i) => `r${i}`),
      ...s.addedColumns.map((_, i) => `a${i}`),
    ];
  }

  private filter(req: DiffRowsRequest): { sql: string; params: string[] } {
    const parts: string[] = [];
    const params: string[] = [];
    if (req.status && req.status !== 'all') {
      if (!STATUSES.includes(req.status)) throw new DiffError(`unknown status: ${String(req.status)}`);
      parts.push('__status = ?');
      params.push(req.status);
    }
    if (req.column !== undefined) {
      const idx = req.column;
      if (!Number.isInteger(idx) || idx < 0 || idx >= this.summary.schema.compared.length) {
        throw new DiffError(`unknown column index: ${idx}`);
      }
      parts.push(`substr(__mask, ${idx + 1}, 1) = '1'`);
    }
    return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
  }

  async total(req: Omit<DiffRowsRequest, 'offset' | 'limit'>): Promise<number> {
    if (!this.computed) return 0;
    const key = `${req.status ?? 'all'}|${req.column ?? ''}`;
    const hit = this.totalCache.get(key);
    if (hit !== undefined) return hit;
    const f = this.filter({ ...req, offset: 0, limit: 0 });
    const rows = await this.engine.query(`SELECT count(*) AS n FROM ${TABLE}${f.sql}`, f.params);
    const n = Number(rows[0]?.n ?? 0);
    this.totalCache.set(key, n);
    return n;
  }

  async rows(req: DiffRowsRequest): Promise<Cell[][]> {
    if (!this.computed) return [];
    const { offset, limit } = clampWindow(req.offset, req.limit);
    if (limit === 0) return [];
    const layout = this.rowLayout();
    const f = this.filter(req);
    // offset/limit are clamped integers, so inlining them is safe. Without a
    // filter, a rowid range avoids scanning `offset` rows; with one, DuckDB's
    // preserve_insertion_order keeps the key order the table was built in.
    const sql =
      f.sql === ''
        ? `SELECT ${layout.join(', ')} FROM ${TABLE} WHERE rowid >= ${offset} AND rowid < ${offset + limit} ORDER BY rowid`
        : `SELECT ${layout.join(', ')} FROM ${TABLE}${f.sql} LIMIT ${limit} OFFSET ${offset}`;
    const rows = await this.engine.query(sql, f.params);
    return rows.map((r) => layout.map((c) => r[c] ?? null));
  }
}
