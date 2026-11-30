import type { TextBounds, TextIndex, TextRun } from './text';

export interface GlyphRect { left: number; top: number; width: number; height: number }
export interface TextFlow {
  writingMode: string;
  vertical: boolean;
  axis: 'horizontal' | 'vertical';
  inlineReversed: boolean;
}
export interface TextGlyph {
  start: number;
  end: number;
  rect: GlyphRect;
  flow: TextFlow;
  kind: 'glyph' | 'tcy';
}
export interface TextHit {
  offset: number;
  start: number;
  end: number;
  isTextHit: boolean;
  flow: TextFlow;
  kind: 'glyph' | 'ruby-base' | 'line-edge';
}

const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' });
const chapterCache = new WeakMap<Element, { text: string; segments: ReturnType<Intl.Segmenter['segment']> }>();
const nodeCache = new WeakMap<Text, { text: string; bounds: TextBounds[] }>();
const rtlLetters = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}\p{Script=Mandaic}]/u;
type Area = { left: number; top: number; right: number; bottom: number };
type CombineBox = { bounds: TextBounds[]; rect: GlyphRect; reversed: boolean; individual?: Map<number, GlyphRect> };
type MeasureContext = { combine: Map<Element, CombineBox | null> };

function segments(index: TextIndex) {
  const cached = chapterCache.get(index.root);
  if (cached?.text === index.text) return cached.segments;
  const result = segmenter.segment(index.text);
  chapterCache.set(index.root, { text: index.text, segments: result });
  return result;
}

function nodeBounds(node: Text): TextBounds[] {
  const cached = nodeCache.get(node);
  if (cached?.text === node.data) return cached.bounds;
  const bounds = [...segmenter.segment(node.data)].map(part => ({ start: part.index, end: part.index + part.segment.length }));
  nodeCache.set(node, { text: node.data, bounds });
  return bounds;
}

function styleOf(node: Node): CSSStyleDeclaration | undefined {
  const element = node.nodeType === 1 ? node as Element : node.parentElement;
  return element ? element.ownerDocument.defaultView?.getComputedStyle(element) : undefined;
}

function flowOf(node: Node): TextFlow {
  const style = styleOf(node);
  const writingMode = style?.writingMode || 'horizontal-tb';
  const vertical = /^(vertical|sideways)/u.test(writingMode);
  return { writingMode, vertical, axis: vertical ? 'vertical' : 'horizontal',
    inlineReversed: (style?.direction === 'rtl') !== (writingMode === 'sideways-lr') };
}

function rangeFor(index: TextIndex, start: number, end: number): Range | null {
  const first = index.runs.find(run => start >= run.start && start < run.end);
  const last = index.runs.find(run => end > run.start && end <= run.end);
  if (!first || !last || end <= start) return null;
  const range = index.root.ownerDocument.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}

function positive(rect: GlyphRect): boolean {
  return rect.width > 0 && rect.height > 0 && Object.values(rect).every(Number.isFinite);
}

function runRects(run: TextRun, start = 0, end = run.node.length): GlyphRect[] {
  if (end <= start) return [];
  const range = run.node.ownerDocument.createRange();
  range.setStart(run.node, start); range.setEnd(run.node, end);
  return Array.from(range.getClientRects()).filter(positive);
}

function proseRects(index: TextIndex, start: number, end: number): GlyphRect[] {
  const rects: GlyphRect[] = [];
  const seen = new Set<string>();
  for (const run of index.runs) {
    if (run.end <= start) continue;
    if (run.start >= end) break;
    for (const rect of runRects(run, Math.max(0, start - run.start), Math.min(run.node.length, end - run.start))) {
      const key = `${rect.left}:${rect.top}:${rect.width}:${rect.height}`;
      if (!seen.has(key)) { seen.add(key); rects.push(rect); }
    }
  }
  return rects;
}

/** The inline formatting element whose characters share one upright-combined box. */
export function textCombineElement(node: Node): Element | null {
  let result: Element | null = null;
  for (let element = node.nodeType === 1 ? node as Element : node.parentElement; element; element = element.parentElement) {
    const style = styleOf(element);
    const combine = style?.getPropertyValue('text-combine-upright') || style?.getPropertyValue('-webkit-text-combine');
    if (!combine || combine === 'none') break;
    if (/^(block|flow-root|list-item|table|flex|grid)/u.test(style?.display ?? '')) break;
    result = element;
  }
  return result;
}

function combineBox(index: TextIndex, element: Element, context: MeasureContext): CombineBox | null {
  if (context.combine.has(element)) return context.combine.get(element)!;
  const runs = index.runs.filter(run => element.contains(run.node) && run.end > run.start);
  if (!runs.length) { context.combine.set(element, null); return null; }
  const start = runs[0]!.start, end = runs.at(-1)!.end;
  const bounds: TextBounds[] = [];
  for (let part = segments(index).containing(start); part && part.index < end; part = segments(index).containing(part.index + part.segment.length)) {
    bounds.push({ start: part.index, end: part.index + part.segment.length });
  }
  const rects = proseRects(index, start, end);
  if (!rects.length || !bounds.length) { context.combine.set(element, null); return null; }
  const left = Math.min(...rects.map(rect => rect.left)), top = Math.min(...rects.map(rect => rect.top));
  const right = Math.max(...rects.map(rect => rect.left + rect.width)), bottom = Math.max(...rects.map(rect => rect.top + rect.height));
  const measured = bounds.map(bound => ({ start: bound.start, rect: proseRects(index, bound.start, bound.end)[0] }));
  const unique = new Set(measured.map(item => item.rect && `${item.rect.left}:${item.rect.top}:${item.rect.width}:${item.rect.height}`));
  const individual = measured.every(item => item.rect) && unique.size === bounds.length && bounds.length > 1
    ? new Map(measured.map(item => [item.start, item.rect!])) : undefined;
  const box = { bounds, rect: { left, top, width: right - left, height: bottom - top }, reversed: rtlLetters.test(index.text.slice(start, end)), individual };
  context.combine.set(element, box);
  return box;
}

const inlineStart = (rect: GlyphRect, flow: TextFlow) => flow.axis === 'vertical' ? rect.top : rect.left;
const inlineSize = (rect: GlyphRect, flow: TextFlow) => flow.axis === 'vertical' ? rect.height : rect.width;
const blockStart = (rect: GlyphRect, flow: TextFlow) => flow.vertical ? rect.left : rect.top;
const blockSize = (rect: GlyphRect, flow: TextFlow) => flow.vertical ? rect.width : rect.height;
const overlaps = (left: number, size: number, right: number, otherSize: number) => left < right + otherSize && left + size > right;

function glyphDirection(index: TextIndex, start: number, end: number, rect: GlyphRect, flow: TextFlow): boolean {
  const text = index.text.slice(start, end);
  // Source-neighbor geometry works across inline nodes and follows the actual
  // bidi run. A collapsed native Range can repeat the wrong RTL line edge.
  for (const forward of [true, false]) {
    const neighbor = segments(index).containing(forward ? end : start - 1);
    if (!neighbor) continue;
    const nearby = proseRects(index, neighbor.index, neighbor.index + neighbor.segment.length).find(candidate =>
      overlaps(blockStart(rect, flow), blockSize(rect, flow), blockStart(candidate, flow), blockSize(candidate, flow)));
    if (!nearby) continue;
    const delta = inlineStart(nearby, flow) + inlineSize(nearby, flow) / 2 - inlineStart(rect, flow) - inlineSize(rect, flow) / 2;
    if (Math.abs(delta) > .5) return forward ? delta < 0 : delta > 0;
  }
  if (rtlLetters.test(text)) return true;
  if (/[\p{L}\p{N}]/u.test(text) && !flow.vertical) return false;
  return flow.inlineReversed;
}

function glyphs(index: TextIndex, start: number, end: number, context: MeasureContext): TextGlyph[] {
  const result: TextGlyph[] = [];
  for (let part = segments(index).containing(start); part && part.index < end; part = segments(index).containing(part.index + part.segment.length)) {
    const a = part.index, b = a + part.segment.length;
    const run = index.runs.find(run => a >= run.start && a < run.end);
    if (!run) continue;
    const flow = flowOf(run.node);
    const combine = flow.vertical ? textCombineElement(run.node) : null;
    const box = combine && combineBox(index, combine, context);
    if (box) {
      const position = box.bounds.findIndex(bounds => bounds.start === a);
      if (position >= 0) {
        const width = box.rect.width / box.bounds.length;
        const slot = box.reversed ? box.bounds.length - position - 1 : position;
        result.push({ start: a, end: b, rect: box.individual?.get(a) ?? { left: box.rect.left + slot * width, top: box.rect.top, width, height: box.rect.height },
          flow: { ...flow, axis: 'horizontal', inlineReversed: box.reversed }, kind: 'tcy' });
        continue;
      }
    }
    for (const rect of proseRects(index, a, b)) {
      result.push({ start: a, end: b, rect, flow: { ...flow, inlineReversed: glyphDirection(index, a, b, rect, flow) }, kind: 'glyph' });
    }
  }
  return result;
}

/** Shared complete-grapheme geometry; callers should request only the needed bounds. */
export function getTextGlyphs(index: TextIndex, start: number, end: number): TextGlyph[] {
  if (start < 0 || end <= start || end > index.text.length) return [];
  return glyphs(index, start, end, { combine: new Map() });
}

function visibleArea(doc: Document): Area {
  const view = doc.defaultView, frame = view?.frameElement as HTMLElement | null | undefined;
  if (!frame) return { left: 0, top: 0, right: view?.innerWidth ?? Infinity, bottom: view?.innerHeight ?? Infinity };
  const frameRect = frame.getBoundingClientRect(), parentView = frame.ownerDocument.defaultView;
  let left = 0, top = 0, right = parentView?.innerWidth ?? Infinity, bottom = parentView?.innerHeight ?? Infinity;
  for (let parent = frame.parentElement; parent; parent = parent.parentElement) {
    const style = parentView?.getComputedStyle(parent), rect = parent.getBoundingClientRect();
    if (style && /(hidden|clip|scroll|auto)/u.test(style.overflowX || style.overflow)) { left = Math.max(left, rect.left); right = Math.min(right, rect.right); }
    if (style && /(hidden|clip|scroll|auto)/u.test(style.overflowY || style.overflow)) { top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom); }
  }
  const sx = frame.clientWidth ? frameRect.width / frame.clientWidth : 1, sy = frame.clientHeight ? frameRect.height / frame.clientHeight : 1;
  return { left: (left - frameRect.left) / sx, right: (right - frameRect.left) / sx, top: (top - frameRect.top) / sy, bottom: (bottom - frameRect.top) / sy };
}

function visible(rect: GlyphRect, area: Area): boolean {
  return positive(rect) && rect.left < area.right && rect.left + rect.width > area.left && rect.top < area.bottom && rect.top + rect.height > area.top;
}
function contains(rect: GlyphRect, x: number, y: number): boolean {
  return x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height;
}
function gap(point: number, low: number, size: number): number { return Math.max(low - point, point - low - size, 0); }
type Score = [number, number];
function score(rect: GlyphRect, flow: TextFlow, x: number, y: number): Score {
  return [gap(flow.vertical ? x : y, blockStart(rect, flow), blockSize(rect, flow)),
    gap(flow.axis === 'vertical' ? y : x, inlineStart(rect, flow), inlineSize(rect, flow))];
}
function compare(a: Score, b: Score) { return a[0] - b[0] || a[1] - b[1]; }

function textBlock(element: Element, root: Element): Element {
  for (let current: Element | null = element; current && current !== root; current = current.parentElement) {
    if (/^(block|flow-root|list-item|table-cell|flex|grid)/u.test(styleOf(current)?.display ?? '')
      || /^(p|div|li|h[1-6]|blockquote|pre)$/u.test(current.localName)) return current;
  }
  return root;
}

function rubyRuns(index: TextIndex, annotation: Element): TextRun[] {
  const ruby = annotation.closest('ruby');
  if (!ruby) return [];
  const bases = [...ruby.children].filter(element => element.localName === 'rb');
  const readings = [...ruby.querySelectorAll('rt')];
  const reading = annotation.closest('rt') ?? annotation.parentElement?.querySelector('rt');
  const position = reading ? readings.indexOf(reading) : -1;
  if (bases.length && position >= 0 && bases[position]) return index.runs.filter(run => bases[position]!.contains(run.node));
  let pending: Node[] = [];
  for (const child of ruby.childNodes) {
    if (child.nodeType === 1 && ['rt', 'rtc'].includes((child as Element).localName)) {
      if (child === annotation || (child as Element).contains(annotation) || child === reading || (reading && (child as Element).contains(reading))) {
        return index.runs.filter(run => pending.some(base => base === run.node || base.contains(run.node)));
      }
      pending = [];
    } else if (!(child.nodeType === 1 && (child as Element).localName === 'rp')) pending.push(child);
  }
  return index.runs.filter(run => ruby.contains(run.node));
}

function makeHit(index: TextIndex, glyph: TextGlyph, x: number, y: number, native: number | null, ruby: boolean): TextHit {
  const coordinate = glyph.flow.axis === 'vertical' ? y : x;
  const middle = inlineStart(glyph.rect, glyph.flow) + inlineSize(glyph.rect, glyph.flow) / 2;
  const offset = Math.abs(coordinate - middle) <= .25 && (native === glyph.start || native === glyph.end) ? native
    : (coordinate >= middle) !== glyph.flow.inlineReversed ? glyph.end : glyph.start;
  const isTextHit = (ruby || contains(glyph.rect, x, y)) && /\S/u.test(index.text.slice(glyph.start, glyph.end));
  return { offset, start: glyph.start, end: glyph.end, isTextHit, flow: glyph.flow,
    kind: ruby ? 'ruby-base' : isTextHit ? 'glyph' : 'line-edge' };
}

/** Resolve a pointer to one visible prose grapheme, including whitespace and ruby projection. */
export function resolveTextHit(doc: Document, index: TextIndex, x: number, y: number, native: number | null): TextHit | null {
  const hit = doc.elementFromPoint?.(x, y);
  if (hit && hit !== index.root && !index.root.contains(hit)) return null;
  const area = visibleArea(doc), context: MeasureContext = { combine: new Map() };
  const annotation = hit?.closest('rt,rp');
  const ruby = Boolean(annotation);
  if (!ruby && native !== null) {
    const seen = new Set<number>();
    for (const point of [native, native - 1]) {
      const part = segments(index).containing(point);
      if (!part || seen.has(part.index)) continue;
      seen.add(part.index);
      for (const glyph of glyphs(index, part.index, part.index + part.segment.length, context)) {
        if (visible(glyph.rect, area) && contains(glyph.rect, x, y)) return makeHit(index, glyph, x, y, native, false);
      }
    }
  }
  let runs: TextRun[];
  if (annotation) runs = rubyRuns(index, annotation);
  else {
    if (!hit) return null;
    const block = textBlock(hit, index.root);
    runs = index.runs.filter(run => block.contains(run.node));
  }
  let best: { glyph: TextGlyph; score: Score; center: number } | undefined;
  const roots = runs.filter(run => run.end > run.start).flatMap(run => {
    const flow = flowOf(run.node), rects = runRects(run).filter(rect => visible(rect, area));
    const nearest = rects.map(rect => ({ rect, score: score(rect, flow, x, y) })).sort((a, b) => compare(a.score, b.score))[0];
    return nearest ? [{ run, flow, nearest }] : [];
  }).sort((a, b) => compare(a.nearest.score, b.nearest.score));
  for (const { run, flow, nearest } of roots) {
    if (best && compare(nearest.score, best.score) > 0) continue;
    const bounds = nodeBounds(run.node);
    if (!bounds.length) continue;
    const measure = (first: number, last: number) => runRects(run, bounds[first]!.start, bounds[last - 1]!.end)
      .filter(rect => visible(rect, area)).map(rect => ({ rect, score: score(rect, flow, x, y) })).sort((a, b) => compare(a.score, b.score))[0];
    const search = (first: number, last: number, estimate: Score): void => {
      if (best && compare(estimate, best.score) > 0) return;
      if (last - first === 1) {
        for (const glyph of glyphs(index, run.start + bounds[first]!.start, run.start + bounds[first]!.end, context)) {
          if (!visible(glyph.rect, area)) continue;
          const candidate = score(glyph.rect, glyph.flow, x, y);
          const center = Math.abs((glyph.flow.axis === 'vertical' ? y : x) - inlineStart(glyph.rect, glyph.flow) - inlineSize(glyph.rect, glyph.flow) / 2);
          if (!best || compare(candidate, best.score) < 0 || (compare(candidate, best.score) === 0 && center < best.center)) best = { glyph, score: candidate, center };
        }
        return;
      }
      const middle = (first + last) >>> 1;
      const children = [{ first, last: middle, measured: measure(first, middle) }, { first: middle, last, measured: measure(middle, last) }]
        .filter((child): child is { first: number; last: number; measured: { rect: GlyphRect; score: Score } } => Boolean(child.measured))
        .sort((a, b) => compare(a.measured.score, b.measured.score));
      for (const child of children) search(child.first, child.last, child.measured.score);
    };
    search(0, bounds.length, nearest.score);
  }
  return best ? makeHit(index, best.glyph, x, y, native, ruby) : null;
}
