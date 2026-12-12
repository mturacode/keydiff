import { describe, expect, it } from 'vitest';
import {
  columnAt,
  diffCell,
  LruCache,
  MAX_SPACER_PX,
  pagesFor,
  percentile,
  resizeHandleAt,
  scrollToVirtual,
  spacerHeight,
  virtualToScroll,
  visibleRows,
} from '../web/core.js';

describe('LruCache', () => {
  it('evicts the least recently used entry', () => {
    const c = new LruCache<number, string>(2);
    c.set(1, 'a');
    c.set(2, 'b');
    expect(c.get(1)).toBe('a'); // 1 is now most recent
    c.set(3, 'c');
    expect(c.has(2)).toBe(false);
    expect(c.has(1)).toBe(true);
    expect(c.size).toBe(2);
  });
  it('rejects a zero capacity', () => {
    expect(() => new LruCache(0)).toThrow();
  });
});

describe('virtual scrolling', () => {
  it('is the identity below the spacer cap', () => {
    expect(spacerHeight(10_000)).toBe(10_000);
    expect(scrollToVirtual(500, 10_000, 800)).toBe(500);
    expect(virtualToScroll(500, 10_000, 800)).toBe(500);
    expect(scrollToVirtual(99_999, 10_000, 800)).toBe(9_200);
  });

  it('scales above the cap and maps both ends exactly', () => {
    const content = 10_000_000 * 22 + 28; // 10M rows of 22px
    const view = 900;
    expect(spacerHeight(content)).toBe(MAX_SPACER_PX);
    expect(scrollToVirtual(0, content, view)).toBe(0);
    expect(scrollToVirtual(MAX_SPACER_PX - view, content, view)).toBe(content - view);
    const v = 123_456_789;
    expect(scrollToVirtual(virtualToScroll(v, content, view), content, view)).toBeCloseTo(v, 3);
  });

  it('returns 0 when content fits in the view', () => {
    expect(scrollToVirtual(50, 300, 800)).toBe(0);
    expect(virtualToScroll(50, 300, 800)).toBe(0);
  });
});

describe('visibleRows and pagesFor', () => {
  it('covers partially visible rows', () => {
    expect(visibleRows(0, 100, 22, 1000)).toEqual({ first: 0, end: 5 });
    expect(visibleRows(30, 100, 22, 1000)).toEqual({ first: 1, end: 6 });
    expect(visibleRows(21_990, 100, 22, 1000)).toEqual({ first: 999, end: 1000 });
    expect(visibleRows(0, 100, 22, 0)).toEqual({ first: 0, end: 0 });
  });

  it('lists pages with prefetch, clamped to the data', () => {
    expect(pagesFor(250, 300, 256, 10_000)).toEqual([0, 1]);
    expect(pagesFor(250, 300, 256, 10_000, 1)).toEqual([0, 1, 2]);
    expect(pagesFor(9_990, 10_000, 256, 10_000, 2)).toEqual([37, 38, 39]);
    expect(pagesFor(5, 5, 256, 10_000)).toEqual([]);
  });
});

describe('column hit testing', () => {
  const widths = [100, 50, 80];
  it('finds the column under x', () => {
    expect(columnAt(0, widths)).toBe(0);
    expect(columnAt(149, widths)).toBe(1);
    expect(columnAt(229, widths)).toBe(2);
    expect(columnAt(231, widths)).toBe(-1);
  });
  it('finds resize handles near right edges', () => {
    expect(resizeHandleAt(98, widths)).toBe(0);
    expect(resizeHandleAt(152, widths)).toBe(1);
    expect(resizeHandleAt(120, widths)).toBe(-1);
  });
});

describe('percentile', () => {
  it('uses nearest rank', () => {
    const s = [5, 1, 4, 2, 3];
    expect(percentile(s, 50)).toBe(3);
    expect(percentile(s, 95)).toBe(5);
    expect(percentile([], 50)).toBe(0);
  });
});

describe('diffCell', () => {
  // 1 key, 2 compared, 1 removed col, 1 added col
  const changed = ['changed', '01', '7', 'a', 'a', '1', '2', 'gone', 'fresh'];
  const added = ['added', null, '8', null, 'x', null, '3', null, 'new'];
  const removed = ['removed', null, '9', 'y', null, '4', null, 'old', null];
  const shape = [1, 2, 1] as const;

  it('shows old -> new only for changed cells', () => {
    expect(diffCell(changed, { kind: 'compared', index: 0 }, ...shape)).toEqual({ text: 'a', changed: false, nullish: false });
    expect(diffCell(changed, { kind: 'compared', index: 1 }, ...shape)).toEqual({ text: '1 → 2', changed: true, nullish: false });
  });
  it('shows new values for added rows and old values for removed rows', () => {
    expect(diffCell(added, { kind: 'compared', index: 0 }, ...shape).text).toBe('x');
    expect(diffCell(removed, { kind: 'compared', index: 1 }, ...shape).text).toBe('4');
  });
  it('reads keys, status and extra columns', () => {
    expect(diffCell(changed, { kind: 'key', index: 0 }, ...shape).text).toBe('7');
    expect(diffCell(changed, { kind: 'status', index: 0 }, ...shape).text).toBe('changed');
    expect(diffCell(changed, { kind: 'removedCol', index: 0 }, ...shape).text).toBe('gone');
    expect(diffCell(changed, { kind: 'addedCol', index: 0 }, ...shape).text).toBe('fresh');
    expect(diffCell(added, { kind: 'removedCol', index: 0 }, ...shape)).toEqual({ text: 'NULL', changed: false, nullish: true });
  });
});
