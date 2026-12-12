// @ts-check
import { diffCell, formatCount } from './core.js';
import { Grid, PAGE_SIZE } from './grid.js';

/**
 * @typedef {import('./grid.js').Row} Row
 * @typedef {import('./grid.js').GridColumn} GridColumn
 * @typedef {{ name: string, type: string }} ColumnInfo
 * @typedef {{ name: string, oldType: string, newType: string, retyped: boolean }} Compared
 * @typedef {{ groups: number, rows: number, samples: Array<{ key: (string | number | null)[], count: number }> }} Dups
 * @typedef {{
 *   old: { path: string, rows: number }, new: { path: string, rows: number }, keys: string[],
 *   schema: { keys: Compared[], compared: Compared[], addedColumns: ColumnInfo[], removedColumns: ColumnInfo[] },
 *   duplicateKeys: { old: Dups, new: Dups } | null,
 *   counts: { added: number, removed: number, changed: number, unchanged: number } | null,
 *   columnChanges: Array<{ name: string, changed: number }>,
 *   hasDifferences: boolean, elapsedMs: number,
 * }} DiffSummary
 */

const token = new URLSearchParams(location.hash.slice(1)).get('t') ?? '';

/** @param {string} id @returns {HTMLElement} */
function $(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el;
}

/** @param {string} path @param {Record<string, string | number | undefined>} [params] */
async function api(path, params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const res = await fetch(`${path}${q.size ? `?${q}` : ''}`, { headers: { 'X-Keydiff-Token': token } });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

/** @param {string} msg */
function showError(msg) {
  const el = $('error');
  el.textContent = msg;
  el.hidden = msg === '';
}

const NUMERIC = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|DECIMAL)/;

/** @param {string} name @param {string} type */
function widthFor(name, type) {
  const base = NUMERIC.test(type) ? 110 : /DATE|TIME/.test(type) ? 170 : 160;
  return Math.max(base, Math.min(320, name.length * 8 + 30));
}

/** @type {Grid | null} */
let grid = null;

function startPerfReadout() {
  setInterval(() => {
    if (!grid) return;
    const s = grid.stats();
    $('perf').textContent = s.samples
      ? `draw p50 ${s.p50.toFixed(2)} ms, p95 ${s.p95.toFixed(2)} ms (last ${s.samples} draws, CPU time in draw())`
      : '';
  }, 500);
}

/** @param {{ file: string, format: string, columns: ColumnInfo[], rows: number }} meta */
async function startView(meta) {
  $('view-panel').hidden = false;
  $('title').textContent = `${meta.file} (${meta.format})`;
  /** @type {{ where: string, sort: { col: number, desc: boolean } | null }} */
  const state = { where: '', sort: null };
  const columns = meta.columns;

  /** @param {number} n */
  const setRows = (n) => {
    $('rows').textContent = `${formatCount(n)} rows${state.where ? ' (filtered)' : ''} of ${formatCount(meta.rows)}`;
  };

  /** @param {number} page */
  const fetchPage = async (page) => {
    const sort = state.sort ? /** @type {ColumnInfo} */ (columns[state.sort.col]).name : undefined;
    const body = await api('/api/rows', {
      offset: page * PAGE_SIZE,
      limit: PAGE_SIZE,
      where: state.where,
      sort,
      desc: state.sort?.desc ? 1 : undefined,
    });
    return /** @type {Row[]} */ (body.rows);
  };

  const g = new Grid($('grid'), {
    columns: columns.map((c) => ({ name: c.name, label: c.name, width: widthFor(c.name, c.type), numeric: NUMERIC.test(c.type) })),
    rowCount: meta.rows,
    fetchPage,
    cell: (row, col) => {
      const v = row[col];
      return v === null || v === undefined ? { text: 'NULL', nullish: true } : { text: v };
    },
    sortState: () => state.sort,
    onHeaderClick: (col) => {
      // asc -> desc -> unsorted
      if (!state.sort || state.sort.col !== col) state.sort = { col, desc: false };
      else if (!state.sort.desc) state.sort = { col, desc: true };
      else state.sort = null;
      g.reset(g.rowCount);
    },
  });
  grid = g;
  setRows(meta.rows);

  const input = /** @type {HTMLInputElement} */ ($('where'));
  /** @param {string} where */
  const applyWhere = async (where) => {
    try {
      const { rows } = await api('/api/count', { where });
      state.where = where;
      showError('');
      g.reset(rows);
      setRows(rows);
    } catch (err) {
      showError(`Filter rejected: ${/** @type {Error} */ (err).message}`);
    }
  };
  $('filter').addEventListener('submit', (e) => {
    e.preventDefault();
    void applyWhere(input.value.trim());
  });
  $('clear').addEventListener('click', () => {
    input.value = '';
    void applyWhere('');
  });
  $('stats-toggle').addEventListener('click', async () => {
    const el = $('stats');
    el.hidden = !el.hidden;
    if (el.hidden || el.childElementCount) return;
    el.textContent = 'computing column stats…';
    try {
      const { stats } = await api('/api/stats');
      const table = document.createElement('table');
      const head = table.insertRow();
      for (const h of ['column', 'type', 'nulls', 'distinct (approx)', 'min', 'max']) {
        const th = document.createElement('th');
        th.textContent = h;
        head.appendChild(th);
      }
      for (const s of /** @type {Array<{name: string, type: string, nulls: number, distinctApprox: number, min: string | null, max: string | null}>} */ (stats)) {
        const tr = table.insertRow();
        for (const [v, num] of /** @type {Array<[string, boolean]>} */ ([
          [s.name, false],
          [s.type, false],
          [formatCount(s.nulls), true],
          [formatCount(s.distinctApprox), true],
          [s.min ?? '', false],
          [s.max ?? '', false],
        ])) {
          const td = tr.insertCell();
          td.textContent = v;
          if (num) td.className = 'num';
        }
      }
      el.replaceChildren(table);
    } catch (err) {
      el.textContent = `stats failed: ${/** @type {Error} */ (err).message}`;
    }
  });
}

/** @param {DiffSummary} s */
async function startDiff(s) {
  $('diff-panel').hidden = false;
  $('title').textContent = `${s.old.path}  →  ${s.new.path}  (key: ${s.keys.join(', ')})`;
  $('diff-time').textContent = `diffed in ${formatCount(s.elapsedMs)} ms`;

  const schemaBits = [
    ...s.schema.addedColumns.map((c) => `+ column ${c.name} (${c.type})`),
    ...s.schema.removedColumns.map((c) => `- column ${c.name} (${c.type})`),
    ...[...s.schema.keys, ...s.schema.compared].filter((c) => c.retyped).map((c) => `${c.name}: ${c.oldType} → ${c.newType}`),
  ];
  for (const text of schemaBits) {
    const span = document.createElement('span');
    span.className = 'chip plain';
    span.textContent = text;
    $('schema').appendChild(span);
  }

  if (!s.counts) {
    const d = /** @type {{ old: Dups, new: Dups }} */ (s.duplicateKeys);
    /** @param {string} side @param {Dups} r */
    const line = (side, r) =>
      r.groups === 0
        ? `${side}: no duplicate keys`
        : `${side}: ${formatCount(r.groups)} duplicated key(s) covering ${formatCount(r.rows)} rows, e.g. ${r.samples
            .map((x) => `(${x.key.join(', ')}) x${x.count}`)
            .join('; ')}`;
    const el = $('duplicates');
    el.hidden = false;
    el.textContent = `Key (${s.keys.join(', ')}) is not unique, so a row diff would be wrong. Pick a unique key.\n${line('old', d.old)}\n${line('new', d.new)}`;
    $('rows').textContent = 'diff not computed';
    return;
  }

  const c = s.counts;
  $('count-added').textContent = formatCount(c.added);
  $('count-removed').textContent = formatCount(c.removed);
  $('count-changed').textContent = formatCount(c.changed);
  $('count-unchanged').textContent = formatCount(c.unchanged);
  $('count-all').textContent = formatCount(c.added + c.removed + c.changed);

  const K = s.schema.keys.length;
  const C = s.schema.compared.length;
  const R = s.schema.removedColumns.length;
  /** @type {Array<GridColumn & { ref: { kind: 'status' | 'key' | 'compared' | 'removedCol' | 'addedCol', index: number } }>} */
  const cols = [
    { name: 'status', width: 80, ref: { kind: 'status', index: 0 } },
    ...s.schema.keys.map((k, i) => ({
      name: k.name,
      label: `${k.name} (key)`,
      width: widthFor(k.name, k.newType) ,
      numeric: NUMERIC.test(k.newType),
      ref: { kind: /** @type {const} */ ('key'), index: i },
    })),
    ...s.schema.compared.map((col, i) => ({
      name: col.name,
      label: `${col.name}  [${formatCount(s.columnChanges[i]?.changed ?? 0)}]`,
      width: widthFor(col.name, col.newType) + 60,
      numeric: false,
      ref: { kind: /** @type {const} */ ('compared'), index: i },
    })),
    ...s.schema.removedColumns.map((col, i) => ({
      name: col.name,
      label: `- ${col.name}`,
      width: widthFor(col.name, col.type),
      tint: getComputedStyle(document.documentElement).getPropertyValue('--diff-removed').trim(),
      ref: { kind: /** @type {const} */ ('removedCol'), index: i },
    })),
    ...s.schema.addedColumns.map((col, i) => ({
      name: col.name,
      label: `+ ${col.name}`,
      width: widthFor(col.name, col.type),
      tint: getComputedStyle(document.documentElement).getPropertyValue('--diff-added').trim(),
      ref: { kind: /** @type {const} */ ('addedCol'), index: i },
    })),
  ];

  /** @type {{ status: string, column: number | undefined }} */
  const state = { status: 'all', column: undefined };
  const css = getComputedStyle(document.documentElement);
  const tints = {
    added: css.getPropertyValue('--diff-added').trim(),
    removed: css.getPropertyValue('--diff-removed').trim(),
  };

  const g = new Grid($('grid'), {
    columns: cols,
    rowCount: c.added + c.removed + c.changed,
    fetchPage: async (page) =>
      /** @type {Row[]} */ (
        (await api('/api/diff/rows', { offset: page * PAGE_SIZE, limit: PAGE_SIZE, status: state.status, column: state.column })).rows
      ),
    cell: (row, i) => diffCell(row, /** @type {(typeof cols)[number]} */ (cols[i]).ref, K, C, R),
    rowTint: (row) => (row[0] === 'added' ? tints.added : row[0] === 'removed' ? tints.removed : null),
  });
  grid = g;

  const describe = () =>
    `${state.status === 'all' ? 'differing rows' : `${state.status} rows`}${
      state.column !== undefined ? ` where ${s.schema.compared[state.column]?.name} changed` : ''
    }`;
  const refresh = async () => {
    try {
      const { rows } = await api('/api/diff/count', { status: state.status, column: state.column });
      g.reset(rows);
      $('rows').textContent = `${formatCount(rows)} ${describe()}; ${formatCount(c.unchanged)} unchanged rows hidden`;
      for (const b of document.querySelectorAll('[data-status]')) {
        b.classList.toggle('active', /** @type {HTMLElement} */ (b).dataset.status === state.status);
      }
      for (const b of document.querySelectorAll('[data-column]')) {
        b.classList.toggle('active', Number(/** @type {HTMLElement} */ (b).dataset.column) === state.column);
      }
      showError('');
    } catch (err) {
      showError(/** @type {Error} */ (err).message);
    }
  };

  for (const b of document.querySelectorAll('[data-status]')) {
    b.addEventListener('click', () => {
      state.status = /** @type {HTMLElement} */ (b).dataset.status ?? 'all';
      void refresh();
    });
  }
  s.columnChanges.forEach((cc, i) => {
    if (cc.changed === 0) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip changed';
    b.dataset.column = String(i);
    b.textContent = `${cc.name} `;
    const n = document.createElement('b');
    n.textContent = formatCount(cc.changed);
    b.appendChild(n);
    b.addEventListener('click', () => {
      state.column = state.column === i ? undefined : i;
      if (state.column !== undefined && state.status !== 'changed') state.status = 'changed';
      void refresh();
    });
    $('column-changes').appendChild(b);
  });
  await refresh();
}

async function main() {
  if (!token) {
    showError('Missing access token. Open the exact URL printed by the keydiff command.');
    return;
  }
  startPerfReadout();
  try {
    const meta = await api('/api/meta');
    if (meta.mode === 'diff') await startDiff(meta.summary);
    else await startView(meta);
  } catch (err) {
    showError(/** @type {Error} */ (err).message);
  }
  document.body.dataset.ready = '1';
}

// Exposed for the e2e test and for anyone curious about real draw times.
Object.assign(window, {
  __keydiff: {
    stats: () => (grid ? grid.stats() : null),
    scrollToRow: (/** @type {number} */ r) => grid?.scrollToRow(r),
    scrollBy: (/** @type {number} */ px) => grid?.scrollToVirtualTop(grid.virtualTop + px),
  },
});

void main();
