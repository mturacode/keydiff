// @ts-check
// Canvas 2D virtualized grid. Only the visible rows are drawn; rows arrive in
// fixed-size pages from the server and live in a small LRU cache.
import {
  columnAt,
  LruCache,
  pagesFor,
  percentile,
  resizeHandleAt,
  scrollToVirtual,
  spacerHeight,
  virtualToScroll,
  visibleRows,
} from './core.js';

export const PAGE_SIZE = 256;
const CACHE_PAGES = 64;
const ROW_H = 22;
const HEADER_H = 28;
const PAD = 6;
const MIN_COL = 40;
const FRAME_SAMPLES = 600;

const FONT_TEXT = '12px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const FONT_MONO = '12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const FONT_HEAD = '600 12px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

/**
 * @typedef {(string | null)[]} Row
 * @typedef {{ name: string, width: number, numeric?: boolean, label?: string, tint?: string }} GridColumn
 * @typedef {{ text: string, changed?: boolean, nullish?: boolean }} CellView
 * @typedef {{
 *   columns: GridColumn[],
 *   rowCount: number,
 *   fetchPage: (page: number) => Promise<Row[]>,
 *   cell: (row: Row, col: number) => CellView,
 *   rowTint?: (row: Row) => string | null,
 *   sortState?: () => { col: number, desc: boolean } | null,
 *   onHeaderClick?: (col: number) => void,
 * }} GridOptions
 */

/** @param {string} name */
function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export class Grid {
  /** @param {HTMLElement} host @param {GridOptions} opts */
  constructor(host, opts) {
    this.host = host;
    this.opts = opts;
    this.columns = opts.columns.map((c) => ({ ...c }));
    this.rowCount = opts.rowCount;
    /** @type {LruCache<number, Row[]>} */
    this.cache = new LruCache(CACHE_PAGES);
    /** @type {Map<number, Promise<void>>} */
    this.inflight = new Map();
    this.generation = 0;
    this.virtualTop = 0;
    /** scrollTop value we set ourselves, so the scroll event does not re-derive virtualTop. */
    this.expectedScrollTop = -1;
    this.drawScheduled = false;
    /** @type {number[]} */
    this.drawMs = [];
    this.draws = 0;
    this.fetches = 0;
    /** @type {{ col: number, startX: number, startW: number } | null} */
    this.resizing = null;
    this.dpr = 1;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'grid-canvas';
    this.scroller = document.createElement('div');
    this.scroller.className = 'grid-scroller';
    this.spacer = document.createElement('div');
    this.spacer.className = 'grid-spacer';
    this.scroller.appendChild(this.spacer);
    host.append(this.canvas, this.scroller);
    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D is not available');
    this.ctx = ctx;
    this.gutter = this.gutterWidth();

    this.scroller.addEventListener('scroll', () => this.onScroll(), { passive: true });
    this.scroller.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.scroller.addEventListener('mousemove', (e) => this.onMouseMove(e));
    this.scroller.addEventListener('mousedown', (e) => this.onMouseDown(e));
    window.addEventListener('mousemove', (e) => this.onDrag(e));
    window.addEventListener('mouseup', () => (this.resizing = null));
    new ResizeObserver(() => this.layout()).observe(host);
    this.layout();
  }

  gutterWidth() {
    this.ctx.font = FONT_MONO;
    return Math.ceil(this.ctx.measureText(String(this.rowCount)).width) + 2 * PAD + 4;
  }

  get bodyHeight() {
    return Math.max(0, this.scroller.clientHeight - HEADER_H);
  }

  get contentHeight() {
    return this.rowCount * ROW_H;
  }

  /** Replace the data (new filter, sort or status); keeps column widths. @param {number} rowCount */
  reset(rowCount) {
    this.generation++;
    this.rowCount = rowCount;
    this.cache.clear();
    this.inflight.clear();
    this.gutter = this.gutterWidth();
    this.virtualTop = 0;
    this.layout();
    this.setScrollTop(0);
  }

  layout() {
    const w = this.scroller.clientWidth;
    const h = this.scroller.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.dpr = dpr;
    const totalW = this.gutter + this.columns.reduce((s, c) => s + c.width, 0);
    this.spacer.style.width = `${totalW}px`;
    this.spacer.style.height = `${HEADER_H + spacerHeight(this.contentHeight)}px`;
    this.virtualTop = Math.min(this.virtualTop, Math.max(0, this.contentHeight - this.bodyHeight));
    this.schedule();
  }

  /** @param {number} top */
  setScrollTop(top) {
    this.expectedScrollTop = Math.round(top);
    this.scroller.scrollTop = top;
  }

  onScroll() {
    const st = this.scroller.scrollTop;
    if (this.expectedScrollTop < 0 || Math.abs(st - this.expectedScrollTop) > 1) {
      this.virtualTop = scrollToVirtual(st, this.contentHeight, this.bodyHeight);
    }
    this.expectedScrollTop = -1;
    this.schedule();
  }

  /** @param {WheelEvent} e */
  onWheel(e) {
    // Native scrolling is exact while the spacer is unscaled. Once it is
    // scaled, one wheel pixel would jump many rows, so scroll virtually.
    if (spacerHeight(this.contentHeight) === this.contentHeight || e.deltaY === 0) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? ROW_H : e.deltaMode === 2 ? this.bodyHeight : 1;
    this.scrollToVirtualTop(this.virtualTop + e.deltaY * unit);
    if (e.deltaX) this.scroller.scrollLeft += e.deltaX * unit;
  }

  /** @param {number} top */
  scrollToVirtualTop(top) {
    this.virtualTop = Math.min(Math.max(0, top), Math.max(0, this.contentHeight - this.bodyHeight));
    this.setScrollTop(virtualToScroll(this.virtualTop, this.contentHeight, this.bodyHeight));
    this.schedule();
  }

  /** @param {number} row */
  scrollToRow(row) {
    this.scrollToVirtualTop(row * ROW_H);
  }

  /** @param {MouseEvent} e */
  contentX(e) {
    const rect = this.scroller.getBoundingClientRect();
    return e.clientX - rect.left + this.scroller.scrollLeft - this.gutter;
  }

  /** @param {MouseEvent} e */
  inHeader(e) {
    return e.clientY - this.scroller.getBoundingClientRect().top < HEADER_H;
  }

  /** @param {MouseEvent} e */
  onMouseMove(e) {
    if (this.resizing) return;
    const onHandle = this.inHeader(e) && resizeHandleAt(this.contentX(e), this.widths()) >= 0;
    this.scroller.style.cursor = onHandle ? 'col-resize' : this.inHeader(e) ? 'pointer' : 'default';
  }

  /** @param {MouseEvent} e */
  onMouseDown(e) {
    if (!this.inHeader(e) || e.button !== 0) return;
    const x = this.contentX(e);
    const handle = resizeHandleAt(x, this.widths());
    if (handle >= 0) {
      const col = /** @type {GridColumn} */ (this.columns[handle]);
      this.resizing = { col: handle, startX: e.clientX, startW: col.width };
      e.preventDefault();
      return;
    }
    const col = columnAt(x, this.widths());
    if (col >= 0 && this.opts.onHeaderClick) this.opts.onHeaderClick(col);
  }

  /** @param {MouseEvent} e */
  onDrag(e) {
    if (!this.resizing) return;
    const col = /** @type {GridColumn} */ (this.columns[this.resizing.col]);
    col.width = Math.max(MIN_COL, this.resizing.startW + e.clientX - this.resizing.startX);
    this.layout();
  }

  widths() {
    return this.columns.map((c) => c.width);
  }

  schedule() {
    if (this.drawScheduled) return;
    this.drawScheduled = true;
    requestAnimationFrame(() => {
      this.drawScheduled = false;
      this.draw();
    });
  }

  /** @param {number} page */
  ensurePage(page) {
    if (this.cache.has(page) || this.inflight.has(page)) return;
    const gen = this.generation;
    this.fetches++;
    const p = this.opts
      .fetchPage(page)
      .then((rows) => {
        if (gen !== this.generation) return;
        this.cache.set(page, rows);
        this.schedule();
      })
      .catch((err) => console.error('page fetch failed', page, err))
      .finally(() => {
        if (gen === this.generation) this.inflight.delete(page);
      });
    this.inflight.set(page, p);
  }

  /** @param {number} index @returns {Row | undefined} */
  rowAt(index) {
    const page = this.cache.get(Math.floor(index / PAGE_SIZE));
    return page ? page[index % PAGE_SIZE] : undefined;
  }

  draw() {
    const t0 = performance.now();
    const ctx = this.ctx;
    const dpr = this.dpr;
    const w = this.canvas.width / dpr;
    const h = this.canvas.height / dpr;
    const body = this.bodyHeight;
    const { first, end } = visibleRows(this.virtualTop, body, ROW_H, this.rowCount);
    for (const p of pagesFor(first, end, PAGE_SIZE, this.rowCount, 1)) this.ensurePage(p);

    const colors = {
      bg: cssVar('--grid-bg') || '#fff',
      alt: cssVar('--grid-alt') || '#f7f7f9',
      line: cssVar('--grid-line') || '#e3e3e8',
      text: cssVar('--grid-text') || '#1d1d22',
      muted: cssVar('--grid-muted') || '#8a8a94',
      headBg: cssVar('--grid-head-bg') || '#efeff3',
      changed: cssVar('--diff-changed') || '#ffe3a3',
    };

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, w, h);
    ctx.textBaseline = 'middle';

    const scrollX = this.scroller.scrollLeft;
    const offsetY = HEADER_H - (this.virtualTop - first * ROW_H);

    // Row backgrounds (zebra + optional status tint).
    for (let i = first; i < end; i++) {
      const y = offsetY + (i - first) * ROW_H;
      const row = this.rowAt(i);
      const tint = row && this.opts.rowTint ? this.opts.rowTint(row) : null;
      if (tint) {
        ctx.fillStyle = tint;
        ctx.fillRect(0, y, w, ROW_H);
      } else if (i % 2 === 1) {
        ctx.fillStyle = colors.alt;
        ctx.fillRect(0, y, w, ROW_H);
      }
    }

    // Cells, one clip region per column.
    let x = this.gutter - scrollX;
    for (let c = 0; c < this.columns.length; c++) {
      const col = /** @type {GridColumn} */ (this.columns[c]);
      if (x + col.width > this.gutter && x < w) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(Math.max(x, this.gutter), HEADER_H, col.width, body);
        ctx.clip();
        ctx.font = col.numeric ? FONT_MONO : FONT_TEXT;
        ctx.textAlign = col.numeric ? 'right' : 'left';
        const tx = col.numeric ? x + col.width - PAD : x + PAD;
        for (let i = first; i < end; i++) {
          const y = offsetY + (i - first) * ROW_H;
          const row = this.rowAt(i);
          if (!row) {
            ctx.fillStyle = colors.muted;
            ctx.fillText('…', tx, y + ROW_H / 2);
            continue;
          }
          const v = this.opts.cell(row, c);
          if (v.changed) {
            ctx.fillStyle = colors.changed;
            ctx.fillRect(x, y, col.width, ROW_H);
          }
          ctx.fillStyle = v.nullish ? colors.muted : colors.text;
          ctx.fillText(v.text, tx, y + ROW_H / 2);
        }
        ctx.restore();
        ctx.fillStyle = colors.line;
        ctx.fillRect(x + col.width - 1, HEADER_H, 1, body);
      }
      x += col.width;
    }

    // Row-number gutter.
    ctx.fillStyle = colors.headBg;
    ctx.fillRect(0, HEADER_H, this.gutter, body);
    ctx.font = FONT_MONO;
    ctx.textAlign = 'right';
    ctx.fillStyle = colors.muted;
    for (let i = first; i < end; i++) {
      ctx.fillText(String(i + 1), this.gutter - PAD, offsetY + (i - first) * ROW_H + ROW_H / 2);
    }
    ctx.fillStyle = colors.line;
    ctx.fillRect(this.gutter - 1, HEADER_H, 1, body);

    // Sticky header.
    ctx.fillStyle = colors.headBg;
    ctx.fillRect(0, 0, w, HEADER_H);
    const sort = this.opts.sortState ? this.opts.sortState() : null;
    x = this.gutter - scrollX;
    ctx.font = FONT_HEAD;
    ctx.textAlign = 'left';
    for (let c = 0; c < this.columns.length; c++) {
      const col = /** @type {GridColumn} */ (this.columns[c]);
      if (x + col.width > this.gutter && x < w) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(Math.max(x, this.gutter), 0, col.width, HEADER_H);
        ctx.clip();
        if (col.tint) {
          ctx.fillStyle = col.tint;
          ctx.fillRect(x, 0, col.width, HEADER_H);
        }
        ctx.fillStyle = colors.text;
        const arrow = sort && sort.col === c ? (sort.desc ? ' ▼' : ' ▲') : '';
        ctx.fillText((col.label ?? col.name) + arrow, x + PAD, HEADER_H / 2);
        ctx.restore();
        ctx.fillStyle = colors.line;
        ctx.fillRect(x + col.width - 1, 0, 1, HEADER_H);
      }
      x += col.width;
    }
    ctx.fillStyle = colors.line;
    ctx.fillRect(0, HEADER_H - 1, w, 1);

    const ms = performance.now() - t0;
    this.draws++;
    this.drawMs.push(ms);
    if (this.drawMs.length > FRAME_SAMPLES) this.drawMs.shift();
  }

  /** Draw-time statistics: CPU time spent in draw(), not end-to-end frame latency. */
  stats() {
    return {
      draws: this.draws,
      samples: this.drawMs.length,
      p50: percentile(this.drawMs, 50),
      p95: percentile(this.drawMs, 95),
      max: this.drawMs.length ? Math.max(...this.drawMs) : 0,
      cachedPages: this.cache.size,
      fetches: this.fetches,
      virtualTop: this.virtualTop,
    };
  }
}
