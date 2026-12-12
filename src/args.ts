import { parseArgs as nodeParseArgs } from 'node:util';

export class ArgError extends Error {
  override name = 'ArgError';
}

export type Command =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'view'; file: string; open: boolean; port: number }
  | { kind: 'diff'; oldFile: string; newFile: string; keys: string[]; json: boolean; open: boolean; port: number };

export const USAGE = `keydiff: browse and diff large CSV / Parquet / JSON tables in a local browser grid

Usage:
  keydiff <file>                               open one file in the grid
  keydiff diff <old> <new> --key <col>[,<col>] keyed diff of two files
  keydiff diff <old> <new> --key id --json     print a JSON summary and exit
                                               (exit 0: no differences, 1: differences, 2: error)

Options:
  -k, --key <cols>   key column(s); repeat or comma-separate for a composite key
      --json         diff only: print the summary as JSON instead of starting the UI
      --no-open      do not open a browser, just print the URL
  -p, --port <n>     port on 127.0.0.1 (default: random free port)
  -h, --help         show this help
  -v, --version      show the version

Formats by extension: .parquet .pq .csv .tsv .txt .json .jsonl .ndjson (optionally .gz / .zst).
The server binds to 127.0.0.1 only.`;

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new ArgError(`invalid --port: ${raw}`);
  return n;
}

export function parseArgs(argv: string[]): Command {
  let parsed;
  try {
    parsed = nodeParseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        key: { type: 'string', short: 'k', multiple: true },
        json: { type: 'boolean' },
        'no-open': { type: 'boolean' },
        port: { type: 'string', short: 'p' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (err) {
    throw new ArgError((err as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: 'help' };
  if (values.version) return { kind: 'version' };
  const open = !values['no-open'];
  const port = parsePort(values.port);
  const keys = (values.key ?? [])
    .flatMap((k) => k.split(','))
    .map((k) => k.trim())
    .filter((k) => k !== '');

  if (positionals[0] === 'diff') {
    if (positionals.length !== 3) throw new ArgError('diff needs exactly two files: keydiff diff <old> <new> --key <col>');
    if (keys.length === 0) throw new ArgError('diff needs --key <col> (the column(s) that identify a row)');
    if (new Set(keys).size !== keys.length) throw new ArgError('duplicate column in --key');
    return { kind: 'diff', oldFile: positionals[1]!, newFile: positionals[2]!, keys, json: values.json === true, open, port };
  }
  if (positionals.length === 0) return { kind: 'help' };
  if (positionals.length > 1) throw new ArgError('view takes one file; to compare two files use: keydiff diff <old> <new> --key <col>');
  if (keys.length > 0) throw new ArgError('--key only applies to diff');
  if (values.json) throw new ArgError('--json only applies to diff');
  return { kind: 'view', file: positionals[0]!, open, port };
}
