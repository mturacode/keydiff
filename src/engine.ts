import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance, type DuckDBConnection, type DuckDBValue } from '@duckdb/node-api';
import { sqlString } from './sql.js';

export type Cell = string | number | boolean | null;
export type Row = Record<string, Cell>;

/** Converts DuckDB JS values into JSON-safe plain values. */
export function plain(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
  return String(value);
}

export interface EngineOptions {
  /** Abort a single user-driven query after this many ms (default 60 s). */
  queryTimeoutMs?: number;
}

/**
 * One in-memory DuckDB database with one connection. Every query goes
 * through a FIFO lock: DuckDB connections are not meant to run statements
 * concurrently and the HTTP server can receive parallel page requests.
 */
export class Engine {
  private queue: Promise<unknown> = Promise.resolve();
  private locked = false;

  private constructor(
    private readonly instance: DuckDBInstance,
    private readonly conn: DuckDBConnection,
    readonly tempDir: string,
    private readonly queryTimeoutMs: number,
  ) {}

  static async create(options: EngineOptions = {}): Promise<Engine> {
    const tempDir = mkdtempSync(join(tmpdir(), 'gridgpu-'));
    const instance = await DuckDBInstance.create(':memory:', {
      temp_directory: join(tempDir, 'spill'),
    });
    const conn = await instance.connect();
    return new Engine(instance, conn, tempDir, options.queryTimeoutMs ?? 60_000);
  }

  get isLocked(): boolean {
    return this.locked;
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Runs one statement (prepared, so multi-statement text is rejected by DuckDB). */
  async query(sql: string, params: DuckDBValue[] = []): Promise<Row[]> {
    return this.serial(async () => {
      const stmt = await this.conn.prepare(sql);
      if (params.length > 0) stmt.bind(params);
      const timer = setTimeout(() => this.conn.interrupt(), this.queryTimeoutMs);
      try {
        const reader = await stmt.runAndReadAll();
        return reader.getRowObjectsJS().map((r) => {
          const out: Row = {};
          for (const [k, v] of Object.entries(r)) out[k] = plain(v);
          return out;
        });
      } finally {
        clearTimeout(timer);
      }
    });
  }

  /** Runs trusted, internally generated SQL (DDL included). Refused after lockdown. */
  async exec(sql: string): Promise<void> {
    if (this.locked) throw new Error('engine is locked; exec() is only for setup');
    await this.serial(() => this.conn.run(sql));
  }

  /**
   * Turns off file system and network access for every later query, except
   * reading the input files themselves, and freezes the configuration so a
   * later query cannot turn it back on. Spilling to temp_directory still works
   * (verified in test/engine.test.ts).
   */
  async lockdown(allowedPaths: string[]): Promise<void> {
    const list = `[${allowedPaths.map(sqlString).join(', ')}]`;
    await this.exec('SET autoinstall_known_extensions = false');
    await this.exec('SET autoload_known_extensions = false');
    await this.exec(`SET allowed_paths = ${list}`);
    await this.exec('SET enable_external_access = false');
    await this.exec('SET lock_configuration = true');
    this.locked = true;
  }

  close(): void {
    try {
      this.conn.closeSync();
      this.instance.closeSync();
    } finally {
      rmSync(this.tempDir, { recursive: true, force: true });
    }
  }
}
