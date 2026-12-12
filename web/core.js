// @ts-check
// Pure helpers for the grid: no DOM access, so they run under vitest too.

/**
 * Browsers cap element sizes (Firefox near 17.9M px, Chrome near 33.5M px).
 * Above this height the scrollbar spacer is scaled and wheel scrolling is
 * handled in virtual pixels instead.
 */
export const MAX_SPACER_PX = 8_000_000;

/**
 * Least-recently-used cache built on Map insertion order.
 * @template K, V
 */
export class LruCache {
  /** @param {number} capacity */
  constructor(capacity) {
    if (!(capacity > 0)) throw new Error('capacity must be positive');
    this.capacity = capacity;
    /** @type {Map<K, V>} */
    this.map = new Map();
  }

  /** @param {K} key @returns {V | undefined} */
  get(key) {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  /** @param {K} key */
  has(key) {
    return this.map.has(key);
  }

  /** @param {K} key @param {V} value */
  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      this.map.delete(/** @type {K} */ (oldest));
    }
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

/**
 * Height of the scrollbar spacer for a given virtual content height.
 * @param {number} contentPx
 */
export function spacerHeight(contentPx) {
  return Math.min(contentPx, MAX_SPACER_PX);
}

/**
 * Maps a native scrollTop on the (possibly scaled) spacer to a virtual top.
 * @param {number} scrollTop @param {number} contentPx @param {number} viewPx
 */
export function scrollToVirtual(scrollTop, contentPx, viewPx) {
  const spacer = spacerHeight(contentPx);
  const maxScroll = spacer - viewPx;
  const maxVirtual = contentPx - viewPx;
  if (maxScroll <= 0 || maxVirtual <= 0) return 0;
  if (spacer === contentPx) return Math.min(Math.max(0, scrollTop), maxVirtual);
  return (Math.min(Math.max(0, scrollTop), maxScroll) / maxScroll) * maxVirtual;
}

/**
 * Inverse of scrollToVirtual.
 * @param {number} virtualTop @param {number} contentPx @param {number} viewPx
 */
export function virtualToScroll(virtualTop, contentPx, viewPx) {
  const spacer = spacerHeight(contentPx);
  const maxScroll = spacer - viewPx;
  const maxVirtual = contentPx - viewPx;
  if (maxScroll <= 0 || maxVirtual <= 0) return 0;
  const v = Math.min(Math.max(0, virtualTop), maxVirtual);
  if (spacer === contentPx) return v;
  return (v / maxVirtual) * maxScroll;
}

/**
 * Rows intersecting the body viewport (inclusive first, exclusive end).
 * @param {number} virtualTop @param {number} bodyPx @param {number} rowPx @param {number} rowCount
 */
export function visibleRows(virtualTop, bodyPx, rowPx, rowCount) {
  if (rowCount <= 0 || bodyPx <= 0) return { first: 0, end: 0 };
  const first = Math.min(rowCount - 1, Math.max(0, Math.floor(virtualTop / rowPx)));
  const end = Math.min(rowCount, Math.ceil((virtualTop + bodyPx) / rowPx));
  return { first, end: Math.max(first, end) };
}

/**
 * Page indices covering [first, end), plus `extra` pages of prefetch on each side.
 * @param {number} first @param {number} end @param {number} pageSize @param {number} rowCount @param {number} [extra]
 */
export function pagesFor(first, end, pageSize, rowCount, extra = 0) {
  if (end <= first || rowCount <= 0) return [];
  const lastPage = Math.floor((rowCount - 1) / pageSize);
  const a = Math.max(0, Math.floor(first / pageSize) - extra);
  const b = Math.min(lastPage, Math.floor((end - 1) / pageSize) + extra);
  const out = [];
  for (let p = a; p <= b; p++) out.push(p);
  return out;
}

/**
 * Index of the column under x (content coordinates), or -1.
 * @param {number} x @param {number[]} widths
 */
export function columnAt(x, widths) {
  let left = 0;
  for (let i = 0; i < widths.length; i++) {
    const w = /** @type {number} */ (widths[i]);
    if (x >= left && x < left + w) return i;
    left += w;
  }
  return -1;
}

/**
 * Column whose right edge is within `tolerance` px of x, for resizing; -1 if none.
 * @param {number} x @param {number[]} widths @param {number} [tolerance]
 */
export function resizeHandleAt(x, widths, tolerance = 4) {
  let right = 0;
  for (let i = 0; i < widths.length; i++) {
    right += /** @type {number} */ (widths[i]);
    if (Math.abs(x - right) <= tolerance) return i;
  }
  return -1;
}

/**
 * Percentile over a copy of the samples (nearest-rank).
 * @param {number[]} samples @param {number} p 0..100
 */
export function percentile(samples, p) {
  if (samples.length === 0) return 0;
  const s = [...samples].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return /** @type {number} */ (s[idx]);
}

/**
 * How one diff cell is shown. Row layout from /api/diff/rows:
 * [status, mask, k0..kK-1, o0, n0, o1, n1, ..., r0.., a0..].
 * @param {(string|null)[]} row
 * @param {{kind: 'status'|'key'|'compared'|'removedCol'|'addedCol', index: number}} col
 * @param {number} keyCount @param {number} comparedCount @param {number} removedCount
 * @returns {{text: string, changed: boolean, nullish: boolean}}
 */
export function diffCell(row, col, keyCount, comparedCount, removedCount) {
  const status = row[0];
  /** @param {string | null | undefined} v */
  const show = (v) => (v === null || v === undefined ? 'NULL' : v);
  if (col.kind === 'status') return { text: String(status), changed: false, nullish: false };
  if (col.kind === 'key') {
    const v = row[2 + col.index];
    return { text: show(v), changed: false, nullish: v === null };
  }
  const base = 2 + keyCount;
  if (col.kind === 'compared') {
    const o = row[base + 2 * col.index];
    const n = row[base + 2 * col.index + 1];
    if (status === 'added') return { text: show(n), changed: false, nullish: n === null };
    if (status === 'removed') return { text: show(o), changed: false, nullish: o === null };
    const mask = row[1] ?? '';
    if (mask[col.index] === '1') return { text: `${show(o)} → ${show(n)}`, changed: true, nullish: false };
    return { text: show(n), changed: false, nullish: n === null };
  }
  const extra = base + 2 * comparedCount;
  const v = col.kind === 'removedCol' ? row[extra + col.index] : row[extra + removedCount + col.index];
  return { text: show(v), changed: false, nullish: v === null };
}

/** @param {number} n */
export function formatCount(n) {
  return n.toLocaleString('en-US');
}
