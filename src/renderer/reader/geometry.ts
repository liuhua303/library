import { getTextGlyphs, textCombineElement, type TextIndex } from './text';

export interface TextRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SelectionEndpoint {
  left: number;
  top: number;
  axis: 'horizontal' | 'vertical';
  writingMode: string;
  side: 'bottom' | 'left' | 'right';
}

function rectangle(rect: TextRect): TextRect {
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function underlineSide(node: Text): 'bottom' | 'left' | 'right' {
  const style = node.ownerDocument.defaultView?.getComputedStyle(node.parentElement!);
  if (!/^vertical/u.test(style?.writingMode ?? '')) return 'bottom';
  const position = style?.getPropertyValue('text-underline-position') ?? '';
  return /\bleft\b/u.test(position) ? 'left' : 'right';
}

function measuredFragments(index: TextIndex, start: number, end: number): { node: Text; rects: TextRect[] }[] {
  if (start < 0 || end <= start || end > index.text.length) return [];
  const result: { node: Text; rects: TextRect[] }[] = [];
  const combined = new Set<Element>();
  for (const run of index.runs) {
    if (run.end <= start) continue;
    if (run.start >= end) break;
    const combine = textCombineElement(run.node);
    if (combine) {
      if (combined.has(combine)) continue;
      combined.add(combine);
      const runs = index.runs.filter(candidate => combine.contains(candidate.node) && candidate.start < end && candidate.end > start);
      const from = Math.max(start, runs[0]!.start);
      const to = Math.min(end, runs.at(-1)!.end);
      // A combined upright box can give every character the same native rect.
      // Use the same character slots as pointer hit testing, then unite them so
      // a complete combined word does not gain internal decoration lines.
      result.push({ node: run.node, rects: unionRects(getTextGlyphs(index, from, to).map(glyph => rectangle(glyph.rect))) });
      continue;
    }
    const range = run.node.ownerDocument.createRange();
    range.setStart(run.node, Math.max(start, run.start) - run.start);
    range.setEnd(run.node, Math.min(end, run.end) - run.start);
    result.push({ node: run.node, rects: Array.from(range.getClientRects())
      .filter(rect => rect.width > 0 && rect.height > 0).map(rectangle) });
  }
  return result;
}

/** Measure selected characters, never a selected element's padding or border box. */
export function textClientRects(index: TextIndex, start: number, end: number): TextRect[] {
  return measuredFragments(index, start, end).flatMap(fragment => fragment.rects);
}

/** Already-thin paint rectangles: callers must not apply a second bottom edge. */
export function textMarkRects(index: TextIndex, start: number, end: number, thickness = 2): TextRect[] {
  if (!Number.isFinite(thickness) || thickness <= 0) return [];
  return measuredFragments(index, start, end).flatMap(({ node, rects }) => {
    const side = underlineSide(node);
    return rects.map(rect => side === 'bottom'
      ? { left: rect.left, top: rect.top + rect.height - Math.min(thickness, rect.height), width: rect.width, height: Math.min(thickness, rect.height) }
      : { left: side === 'left' ? rect.left : rect.left + rect.width - Math.min(thickness, rect.width), top: rect.top, width: Math.min(thickness, rect.width), height: rect.height });
  });
}

/** Measure the actual endpoint graphemes, rather than a whole text-run fragment. */
export function selectionEndpoints(index: TextIndex, start: number, end: number): { start: SelectionEndpoint; end: SelectionEndpoint } | null {
  if (start < 0 || end <= start || end > index.text.length) return null;
  const first = getTextGlyphs(index, start, Math.min(end, start + 1))[0];
  const last = getTextGlyphs(index, Math.max(start, end - 1), end).at(-1);
  if (!first || !last) return null;
  const point = (glyph: typeof first, atEnd: boolean): SelectionEndpoint => {
    const { rect, flow } = glyph;
    if (flow.axis === 'horizontal') {
      return { left: rect.left + (atEnd !== flow.inlineReversed ? rect.width : 0), top: rect.top + rect.height,
        axis: 'horizontal', writingMode: flow.writingMode, side: 'bottom' };
    }
    const run = index.runs.find(candidate => candidate.start <= glyph.start && candidate.end > glyph.start);
    const side = run ? underlineSide(run.node) : 'right';
    return { left: side === 'left' ? rect.left : rect.left + rect.width,
      top: rect.top + (atEnd !== flow.inlineReversed ? rect.height : 0),
      axis: 'vertical', writingMode: flow.writingMode, side: side === 'bottom' ? 'right' : side };
  };
  return { start: point(first, false), end: point(last, true) };
}

/** Exact union in horizontal bands: translucent selection pixels are painted once. */
export function unionRects(input: TextRect[]): TextRect[] {
  const rects = input.filter(rect => Object.values(rect).every(Number.isFinite) && rect.width > 0 && rect.height > 0);
  const edges = [...new Set(rects.flatMap(rect => [rect.top, rect.top + rect.height]))].sort((a, b) => a - b);
  const result: TextRect[] = [];
  let previous = new Map<string, TextRect>();
  for (let index = 0; index + 1 < edges.length; index++) {
    const top = edges[index];
    const bottom = edges[index + 1];
    const spans = rects.filter(rect => rect.top < bottom && rect.top + rect.height > top)
      .map(rect => ({ left: rect.left, right: rect.left + rect.width }))
      .sort((a, b) => a.left - b.left || a.right - b.right);
    const intervals: { left: number; right: number }[] = [];
    for (const span of spans) {
      const last = intervals.at(-1);
      if (last && span.left <= last.right) last.right = Math.max(last.right, span.right);
      else intervals.push({ ...span });
    }
    const current = new Map<string, TextRect>();
    for (const span of intervals) {
      const key = `${span.left}:${span.right}`;
      let rect = previous.get(key);
      if (rect && rect.top + rect.height === top) rect.height = bottom - rect.top;
      else {
        rect = { left: span.left, top, width: span.right - span.left, height: bottom - top };
        result.push(rect);
      }
      current.set(key, rect);
    }
    previous = current;
  }
  return result;
}
