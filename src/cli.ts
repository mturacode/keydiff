import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { ArgError, parseArgs, USAGE, type Command } from './args.js';
import { DiffError, DiffSession, type DiffSummary } from './diff.js';
import { Engine } from './engine.js';
import { startServer, type App } from './server.js';
import { InputError } from './sql.js';
import { TableSource } from './table.js';

export const EXIT_SAME = 0;
export const EXIT_DIFFERENT = 1;
export const EXIT_ERROR = 2;

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

/** Exit code for --json mode: 0 same, 1 differences, 2 could not compare (duplicate keys). */
export function exitCodeFor(summary: DiffSummary): number {
  if (summary.duplicateKeys) return EXIT_ERROR;
  return summary.hasDifferences ? EXIT_DIFFERENT : EXIT_SAME;
}

function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The URL is printed anyway.
  }
}

function describeDiff(s: DiffSummary): string {
  if (s.duplicateKeys) {
    const d = s.duplicateKeys;
    return `duplicate keys: old has ${d.old.groups} duplicated key(s), new has ${d.new.groups}; row diff not computed`;
  }
  const c = s.counts!;
  const schema = s.schema;
  const parts = [
    `${c.added} added`,
    `${c.removed} removed`,
    `${c.changed} changed`,
    `${c.unchanged} unchanged`,
  ];
  const sch: string[] = [];
  if (schema.addedColumns.length) sch.push(`+${schema.addedColumns.length} column(s)`);
  if (schema.removedColumns.length) sch.push(`-${schema.removedColumns.length} column(s)`);
  const retyped = schema.compared.filter((x) => x.retyped).length + schema.keys.filter((x) => x.retyped).length;
  if (retyped) sch.push(`${retyped} retyped`);
  return `${parts.join(', ')}${sch.length ? `; schema: ${sch.join(', ')}` : ''} (${s.elapsedMs} ms)`;
}

export async function run(cmd: Command, io: { out: (s: string) => void; err: (s: string) => void }): Promise<number> {
  if (cmd.kind === 'help') {
    io.out(USAGE);
    return 0;
  }
  if (cmd.kind === 'version') {
    io.out(version());
    return 0;
  }
  const engine = await Engine.create();
  let app: App;
  try {
    if (cmd.kind === 'view') {
      const table = await TableSource.open(engine, cmd.file, 'data');
      await engine.lockdown([table.absPath]);
      const rows = await table.count();
      io.err(`${table.absPath}: ${rows} rows, ${(await table.columns()).length} columns`);
      app = { kind: 'view', table };
    } else {
      const diff = await DiffSession.run(engine, cmd.oldFile, cmd.newFile, cmd.keys);
      await engine.lockdown([diff.oldSource.absPath, diff.newSource.absPath]);
      if (cmd.json) {
        io.out(JSON.stringify(diff.summary, null, 2));
        engine.close();
        return exitCodeFor(diff.summary);
      }
      io.err(describeDiff(diff.summary));
      app = { kind: 'diff', diff };
    }
  } catch (err) {
    engine.close();
    throw err;
  }

  const handle = await startServer(app, { port: cmd.port });
  io.out(handle.url);
  io.err('serving on 127.0.0.1 only; press Ctrl+C to stop');
  if (cmd.open) openBrowser(handle.url);
  await new Promise<void>((resolve) => {
    const stop = (): void => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await handle.close();
  engine.close();
  return 0;
}

export async function main(): Promise<void> {
  const io = { out: (s: string) => console.log(s), err: (s: string) => console.error(s) };
  try {
    process.exitCode = await run(parseArgs(process.argv.slice(2)), io);
  } catch (err) {
    const e = err as Error;
    if (e instanceof ArgError) io.err(`gridgpu: ${e.message}\n\n${USAGE}`);
    else if (e instanceof DiffError || e instanceof InputError) io.err(`gridgpu: ${e.message}`);
    else io.err(`gridgpu: ${e.message}`);
    process.exitCode = EXIT_ERROR;
  }
}
