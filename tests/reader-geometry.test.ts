// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { selectionEndpoints, textClientRects, textMarkRects, unionRects, type TextRect } from '../src/renderer/reader/geometry';
import { indexText, rangeFromOffsets } from '../src/renderer/reader/text';

const overlapArea = (a: TextRect, b: TextRect) =>
  Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left))
  * Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
const contains = (rect: TextRect, x: number, y: number) =>
  x > rect.left && x < rect.left + rect.width && y > rect.top && y < rect.top + rect.height;

describe('non-overlapping selection paint', () => {
  it('paints duplicate and nested fragments once', () => {
    const output = unionRects([
      { left: 12, top: 4, width: 100, height: 20 },
      { left: 12, top: 4, width: 100, height: 20 },
      { left: 20, top: 6, width: 30, height: 15 },
    ]);
    expect(output).toEqual([{ left: 12, top: 4, width: 100, height: 20 }]);
  });

  it('preserves line gaps and paragraph indentation', () => {
    const input = [
      { left: 30, top: 0, width: 70, height: 20 },
      { left: 100, top: 0, width: 45, height: 20 },
      { left: 0, top: 35, width: 120, height: 20 },
      { left: 28, top: 84, width: 90, height: 20 },
    ];
    expect(unionRects(input)).toEqual([
      { left: 30, top: 0, width: 115, height: 20 },
      { left: 0, top: 35, width: 120, height: 20 },
      { left: 28, top: 84, width: 90, height: 20 },
    ]);
  });

  it('keeps exact coverage when different font heights overlap', () => {
    const input = [
      { left: 0, top: 10, width: 70, height: 20 },
      { left: 45, top: 2, width: 55, height: 32 },
      { left: 90, top: 11, width: 60, height: 18 },
      { left: 12, top: 50, width: 65, height: 20 },
    ];
    const output = unionRects(input);
    for (let index = 0; index < output.length; index++) {
      for (let other = index + 1; other < output.length; other++) expect(overlapArea(output[index], output[other])).toBe(0);
    }
    for (let y = 0.5; y < 76; y++) for (let x = 0.5; x < 155; x++) {
      expect(output.some(rect => contains(rect, x, y))).toBe(input.some(rect => contains(rect, x, y)));
    }
  });

  it('ignores empty and invalid rectangles', () => {
    expect(unionRects([
      { left: 0, top: 0, width: 0, height: 20 },
      { left: Number.NaN, top: 0, width: 20, height: 20 },
      { left: 0, top: 0, width: 20, height: -1 },
    ])).toEqual([]);
  });
});

const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
afterEach(() => {
  if (originalRects) Object.defineProperty(Range.prototype, 'getClientRects', originalRects);
  else Reflect.deleteProperty(Range.prototype, 'getClientRects');
});

it('measures only selected characters across nested inline and block elements, without changing anchors', () => {
  document.body.innerHTML = '<p>Skip <span>first <em>line</em></span> ending.</p><p style="text-indent:30px"><a id="page"></a>Second <strong>part</strong> untouched.</p>';
  const before = document.body.innerHTML;
  const index = indexText(document.body);
  const start = index.text.indexOf('first') + 2;
  const end = index.text.indexOf('part') + 2;
  const measured: string[] = [];
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: function (this: Range) {
      expect(this.startContainer.nodeType).toBe(Node.TEXT_NODE);
      expect(this.endContainer).toBe(this.startContainer);
      measured.push(this.toString());
      return [new DOMRect(10, measured.length * 35, this.toString().length * 8, 20)];
    },
  });
  const rects = textClientRects(index, start, end);
  expect(measured.join('')).toBe(index.text.slice(start, end));
  expect(measured[0]).toBe('rst ');
  expect(measured.at(-1)).toBe('pa');
  expect(rects.length).toBe(measured.length);
  expect(document.body.innerHTML).toBe(before);
  expect(rangeFromOffsets(index, start, end)?.toString()).toBe(measured.join(''));
});

function mockGlyphs(index: ReturnType<typeof indexText>, glyphs: { start: number; end: number; rect: DOMRect }[]) {
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: function (this: Range) {
      const first = index.runs.find(run => run.node === this.startContainer)!;
      const last = index.runs.find(run => run.node === this.endContainer)!;
      const start = first.start + this.startOffset, end = last.start + this.endOffset;
      return glyphs.filter(glyph => glyph.start < end && glyph.end > start).map(glyph => glyph.rect);
    },
  });
}

describe('writing-mode aware selection geometry', () => {
  it.each(['vertical-rl', 'vertical-lr'])('places %s endpoints on the actual first and last glyphs, and marks on the default Japanese right side', writingMode => {
    document.body.innerHTML = `<p style="writing-mode:${writingMode};direction:ltr">甲乙丙丁</p>`;
    const index = indexText(document.body, 'ja');
    mockGlyphs(index, [
      { start: 0, end: 1, rect: new DOMRect(100, 20, 20, 20) },
      { start: 1, end: 2, rect: new DOMRect(100, 40, 20, 20) },
      { start: 2, end: 3, rect: new DOMRect(60, 20, 20, 20) },
      { start: 3, end: 4, rect: new DOMRect(60, 40, 20, 20) },
    ]);
    expect(selectionEndpoints(index, 0, 4)).toEqual({
      start: { left: 120, top: 20, axis: 'vertical', writingMode, side: 'right' },
      end: { left: 80, top: 60, axis: 'vertical', writingMode, side: 'right' },
    });
    expect(textMarkRects(index, 0, 2)).toEqual([
      { left: 118, top: 20, width: 2, height: 20 },
      { left: 118, top: 40, width: 2, height: 20 },
    ]);
  });

  it.each(['vertical-rl', 'vertical-lr'])('respects an author-specified left underline for %s', writingMode => {
    document.body.innerHTML = `<p style="writing-mode:${writingMode};text-underline-position:left">甲乙</p>`;
    const index = indexText(document.body, 'ja');
    mockGlyphs(index, [{ start: 0, end: 1, rect: new DOMRect(40, 10, 20, 20) }, { start: 1, end: 2, rect: new DOMRect(40, 30, 20, 20) }]);
    expect(textMarkRects(index, 0, 1)).toEqual([{ left: 40, top: 10, width: 2, height: 20 }]);
    expect(selectionEndpoints(index, 0, 2)).toMatchObject({ start: { left: 40, top: 10, side: 'left' }, end: { left: 40, top: 50, side: 'left' } });
  });

  it('keeps horizontal marks below the text and uses the local RTL glyph direction for endpoints', () => {
    document.body.innerHTML = '<p style="writing-mode:horizontal-tb;direction:rtl">אב</p>';
    const index = indexText(document.body, 'ja');
    mockGlyphs(index, [{ start: 0, end: 1, rect: new DOMRect(40, 20, 20, 20) }, { start: 1, end: 2, rect: new DOMRect(20, 20, 20, 20) }]);
    expect(selectionEndpoints(index, 0, 2)).toEqual({
      start: { left: 60, top: 40, axis: 'horizontal', writingMode: 'horizontal-tb', side: 'bottom' },
      end: { left: 20, top: 40, axis: 'horizontal', writingMode: 'horizontal-tb', side: 'bottom' },
    });
    expect(textMarkRects(index, 0, 1)).toEqual([{ left: 40, top: 38, width: 20, height: 2 }]);
  });

  it('reads endpoint flow locally for mixed horizontal and vertical elements', () => {
    document.body.innerHTML = '<p style="writing-mode:vertical-rl">甲<span style="writing-mode:horizontal-tb;direction:ltr">AB</span></p>';
    const index = indexText(document.body, 'ja');
    mockGlyphs(index, [
      { start: 0, end: 1, rect: new DOMRect(100, 10, 20, 20) },
      { start: 1, end: 2, rect: new DOMRect(60, 50, 10, 20) },
      { start: 2, end: 3, rect: new DOMRect(70, 50, 10, 20) },
    ]);
    expect(selectionEndpoints(index, 0, 3)).toMatchObject({
      start: { left: 120, top: 10, axis: 'vertical', writingMode: 'vertical-rl' },
      end: { left: 80, top: 70, axis: 'horizontal', writingMode: 'horizontal-tb' },
    });
  });

  it('uses the shared TCY character slots for partial highlighters, endpoints, and saved marks', () => {
    document.body.innerHTML = '<p style="writing-mode:vertical-rl"><span style="writing-mode:vertical-rl;text-combine-upright:all;direction:ltr">12</span></p>';
    const index = indexText(document.body, 'ja');
    const box = new DOMRect(100, 20, 20, 20);
    mockGlyphs(index, [{ start: 0, end: 1, rect: box }, { start: 1, end: 2, rect: box }]);
    document.querySelector('span')!.getBoundingClientRect = () => box;
    expect(textClientRects(index, 0, 1)).toEqual([{ left: 100, top: 20, width: 10, height: 20 }]);
    expect(textClientRects(index, 1, 2)).toEqual([{ left: 110, top: 20, width: 10, height: 20 }]);
    expect(selectionEndpoints(index, 0, 1)).toEqual({
      start: { left: 100, top: 40, axis: 'horizontal', writingMode: 'vertical-rl', side: 'bottom' },
      end: { left: 110, top: 40, axis: 'horizontal', writingMode: 'vertical-rl', side: 'bottom' },
    });
    expect(textMarkRects(index, 0, 1)).toEqual([{ left: 108, top: 20, width: 2, height: 20 }]);
    expect(textMarkRects(index, 0, 2)).toEqual([{ left: 118, top: 20, width: 2, height: 20 }]);
  });

  it('keeps invalid geometry and thickness requests empty', () => {
    document.body.innerHTML = '<p>甲乙</p>';
    const index = indexText(document.body, 'ja');
    expect(selectionEndpoints(index, -1, 2)).toBeNull();
    expect(selectionEndpoints(index, 0, 0)).toBeNull();
    expect(textMarkRects(index, 0, 3)).toEqual([]);
    expect(textMarkRects(index, 0, 2, 0)).toEqual([]);
    expect(textMarkRects(index, 0, 2, Number.NaN)).toEqual([]);
  });
});
