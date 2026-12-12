import { statSync } from 'node:fs';
import type { Cell, Engine } from './engine.js';
import { checkWhere, GuardError, verifyWithParser } from './guard.js';
import { InputError, isNestedType, quoteIdent, readExpression, type FileFormat } from './sql.js';

export interface ColumnInfo {
  name: string;
  type: string;
}

export interface ColumnStats {
  name: string;
  type: string;
  nulls: number;
  min: string | null;
  max: string | null;
  distinctApprox: number;
}

export interface RowsRequest {
  offset: number;
  limit: number;
  sort?: { column: string; desc: boolean } | undefined;
  where?: string | undefined;
}

export const MAX_PAGE = 2000;
/** Cells longer than this are cut server-side; the grid cannot show more anyway. */
export const MAX_CELL_CHARS = 500;
/** Hidden row-number column used for stable ordering and fast windows. */
export const RN = '__gg_rn';

export function cellExpr(column: string): string {
  return `left(CAST(${quoteIdent(column)} AS VARCHAR), ${MAX_CELL_CHARS})`;
}

export function clampWindow(offset: number, limit: number): { offset: number; limit: number } {
  const o = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const l = Number.isFinite(limit) ? Math.min(MAX_PAGE, Math.max(0, Math.floor(limit))) : 0;
  return { offset: o, limit: l };
}

/**
 * One input file exposed as a view with a hidden row number. Parquet stays
 * on disk (DuckDB scans it out of core, and file_row_number windows prune
 * row groups). CSV and JSON are parsed once into a temp table, because
 * re-parsing a large text file for every scrolled page would be far slower.
 */
export class TableSource {
  private columnsCache: ColumnInfo[] | null = null;
  private statsCache: ColumnStats[] | null = null;
  private readonly countCache = new Map<string, number>();

  private constructor(
    readonly engine: Engine,
    readonly view: string,
    readonly absPath: string,
    readonly format: FileFormat,
  ) {}

  static async open(engine: Engine, path: string, view: string): Promise<TableSource> {
    const { absPath, format, sql } = readExpression(path);
    let isFile = false;
    try {
      isFile = statSync(absPath).isFile();
    } catch {
      throw new InputError(`file not found: ${absPath}`);
    }
    if (!isFile) throw new InputError(`not a regular file: ${absPath}`);
    const v = quoteIdent(view);
    if (format === 'parquet') {
      await engine.exec(
        `CREATE VIEW ${v} AS SELECT * EXCLUDE (file_row_number), file_row_number AS ${RN} FROM ${sql}`,
      );
    } else {
      const raw = quoteIdent(`${view}__raw`);
      await engine.exec(`CREATE TEMP TABLE ${raw} AS SELECT * FROM ${sql}`);
      await engine.exec(`CREATE VIEW ${v} AS SELECT *, rowid AS ${RN} FROM ${raw}`);
    }
    const t = new TableSource(engine, view, absPath, format);
    await t.columns();
    return t;
  }

  async columns(): Promise<ColumnInfo[]> {
    if (this.columnsCache) return this.columnsCache;
    const rows = await this.engine.query(`DESCRIBE ${quoteIdent(this.view)}`);
    this.columnsCache = rows
      .map((r) => ({ name: String(r.column_name), type: String(r.column_type) }))
      .filter((c) => c.name !== RN);
    return this.columnsCache;
  }

  /** Validates a filter and returns the SQL fragment to append (may be ''). */
  async whereClause(where: string | undefined): Promise<string> {
    const expr = checkWhere(where ?? '');
    if (expr === '') return '';
    await verifyWithParser(this.engine, quoteIdent(this.view), expr);
    return ` WHERE (${expr})`;
  }

  async count(where?: string): Promise<number> {
    const key = (where ?? '').trim();
    const hit = this.countCache.get(key);
    if (hit !== undefined) return hit;
    const clause = await this.whereClause(where);
    const rows = await this.engine.query(`SELECT count(*) AS n FROM ${quoteIdent(this.view)}${clause}`);
    const n = Number(rows[0]?.n ?? 0);
    if (this.countCache.size > 100) this.countCache.clear();
    this.countCache.set(key, n);
    return n;
  }

  async rows(req: RowsRequest): Promise<Cell[][]> {
    const cols = await this.columns();
    const { offset, limit } = clampWindow(req.offset, req.limit);
    if (limit === 0) return [];
    const select = cols.map((c, i) => `${cellExpr(c.name)} AS c${i}`).join(', ');
    const from = quoteIdent(this.view);
    const clause = await this.whereClause(req.where);
    // offset/limit are clamped integers, so inlining them is safe.
    let sql: string;
    if (req.sort) {
      const sort = req.sort;
      if (!cols.some((c) => c.name === sort.column)) throw new GuardError(`unknown sort column: ${sort.column}`);
      const dir = sort.desc ? 'DESC' : 'ASC';
      sql = `SELECT ${select} FROM ${from}${clause} ORDER BY ${quoteIdent(sort.column)} ${dir} NULLS LAST, ${RN} LIMIT ${limit} OFFSET ${offset}`;
    } else if (clause === '') {
      // Row-number range: lets DuckDB skip Parquet row groups instead of
      // scanning and discarding `offset` rows.
      sql = `SELECT ${select} FROM ${from} WHERE ${RN} >= ${offset} AND ${RN} < ${offset + limit} ORDER BY ${RN}`;
    } else {
      // No ORDER BY: preserve_insertion_order (DuckDB default) keeps file
      // order, and skipping the sort keeps deep pages cheap.
      sql = `SELECT ${select} FROM ${from}${clause} LIMIT ${limit} OFFSET ${offset}`;
    }
    const rows = await this.engine.query(sql);
    return rows.map((r) => cols.map((_, i) => r[`c${i}`] ?? null));
  }

  async stats(): Promise<ColumnStats[]> {
    if (this.statsCache) return this.statsCache;
    const cols = await this.columns();
    const parts: string[] = [];
    cols.forEach((c, i) => {
      const q = quoteIdent(c.name);
      parts.push(`count(*) - count(${q}) AS "n${i}"`);
      parts.push(`approx_count_distinct(${q}) AS "d${i}"`);
      if (isNestedType(c.type)) {
        parts.push(`NULL AS "lo${i}"`, `NULL AS "hi${i}"`);
      } else {
        parts.push(`left(CAST(min(${q}) AS VARCHAR), 200) AS "lo${i}"`);
        parts.push(`left(CAST(max(${q}) AS VARCHAR), 200) AS "hi${i}"`);
      }
    });
    const rows = await this.engine.query(`SELECT ${parts.join(', ')} FROM ${quoteIdent(this.view)}`);
    const r = rows[0] ?? {};
    this.statsCache = cols.map((c, i) => ({
      name: c.name,
      type: c.type,
      nulls: Number(r[`n${i}`] ?? 0),
      distinctApprox: Number(r[`d${i}`] ?? 0),
      min: (r[`lo${i}`] as string | null) ?? null,
      max: (r[`hi${i}`] as string | null) ?? null,
    }));
    return this.statsCache;
  }
}
