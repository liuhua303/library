import { resolveTextHit, type TextHit } from './glyph';
export { getTextGlyphs, textCombineElement } from './glyph';
export type { TextGlyph, TextFlow, TextHit } from './glyph';
import type { SelectionKind, SourceLanguage } from '../../shared/types';
import { hasMultipleSentences } from '../../shared/translation';

export interface TextRun {
  node: Text;
  start: number;
  end: number;
}

export interface TextIndex {
  root: Element;
  text: string;
  runs: TextRun[];
  language?: SourceLanguage;
}

export interface TextBounds {
  start: number;
  end: number;
}

/** Offsets deliberately include original whitespace and use UTF-16, like DOM Range. */
export function indexText(root: Element, language: SourceLanguage = 'en'): TextIndex {
  const walker = root.ownerDocument.createTreeWalker(root, 4);
  const runs: TextRun[] = [];
  let text = '';
  let current: Node | null;
  while ((current = walker.nextNode())) {
    const node = current as Text;
    // Ruby readings annotate their base text; they are not a second occurrence
    // of the prose. Existing English indexes retain their original offset rules.
    if (language === 'ja' && node.parentElement?.closest('rt, rp')) continue;
    const start = text.length;
    text += node.data;
    runs.push({ node, start, end: text.length });
  }
  return language === 'ja' ? { root, text, runs, language } : { root, text, runs };
}

export function offsetOfPoint(index: TextIndex, node: Node, offset: number): number | null {
  if (node !== index.root && !index.root.contains(node)) return null;
  if (index.language === 'ja' && node.nodeType === 1 && (node as Element).closest('rt, rp')) return null;
  if (node.nodeType === 3) {
    const run = index.runs.find((item) => item.node === node);
    return run ? run.start + Math.max(0, Math.min(offset, run.end - run.start)) : null;
  }
  const range = index.root.ownerDocument.createRange();
  range.selectNodeContents(index.root);
  try {
    range.setEnd(node, offset);
    if (index.language === 'ja') {
      // An element boundary lies between complete text runs. DOM Range's string
      // also contains ruby annotations, so count only the indexed prose runs.
      let end = 0;
      for (const run of index.runs) {
        if (range.comparePoint(run.node, run.node.data.length) > 0) break;
        end = run.end;
      }
      return end;
    }
    return range.toString().length;
  } catch {
    return null;
  }
}

export function boundsOfRange(index: TextIndex, range: Range): TextBounds | null {
  const start = offsetOfPoint(index, range.startContainer, range.startOffset);
  const end = offsetOfPoint(index, range.endContainer, range.endOffset);
  if (start === null || end === null || end <= start) return null;
  return trimBounds(index.text, { start, end });
}

export function trimBounds(text: string, bounds: TextBounds): TextBounds | null {
  const raw = text.slice(bounds.start, bounds.end);
  const leading = raw.length - raw.trimStart().length;
  const trailing = raw.length - raw.trimEnd().length;
  const start = bounds.start + leading;
  const end = bounds.end - trailing;
  return end > start ? { start, end } : null;
}

export function rangeFromOffsets(index: TextIndex, start: number, end: number): Range | null {
  if (start < 0 || end < start || end > index.text.length || index.runs.length === 0) return null;
  const first = index.runs.find((run) => start >= run.start && start < run.end)
    ?? (start === index.text.length ? index.runs[index.runs.length - 1] : undefined);
  const last = index.runs.find((run) => end > run.start && end <= run.end)
    ?? (end === 0 ? index.runs[0] : undefined);
  if (!first || !last) return null;
  const range = index.root.ownerDocument.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}

/** Preserve paragraph structure separately, without inserting characters into persistent anchors. */
export function selectionParagraphBreaks(index: TextIndex, start: number, end: number): number[] {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > index.text.length || end <= start) return [];
  const runs = new Map(index.runs.map(run => [run.node, run]));
  const selectionRange = rangeFromOffsets(index, start, end);
  if (!selectionRange) return [];
  const boundaries = new Set<number>();
  const blockTags = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/;
  const blockDisplays = new Set(['block', 'flow-root', 'list-item', 'table', 'table-row', 'table-cell', 'flex', 'grid']);
  let offset = 0;
  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const run = runs.get(node as Text);
      if (run) offset = run.end;
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const tag = element.localName.toUpperCase();
    // Excluded ruby annotations must not introduce boundaries either.
    if (index.language === 'ja' && /^(RT|RP)$/.test(tag)) return;
    const selected = selectionRange.intersectsNode(element);
    const display = selected ? element.ownerDocument.defaultView?.getComputedStyle(element).display : '';
    const block = selected && element !== index.root && (display ? blockDisplays.has(display) : blockTags.test(tag));
    if (block || (selected && tag === 'BR')) boundaries.add(offset);
    for (const child of element.childNodes) visit(child);
    if (block) boundaries.add(offset);
  };
  visit(index.root);

  const breaks: number[] = [];
  let previous = start;
  for (const boundary of [...boundaries].sort((left, right) => left - right)) {
    let position = boundary;
    // Entering and leaving adjacent blocks can surround only formatting whitespace.
    // Keep one cut at the next prose character rather than producing an empty part.
    while (position < end && /\s/u.test(index.text[position]!)) position += 1;
    if (position <= previous || position >= end || !index.text.slice(previous, position).trim()) continue;
    breaks.push(position - start);
    previous = position;
  }
  return breaks;
}

const japaneseWords = new Intl.Segmenter('ja', { granularity: 'word' });
const japaneseGraphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' });

export function wordAtOffset(text: string, offset: number, language: SourceLanguage = 'en'): TextBounds | null {
  if (language === 'ja') {
    if (!Number.isInteger(offset) || offset < 0 || offset >= text.length) return null;
    const segment = japaneseWords.segment(text).containing(offset);
    return segment?.isWordLike ? { start: segment.index, end: segment.index + segment.segment.length } : null;
  }
  const words = text.matchAll(/[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*/gu);
  for (const match of words) {
    const start = match.index;
    const end = start + match[0].length;
    if (offset >= start && offset <= end) return { start, end };
    if (start > offset) break;
  }
  return null;
}

export function inferSelectionKind(text: string, language: SourceLanguage = 'en'): SelectionKind {
  const internalSentenceEnd = hasMultipleSentences(text, language);
  if (language === 'ja') {
    const words = [...japaneseWords.segment(text)].filter(segment => segment.isWordLike);
    if (internalSentenceEnd || /[。！？.!?][\s」』”"'）)\]】〉》〕〗〙〛]*$/u.test(text) || words.length >= 8) return 'sentence';
    return words.length <= 1 ? 'word' : 'phrase';
  }
  const words = text.match(/[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*/gu) ?? [];
  if (words.length <= 1) return 'word';
  return internalSentenceEnd || /[.!?][”"')\]]*\s*$/.test(text) || words.length >= 8 ? 'sentence' : 'phrase';
}

export function selectionContext(text: string, start: number, end: number): { text: string; startOffset: number } {
  const desiredStart = Math.max(0, start - 850);
  const desiredEnd = Math.min(text.length, end + 850);
  return { text: text.slice(desiredStart, desiredEnd), startOffset: desiredStart };
}

export function findPhraseBounds(
  text: string,
  phrase: string,
  original: TextBounds,
  language: SourceLanguage = 'en',
): TextBounds | null {
  const parts = phrase.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  const escaped = parts.map((part) => part.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&'));
  const expression = new RegExp(escaped.join('\\s+'), 'giu');
  const graphemes = language === 'ja' ? japaneseGraphemes.segment(text) : null;
  for (const match of text.matchAll(expression)) {
    const start = match.index;
    const end = start + match[0].length;
    if (start > original.start || end < original.end) continue;
    if (graphemes && (graphemes.containing(start)?.index !== start
      || (end < text.length && graphemes.containing(end)?.index !== end))) continue;
    const before = text[start - 1] ?? '';
    const after = text[end] ?? '';
    const boundaryLetters = language === 'ja' ? /\p{Script=Latin}/u : /[\p{L}\p{M}]/u;
    if (boundaryLetters.test(match[0][0] ?? '') && boundaryLetters.test(before)) continue;
    if (boundaryLetters.test(match[0].at(-1) ?? '') && boundaryLetters.test(after)) continue;
    return { start, end };
  }
  return null;
}

export function sameChapter(left: string, right: string): boolean {
  const clean = (href: string) => {
    let value = href.split('#')[0].split('?')[0].replace(/^\.\//, '');
    try { value = decodeURIComponent(value); } catch { /* Preserve malformed original hrefs. */ }
    return value;
  };
  return clean(left) === clean(right);
}

function nativeCaretOffset(doc: Document, index: TextIndex, x: number, y: number): number | null {
  const compatible = doc as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const point = compatible.caretPositionFromPoint?.(x, y);
  const range = point ? null : compatible.caretRangeFromPoint?.(x, y);
  return point ? offsetOfPoint(index, point.offsetNode, point.offset)
    : range ? offsetOfPoint(index, range.startContainer, range.startOffset) : null;
}

/** Clicks can distinguish real text from a drag endpoint projected through whitespace. */
export function hitTextAtPoint(doc: Document, index: TextIndex, x: number, y: number): TextHit | null {
  return resolveTextHit(doc, index, x, y, nativeCaretOffset(doc, index, x, y));
}

export function caretOffsetAtPoint(doc: Document, index: TextIndex, x: number, y: number): number | null {
  const native = nativeCaretOffset(doc, index, x, y);
  return index.language === 'ja' ? resolveTextHit(doc, index, x, y, native)?.offset ?? null : native;
}
