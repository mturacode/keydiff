# CLAUDE.md

keydiff: `npx @mturac/keydiff diff old.parquet new.parquet --key id` shows a keyed
table diff (added, removed, changed rows, changed cells, per-column counts) in
a local browser grid; `npx @mturac/keydiff file.parquet` browses one file. The diff is
the product, the viewer is the base.

## Commands

```
pnpm install
pnpm typecheck     # src (tsconfig.json) and tests + web/*.js + e2e + scripts (tsconfig.test.json)
pnpm test          # vitest, everything except *.scale.test.ts
pnpm test:scale    # 10M-row diff, ~0.3 GB under the OS temp dir, deleted afterwards
pnpm e2e           # tsc build, then node --test e2e/*.test.mjs with the system Chrome
pnpm build         # dist/
node scripts/make-demo.mjs <dir> [rows]   # demo old/new Parquet pair
```

Before saying something works: run `pnpm typecheck`, `pnpm test`, and for UI
changes `pnpm e2e`, and quote the output.

## Layout

- `src/sql.ts` quoting, file format detection, read expressions
- `src/engine.ts` DuckDB instance, `lockdown(paths)`
- `src/guard.ts` filter guard: lexical check, then json_serialize_sql AST check
- `src/table.ts` TableSource: schema, count, windowed rows, sort, stats
- `src/diff.ts` DiffSession: schema alignment, duplicate keys, classification into temp table `gg_diff`
- `src/server.ts` node:http API + static files, token and Host checks
- `src/args.ts`, `src/cli.ts`, `src/bin.ts` CLI
- `web/` no build step. `core.js` is pure and unit tested (`test/core.test.ts`); `grid.js` is the Canvas 2D grid; `app.js` wires the page. All three are type checked via `// @ts-check`.

## Constraints

- Runtime dependencies: only `@duckdb/node-api` (exact version pinned). It is
  the engine for reading Parquet/CSV/JSON, joining and sorting tens of
  millions of rows out of core; nothing smaller does that. Any new runtime
  dependency needs a written justification here first.
- No framework and no CDN in `web/`. Strict CSP; scripts only from self.
- Server binds 127.0.0.1 only. Keep the Host check and the token check on
  every `/api/` route.
- User SQL is only a WHERE expression in view mode. It must pass `checkWhere` and `verifyWithParser` (`src/guard.ts`)
  before reaching DuckDB, and `lockdown()` must run after the views are
  created and before the server starts. Do not add endpoints that take other
  SQL.
- No network calls at runtime other than localhost. No telemetry. No LLM
  calls. If an LLM call is ever added, it must go through
  turac-llm-router-pro: `TURAC_LLM_ROUTER_URL` (default
  `http://localhost:8000`), `Authorization: Bearer $TURAC_LLM_ROUTER_KEY`,
  `POST /v1/chat/completions`. Never a provider SDK, never a hardcoded key.
- Performance claims in docs must be measured, with the machine named. Do not
  write "60 FPS" or "GPU accelerated"; rendering is Canvas 2D.
- Tests: every new `src/` file ships with tests. Fixtures are generated with
  DuckDB in a temp dir (`test/helpers.ts`), never checked in. Large files go
  under the OS temp dir and are deleted.
- e2e uses `playwright-core` with `channel: 'chrome'`; never download browsers.
- No emoji, no em-dashes in code, docs or commit messages.

## Git

- Author `mturacode <361302228+mturacode@users.noreply.github.com>` (set in
  the repo config).
- Small logical commits. Each message ends with one trailer line
  `Decision: <the non-obvious decision in this commit>`. No Co-Authored-By
  lines.
- Do not push, create the GitHub repo or publish to npm without the owner's
  explicit go-ahead.
