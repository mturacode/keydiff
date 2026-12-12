// Generates a reproducible pair of Parquet files for trying the diff:
//   node scripts/make-demo.mjs <dir> [rows]
// old.parquet has `rows` orders; new.parquet drops some, adds some, and edits
// a few columns (including setting a value to NULL), and adds a column.
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';

/**
 * @param {string} dir
 * @param {number} rows
 * @returns {Promise<{ oldPath: string, newPath: string }>}
 */
export async function makeDemo(dir, rows) {
  const out = resolve(dir);
  mkdirSync(out, { recursive: true });
  const oldPath = join(out, 'old.parquet');
  const newPath = join(out, 'new.parquet');
  /** @param {string} p */
  const q = (p) => `'${p.replaceAll("'", "''")}'`;
  const inst = await DuckDBInstance.create(':memory:');
  const conn = await inst.connect();
  try {
    await conn.run(`CREATE TABLE orders AS
      SELECT range AS order_id,
             'C' || lpad(CAST(hash(range) % 50000 AS VARCHAR), 5, '0') AS customer,
             ['EU', 'US', 'APAC', 'LATAM'][1 + CAST(range % 4 AS INTEGER)] AS region,
             round(CAST(hash(range * 7) % 100000 AS DOUBLE) / 100, 2) AS amount,
             ['open', 'paid', 'shipped', 'refunded'][1 + CAST(hash(range * 13) % 4 AS INTEGER)] AS status,
             TIMESTAMP '2024-01-01' + to_seconds(CAST(range AS BIGINT) * 37) AS created_at
      FROM range(${rows})`);
    await conn.run(`COPY orders TO ${q(oldPath)} (FORMAT parquet)`);
    // Removed: every 997th order. Changed: amount on every 211th, status on
    // every 503rd, region set to NULL on every 1499th. Added: 0.1% new ids.
    // New column: currency.
    await conn.run(`COPY (
      SELECT order_id, customer, CASE WHEN order_id % 1499 = 7 THEN NULL ELSE region END AS region,
             CASE WHEN order_id % 211 = 3 THEN round(amount * 1.1, 2) ELSE amount END AS amount,
             CASE WHEN order_id % 503 = 5 THEN 'disputed' ELSE status END AS status,
             created_at, 'EUR' AS currency
      FROM orders WHERE order_id % 997 <> 1
      UNION ALL
      SELECT ${rows} + range, 'C99999', 'EU', 10.0, 'open', TIMESTAMP '2025-01-01', 'USD'
      FROM range(${Math.max(1, Math.floor(rows / 1000))})
    ) TO ${q(newPath)} (FORMAT parquet)`);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
  return { oldPath, newPath };
}

const invoked = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (invoked) {
  const dir = process.argv[2];
  const rows = Number(process.argv[3] ?? 1_000_000);
  if (!dir || !Number.isInteger(rows) || rows < 1) {
    console.error('usage: node scripts/make-demo.mjs <dir> [rows]');
    process.exit(2);
  }
  const t0 = performance.now();
  const { oldPath, newPath } = await makeDemo(dir, rows);
  console.log(`wrote ${oldPath}\nwrote ${newPath}\n(${rows} rows, ${Math.round(performance.now() - t0)} ms)`);
}
