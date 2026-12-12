# keydiff

Keyed diff and smooth browsing for CSV, Parquet and JSON tables with millions
of rows, in a local browser grid. One command, no server to set up, no data
leaves the machine.

```
npx @mturac/keydiff diff old.parquet new.parquet --key order_id
npx @mturac/keydiff data.parquet
```

## The diff, on generated data

`scripts/make-demo.mjs` writes a reproducible pair of order tables (1,000,000
rows, about 21 MB of Parquet each). The new file drops some orders, adds new
ones, changes some amounts and statuses, sets some regions to NULL, and adds a
`currency` column.

```
$ node scripts/make-demo.mjs /tmp/demo 1000000
$ npx @mturac/keydiff diff /tmp/demo/old.parquet /tmp/demo/new.parquet --key order_id
1000 added, 1004 removed, 7374 changed, 991622 unchanged; schema: +1 column(s) (107 ms)
http://127.0.0.1:53817/#t=...
```

The browser shows only the 9,378 differing rows. Changed cells read
`old → new` on an amber background, added rows are green, removed rows red,
and each column header carries its change count (`amount [4,735]`,
`status [1,987]`, `region [667]`). Clicking a column chip narrows the grid to
the rows where that column changed. A change to or from NULL counts as a
change (`LATAM → NULL`).

How it compares rows:

- Rows are matched on the key columns with a FULL OUTER JOIN (composite keys
  work: `--key region,order_id`).
- Values are compared NULL-safely (`IS DISTINCT FROM`).
- Columns present on only one side are reported as added or removed columns,
  not as cell changes. Columns whose type changed are reported as retyped and
  compared as DOUBLE when both sides are numeric, otherwise as text.
- If either file has duplicate keys, keydiff refuses to produce counts and
  shows the duplicated key values instead. A keyed diff over non-unique keys
  gives numbers that look right and are not.

## Quickstart

Requires Node 22 or newer. `@duckdb/node-api` ships binaries for macOS,
Linux (glibc and musl) and Windows on x64 and arm64. keydiff itself has been
run on macOS arm64 and is set up to be tested on Linux x64 in CI; other
platforms are untested. The npm package is scoped (`@mturac/keydiff`)
because npm refuses the bare name `keydiff` as too similar to `key-diff`;
`npm install -g @mturac/keydiff` installs the `keydiff` command.

```
npx @mturac/keydiff data.parquet                         # browse one file
npx @mturac/keydiff diff old.csv new.parquet -k id       # diff (formats may differ)
npx @mturac/keydiff diff a.parquet b.parquet -k id --no-open --port 8080
```

Formats are chosen by extension: `.parquet .pq .csv .tsv .txt .json .jsonl
.ndjson`, optionally compressed with `.gz` or `.zst`. Parquet is read in place.
CSV and JSON are loaded once into a DuckDB temp table (which spills to the OS
temp dir when it does not fit in memory).

In view mode the toolbar takes a SQL filter expression (the part after
`WHERE`, for example `amount > 100 AND status = 'open'`). Clicking a header
sorts by that column; clicking again reverses, a third click clears. "Column
stats" shows min, max, null count and approximate distinct count per column.

## In CI

`--json` prints a summary and exits without starting the UI:

| exit code | meaning |
| --- | --- |
| 0 | no differences (rows and schema) |
| 1 | differences found |
| 2 | error, including duplicate keys |

```
npx @mturac/keydiff diff expected.parquet actual.parquet --key id --json > diff.json
```

The JSON carries `counts` (`added`, `removed`, `changed`, `unchanged`),
`columnChanges` (per compared column), `schema` (key, compared, added,
removed and retyped columns), `duplicateKeys` and `elapsedMs`. On the demo
pair above the whole command took 0.25 s wall time (three runs: 0.25, 0.25,
0.24 s), with `elapsedMs` 88 for the diff itself.

## Measured numbers

All numbers below are from one machine: Apple M2 Pro, 12 cores, 32 GiB RAM,
macOS, Node 26.0.0. They will be different on yours.

From `pnpm test:scale` (10,000,000-row Parquet pair, 1,000 removed, 1,000
added, 3,000 changed rows):

| step | wall time |
| --- | --- |
| diff: open both files, join, classify, count | 513 ms |
| first / last page of diff rows (256 rows) | 4 ms / 2 ms |
| view: row count | 3 ms |
| view: page at offset 0 / at offset 9,999,744 | 6 ms / 5 ms |
| view: page sorted by a column, at offset 5,000,000 | 629 ms |
| view: filtered count (`a < 10`) | 10 ms |

From `pnpm e2e` (headless system Chrome, 1,000,000-row demo, 1400x752 canvas):
CPU time of one grid draw was p50 0.5 ms, p95 1.3 to 1.5 ms, max 2.6 ms over
about 300 draws while scrolling. Frame-to-frame time in that run was p50
16.7 ms, which is the requestAnimationFrame interval of headless Chrome, not
a measure of what a real display will show. The page exposes its own counters
as `window.__keydiff.stats()`; the footer shows draw p50 and p95 live.

## How it works

```
CLI (node) ── DuckDB (in process, read-only views) ── node:http on 127.0.0.1
                                                          │ JSON, 256-row pages
browser: Canvas 2D grid ── LRU page cache (64 pages) ─────┘
```

- The CLI opens the files as DuckDB views. A diff is computed once into a temp
  table that holds only the differing rows, ordered by key, so paging through
  it is a range scan.
- The grid draws only the visible rows onto one canvas. Pages of 256 rows are
  fetched on demand and kept in an LRU cache. Above about 360,000 rows the
  scrollbar is scaled and wheel scrolling switches to virtual offsets, since
  browsers cap element heights.
- No framework, no CDN, no build step for the frontend.

## Security model

keydiff runs a local HTTP server, so it treats the browser as a hostile
neighbour:

- It binds to 127.0.0.1 only and checks the `Host` header (blocks DNS
  rebinding).
- Every API call needs a random per-run token. The token is in the URL
  fragment, which browsers do not send to servers or put in `Referer`, and is
  sent back in a custom header that other sites cannot attach.
- The SQL filter must be a single expression. It is checked lexically (no
  `;`, comments, parameters or statement keywords) and then parsed by DuckDB;
  the parsed tree must be one SELECT over the table with no subquery, table
  function or join.
- After the views are created, DuckDB is locked down:
  `enable_external_access=false`, `allowed_paths` set to the input files,
  extension autoload off, and `lock_configuration=true`. Tests check that
  other files cannot be read and that `COPY`, `ATTACH` and `SET` fail.
- No network calls at runtime other than to 127.0.0.1. No telemetry.

## Compared with

- **duckdb -ui** is a full SQL notebook on the same engine and is the better
  tool for exploring with SQL. It has no keyed diff view, and its frontend is
  served from `ui.duckdb.org` by default
  ([docs](https://duckdb.org/docs/1.5/core_extensions/ui)).
- **Perspective** (FINOS) is a streaming pivot and charting component with a
  WebAssembly engine. It is a library to build on, with far more analytics
  than keydiff, and no table diff.
- **Tad** is a desktop viewer for CSV and Parquet, also on DuckDB, with
  pivoting. Desktop app, no diff.
- **VisiData** is a terminal multitool for tabular data. Its `diff` join type
  keeps rows not present in all sheets
  ([docs](https://www.visidata.org/docs/join/)); it does not report changed
  cells per key with per-column counts.
- **daff** produces cell-level table diffs (the highlighter format) and is
  the closest in spirit. It loads both tables into memory, which limits the
  table sizes it is comfortable with.
- **data-diff** (Datafold) diffed tables across databases using checksums.
  It is archived and no longer maintained.

keydiff is narrower than all of these: two files, one key, show what changed,
fast.

## Limitations

- No numeric tolerance: `1.0` vs `1.0000001` is a change.
- Paths containing glob characters (`* ? [ ] { }`) are refused, since DuckDB
  would expand them.
- Sorting a 10M-row file by a column costs about 0.6 s per deep page on the
  machine above; there is no sort index.
- A Parquet file that already has a column named `file_row_number` cannot be
  opened.
- Diff mode has no SQL filter yet; it filters by status and by changed column.
- Cells are cut to 500 characters for display.
- Future work: a browser-only mode (drag and drop files into DuckDB-WASM, no
  CLI at all).

## Development

```
pnpm install
pnpm typecheck
pnpm test          # unit and integration tests (vitest)
pnpm test:scale    # 10M-row diff; writes about 0.3 GB under the OS temp dir, then deletes it
pnpm e2e           # builds, then drives the system Chrome via playwright-core
```

The e2e test uses the installed Google Chrome (`channel: 'chrome'`) and never
downloads a browser.

## License

MIT
