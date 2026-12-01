import { describe, expect, it } from 'vitest';
import {
  selectionFocusEdge, selectionForAdjustment, selectionSnapshot, withSelectionFocus,
} from '../src/renderer/reader/selection';

describe('canonical anchor and focus selection', () => {
  it('derives the same text for forward and backward gestures without changing their endpoints', () => {
    const text = '前半と選択範囲と後半';
    const forward = { anchor: 3, focus: 7 }, backward = { anchor: 7, focus: 3 };
    expect(selectionSnapshot(text, forward)).toEqual({ start: 3, end: 7, text: '選択範囲' });
    expect(selectionSnapshot(text, backward)).toEqual(selectionSnapshot(text, forward));
    expect(forward).toEqual({ anchor: 3, focus: 7 });
    expect(backward).toEqual({ anchor: 7, focus: 3 });
  });

  it('crosses the fixed endpoint, collapses temporarily, and reverses again naturally', () => {
    const text = '一二三四五六七八九十';
    const initial = { anchor: 6, focus: 10 };
    const reversed = withSelectionFocus(initial, 2);
    expect(reversed).toEqual({ anchor: 6, focus: 2 });
    expect(selectionSnapshot(text, reversed)).toEqual({ start: 2, end: 6, text: '三四五六' });
    expect(selectionFocusEdge(reversed)).toBe('start');
    const collapsed = withSelectionFocus(reversed, 6);
    expect(selectionSnapshot(text, collapsed)).toBeNull();
    const restored = withSelectionFocus(collapsed, 9);
    expect(selectionSnapshot(text, restored)).toEqual({ start: 6, end: 9, text: '七八九' });
    expect(selectionFocusEdge(restored)).toBe('end');
    expect(initial).toEqual({ anchor: 6, focus: 10 });
  });

  it('fixes the opposite endpoint for either adjustment entry point', () => {
    const snapshot = { start: 2, end: 8 };
    expect(selectionForAdjustment(snapshot, 'start')).toEqual({ anchor: 8, focus: 2 });
    expect(selectionForAdjustment(snapshot, 'end')).toEqual({ anchor: 2, focus: 8 });
    expect(selectionFocusEdge(selectionForAdjustment(snapshot, 'start'))).toBe('start');
    expect(selectionFocusEdge(selectionForAdjustment(snapshot, 'end'))).toBe('end');
  });

  it('does not manufacture a one-code-unit range while reversing across an emoji', () => {
    const text = '前😀後';
    const initial = selectionForAdjustment({ start: 1, end: 3 }, 'end');
    expect(selectionSnapshot(text, withSelectionFocus(initial, 1))).toBeNull();
    expect(selectionSnapshot(text, withSelectionFocus(initial, 0))).toEqual({ start: 0, end: 1, text: '前' });
    expect(selectionFocusEdge(withSelectionFocus(initial, 0))).toBe('start');
    expect(selectionSnapshot(text, withSelectionFocus(initial, 3))).toEqual({ start: 1, end: 3, text: '😀' });
  });

  it.each(['😀', 'ハ\u309A', '👩\u200D💻', '🇯🇵'])('retains complete %s graphemes', grapheme => {
    const text = `前${grapheme}後`;
    expect(selectionSnapshot(text, { anchor: 1, focus: 1 + grapheme.length }))
      .toEqual({ start: 1, end: 1 + grapheme.length, text: grapheme });
    for (let offset = 2; offset < 1 + grapheme.length; offset += 1) {
      expect(selectionSnapshot(text, { anchor: 1, focus: offset })).toBeNull();
      expect(selectionSnapshot(text, { anchor: offset, focus: 1 + grapheme.length })).toBeNull();
    }
  });

  it.each([-1, .5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER])('rejects invalid offset %s', offset => {
    expect(selectionSnapshot('abc', { anchor: offset, focus: 3 })).toBeNull();
    expect(selectionSnapshot('abc', { anchor: 0, focus: offset })).toBeNull();
  });

  it('rejects out-of-text endpoints and leaves collapsed selections empty', () => {
    expect(selectionSnapshot('abc', { anchor: 0, focus: 4 })).toBeNull();
    expect(selectionSnapshot('abc', { anchor: 2, focus: 2 })).toBeNull();
    expect(selectionSnapshot('', { anchor: 0, focus: 0 })).toBeNull();
  });
});

describe('one trimmed snapshot for display, copy and collection', () => {
  it('trims complete whitespace graphemes at both boundaries while retaining original UTF-16 offsets', () => {
    const text = '\u3000\r\n 😀ハ\u309A \n\t';
    const start = text.indexOf('😀'), end = text.indexOf('ハ') + 2;
    const forward = selectionSnapshot(text, { anchor: 0, focus: text.length });
    const backward = selectionSnapshot(text, { anchor: text.length, focus: 0 });
    expect(forward).toEqual({ start, end, text: '😀ハ\u309A' });
    expect(backward).toEqual(forward);
    expect(text.slice(forward!.start, forward!.end)).toBe(forward!.text);
  });

  it('retains internal whitespace and paragraph breaks verbatim', () => {
    const text = ' \n英 語\n日 文\t ';
    const snapshot = selectionSnapshot(text, { anchor: 0, focus: text.length });
    expect(snapshot).toEqual({ start: 2, end: 9, text: '英 語\n日 文' });
  });

  it('retains a whitespace-base grapheme carrying a visible combining mark', () => {
    const text = ' \u0301本 \u0300';
    expect(selectionSnapshot(text, { anchor: 0, focus: text.length }))
      .toEqual({ start: 0, end: text.length, text });
  });

  it('returns no snapshot when the selected complete graphemes contain only whitespace', () => {
    const text = '\t\r\n\u3000 ';
    expect(selectionSnapshot(text, { anchor: 0, focus: text.length })).toBeNull();
    expect(selectionSnapshot(text, { anchor: text.length, focus: 0 })).toBeNull();
  });
});
