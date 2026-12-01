// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { translationUnits } from '../src/shared/translation';
import {
  boundsOfRange, caretOffsetAtPoint, hitTextAtPoint, findPhraseBounds, indexText, inferSelectionKind,
  offsetOfPoint, rangeFromOffsets, selectionParagraphBreaks, wordAtOffset,
} from '../src/renderer/reader/text';

describe('Japanese word selection', () => {
  it('selects a Japanese word inside unspaced prose', () => {
    const text = '昨日は図書館で本を読んだ。';
    const start = text.indexOf('図書館');
    expect(wordAtOffset(text, start + 1, 'ja')).toEqual({ start, end: start + 3 });
    const book = text.indexOf('本');
    expect(wordAtOffset(text, book, 'ja')).toEqual({ start: book, end: book + 1 });
  });

  it('does not select the previous word when the caret is on punctuation or space', () => {
    const text = '本、 猫。😀';
    for (const offset of [1, 2, 4, 5, 6, text.length, -1, Number.NaN, .5]) {
      expect(wordAtOffset(text, offset, 'ja')).toBeNull();
    }
  });

  it('retains UTF-16 and decomposed dakuten offsets without normalizing prose', () => {
    const text = '😀ハ\u309Aンを食べた。';
    expect(wordAtOffset(text, 3, 'ja')).toEqual({ start: 2, end: 5 });
    expect(text.slice(2, 5)).toBe('ハ\u309Aン');
  });

  it('supports Latin words in a Japanese book', () => {
    const text = '私はDeepSeekを使う。';
    const start = text.indexOf('DeepSeek');
    expect(wordAtOffset(text, start + 2, 'ja')).toEqual({ start, end: start + 8 });
  });

  it('recognizes Japanese sentence punctuation and closing quotes', () => {
    expect(inferSelectionKind('図書館', 'ja')).toBe('word');
    expect(inferSelectionKind('静かな部屋', 'ja')).toBe('phrase');
    for (const text of ['今日は雨です。', '「本を読みます！」', '『どこですか？』', '本？', '「どうした？\n」']) {
      expect(inferSelectionKind(text, 'ja')).toBe('sentence');
    }
  });

  it('recognizes multiple Japanese sentences without requiring punctuation at the selection end', () => {
    for (const text of ['雨です。家にいる', '「本です！」彼は笑う', '本？まだ読む']) {
      expect(inferSelectionKind(text, 'ja')).toBe('sentence');
    }
    expect(inferSelectionKind('静かな部屋', 'ja')).toBe('phrase');
    expect(inferSelectionKind('図書館', 'ja')).toBe('word');
  });

  it('keeps the English default behavior unchanged', () => {
    expect(inferSelectionKind('図書館へ行きました。')).toBe('word');
    expect(wordAtOffset('図書館へ行きました。', 1)).toEqual({ start: 0, end: 9 });
    expect(inferSelectionKind('give up')).toBe('phrase');
    expect(wordAtOffset("can't", 2)).toEqual({ start: 0, end: 5 });
  });
});

describe('Japanese phrase anchors', () => {
  it('finds a phrase in unspaced Japanese while retaining its surrounding prose', () => {
    const text = '今日は図書館へ行った。';
    const start = text.indexOf('図書館');
    expect(findPhraseBounds(text, '図書館', { start, end: start + 3 }, 'ja'))
      .toEqual({ start, end: start + 3 });
  });

  it('expands inflected text only around the selected occurrence', () => {
    const text = '昨日は本を読んでいた。今日も本を読んでいた。';
    const selected = text.lastIndexOf('読ん');
    const start = text.lastIndexOf('本');
    expect(findPhraseBounds(text, '本を読んでいた', { start: selected, end: selected + 2 }, 'ja'))
      .toEqual({ start, end: start + '本を読んでいた'.length });
    expect(findPhraseBounds(text, '昨日', { start: selected, end: selected + 2 }, 'ja')).toBeNull();
    expect(findPhraseBounds(text, '読む', { start: selected, end: selected + 2 }, 'ja')).toBeNull();
  });

  it('allows layout whitespace while preserving the actual DOM offsets', () => {
    const text = '彼は本を\n読んでいた。';
    const start = text.indexOf('本');
    expect(findPhraseBounds(text, '本を 読んでいた', { start, end: start + 1 }, 'ja'))
      .toEqual({ start, end: text.indexOf('。') });
  });

  it('does not match partial Latin words or cut a combining character', () => {
    expect(findPhraseBounds('forgive up', 'give up', { start: 3, end: 7 }, 'ja')).toBeNull();
    const text = '😀ハ\u309Aンを買う。';
    expect(findPhraseBounds(text, 'ハ', { start: 2, end: 3 }, 'ja')).toBeNull();
    expect(findPhraseBounds(text, 'ハ\u309Aン', { start: 2, end: 5 }, 'ja'))
      .toEqual({ start: 2, end: 5 });
  });
});

describe('Japanese ruby text indexes', () => {
  it('retains explicit empty paragraph metadata for formatting newlines in one paragraph', () => {
    document.body.innerHTML = '<p>雨です。\n家にいる</p>';
    const index = indexText(document.body, 'ja');
    const paragraphBreaks = selectionParagraphBreaks(index, 0, index.text.length);
    expect(paragraphBreaks).toEqual([]);
    expect(translationUnits(index.text, 'ja', paragraphBreaks).map(unit => unit.paragraphIndex)).toEqual([0, 0]);
    expect(translationUnits(index.text, 'ja').map(unit => unit.paragraphIndex)).toEqual([0, 1]);
  });

  it('keeps three ruby paragraphs and their UTF-16 boundaries without including annotations', () => {
    document.body.innerHTML = '<p>😀<ruby>漢字<rt>かんじ</rt></ruby>の本。</p><p>次の<em>段落</em>です。</p><p>最後の段落です。</p>';
    const index = indexText(document.body, 'ja');
    const first = '😀漢字の本。';
    const second = '次の段落です。';
    expect(index.text).toBe(first + second + '最後の段落です。');
    const start = 2;
    expect(selectionParagraphBreaks(index, start, index.text.length)).toEqual([first.length - start, first.length + second.length - start]);
    expect(selectionParagraphBreaks(index, start, first.length)).toEqual([]);
    expect(rangeFromOffsets(index, start, index.text.length)!.startOffset).toBe(0);
  });

  it('does not split inline ruby or annotations styled as blocks', () => {
    document.body.innerHTML = '<p><ruby>漢字<rt style="display:block">かんじ<br/>かんじ</rt></ruby>と<ruby>本<rp>（</rp><rt>ほん</rt><rp>）</rp></ruby>を読む。</p>';
    const index = indexText(document.body, 'ja');
    expect(index.text).toBe('漢字と本を読む。');
    expect(selectionParagraphBreaks(index, 0, index.text.length)).toEqual([]);
  });

  it('excludes ruby readings only for Japanese, retaining the existing English index', () => {
    document.body.innerHTML = '<p>😀<ruby>漢字<rp>（</rp><rt>かんじ</rt><rp>）</rp></ruby>の本。</p>';
    const japanese = indexText(document.body, 'ja');
    expect(japanese.text).toBe('😀漢字の本。');
    expect(indexText(document.body).text).toBe(document.body.textContent);
    const start = japanese.text.indexOf('漢字');
    const range = rangeFromOffsets(japanese, start, start + 2)!;
    expect(range.toString()).toBe('漢字');
    expect(boundsOfRange(japanese, range)).toEqual({ start, end: start + 2 });
    expect(offsetOfPoint(japanese, document.querySelector('rt')!.firstChild!, 1)).toBeNull();
  });

  it('maps element boundaries across ruby annotations to the same prose offsets', () => {
    document.body.innerHTML = '<p><ruby>漢字<rt>かんじ</rt></ruby>の本。</p><p>次の段落。</p>';
    const index = indexText(document.body, 'ja');
    const first = document.querySelector('p')!;
    const range = document.createRange();
    range.selectNodeContents(first);
    expect(boundsOfRange(index, range)).toEqual({ start: 0, end: '漢字の本。'.length });
    expect(offsetOfPoint(index, document.body, 1)).toBe('漢字の本。'.length);
    expect(offsetOfPoint(index, document.body, 2)).toBe(index.text.length);
    expect(offsetOfPoint(index, document.querySelector('rt')!, 0)).toBeNull();
  });
});

describe('Japanese caret geometry in horizontal RTL pagination', () => {
  const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
  const originalPosition = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
  const originalCaretRange = Object.getOwnPropertyDescriptor(document, 'caretRangeFromPoint');
  const originalHit = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  const restore = (target: object, key: string, descriptor?: PropertyDescriptor) => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  };

  afterEach(() => {
    restore(Range.prototype, 'getClientRects', originalRects);
    restore(document, 'caretPositionFromPoint', originalPosition);
    restore(document, 'caretRangeFromPoint', originalCaretRange);
    restore(document, 'elementFromPoint', originalHit);
  });

  function fixture(html = '<p style="direction:rtl">一二三四五六七八</p>', language: 'ja' | 'en' = 'ja') {
    document.body.innerHTML = html;
    const index = indexText(document.body, language);
    const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' });
    const glyphs = new Map<Text, { start: number; end: number; rect: DOMRect }[]>();
    let ordinal = 0;
    for (const run of index.runs) {
      glyphs.set(run.node, [...segmenter.segment(run.node.data)].map(segment => {
        const position = ordinal++;
        return {
          start: segment.index, end: segment.index + segment.segment.length,
          rect: new DOMRect(100 + (position % 4) * 20, 100 + Math.floor(position / 4) * 35, 20, 20),
        };
      }));
    }
    const measure = vi.fn(function (this: Range) {
      expect(this.startContainer).toBe(this.endContainer);
      const selected = (glyphs.get(this.startContainer as Text) ?? [])
        .filter(glyph => glyph.start < this.endOffset && glyph.end > this.startOffset);
      const lines = new Map<number, DOMRect>();
      for (const glyph of selected) {
        const previous = lines.get(glyph.rect.top);
        const left = Math.min(previous?.left ?? Infinity, glyph.rect.left);
        const right = Math.max(previous?.right ?? -Infinity, glyph.rect.right);
        lines.set(glyph.rect.top, new DOMRect(left, glyph.rect.top, right - left, glyph.rect.height));
      }
      return [...lines.values()];
    });
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: measure });
    let native = { offsetNode: index.runs[0]!.node, offset: index.runs[0]!.node.length };
    let hit: Element | null = document.querySelector('p');
    Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: () => native });
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => hit });
    return {
      index, measure, glyphs,
      native: (node: Text, offset: number) => { native = { offsetNode: node, offset }; },
      hit: (element: Element | null) => { hit = element; },
    };
  }

  function crossInlineFixture(html: string) {
    const setup = fixture(html);
    const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' });
    const clusters = [...segmenter.segment(setup.index.text)].map((segment, ordinal) => ({
      start: segment.index, end: segment.index + segment.segment.length,
      rect: new DOMRect(100 + ordinal * 20, 100, 20, 20),
    }));
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: function (this: Range) {
        const first = setup.index.runs.find(run => run.node === this.startContainer)!;
        const last = setup.index.runs.find(run => run.node === this.endContainer)!;
        const start = first.start + this.startOffset, end = last.start + this.endOffset;
        return clusters.filter(cluster => cluster.start < end && cluster.end > start).map(cluster => cluster.rect);
      },
    });
    return setup;
  }

  it('corrects native answers from the other end of a line using actual CJK glyph halves', () => {
    const { index, native } = fixture();
    const text = index.runs[0]!.node;
    native(text, text.length);
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(caretOffsetAtPoint(document, index, 115, 110)).toBe(1);
    native(text, 0);
    expect(caretOffsetAtPoint(document, index, 165, 110)).toBe(3);
    expect(caretOffsetAtPoint(document, index, 175, 110)).toBe(4);
    expect(caretOffsetAtPoint(document, index, 105, 145)).toBe(4);
    expect(caretOffsetAtPoint(document, index, 115, 145)).toBe(5);
  });

  it('corrects the opposite edge of a hit glyph while preserving a valid center answer', () => {
    const { index, native } = fixture();
    native(index.runs[0]!.node, 0);
    expect(caretOffsetAtPoint(document, index, 115, 110)).toBe(1);
    expect(caretOffsetAtPoint(document, index, 110, 110)).toBe(0);
    native(index.runs[0]!.node, 1);
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(caretOffsetAtPoint(document, index, 110, 110)).toBe(1);
  });

  it('keeps line-end whitespace on the visible line instead of jumping to its opposite edge', () => {
    const { index, native } = fixture();
    native(index.runs[0]!.node, 0);
    expect(caretOffsetAtPoint(document, index, 200, 110)).toBe(4);
    native(index.runs[0]!.node, 8);
    expect(caretOffsetAtPoint(document, index, 80, 145)).toBe(4);
  });

  it('never cuts surrogate pairs or combining dakuten graphemes', () => {
    const { index, native } = fixture('<p style="direction:rtl">😀ハ\u309Aン</p>');
    const text = index.runs[0]!.node;
    native(text, 1);
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(caretOffsetAtPoint(document, index, 115, 110)).toBe(2);
    native(text, 3);
    expect(caretOffsetAtPoint(document, index, 125, 110)).toBe(2);
    expect(caretOffsetAtPoint(document, index, 135, 110)).toBe(4);
  });

  it('keeps a base and combining dakuten together when inline markup separates their text nodes', () => {
    const { index, native, hit } = crossInlineFixture('<p style="direction:rtl">ハ<span>\u309A</span>ン</p>');
    expect(index.text).toBe('ハ\u309Aン');
    native(index.runs[0]!.node, 0);
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(caretOffsetAtPoint(document, index, 115, 110)).toBe(2);
    native(index.runs.at(-1)!.node, 1);
    hit(document.querySelector('span'));
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(caretOffsetAtPoint(document, index, 115, 110)).toBe(2);
  });

  it('keeps surrogate halves in separate text nodes on complete global grapheme boundaries', () => {
    const { index, native, hit } = crossInlineFixture('<p style="direction:rtl">\uD83D<span>\uDE00</span>終</p>');
    expect(index.text).toBe('😀終');
    native(index.runs[0]!.node, 0);
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(caretOffsetAtPoint(document, index, 115, 110)).toBe(2);
    native(index.runs.at(-1)!.node, 1);
    hit(document.querySelector('span'));
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(caretOffsetAtPoint(document, index, 115, 110)).toBe(2);
  });

  it('joins a ZWJ emoji split across inline elements before choosing either caret edge', () => {
    const { index, native, hit } = crossInlineFixture('<p style="direction:rtl"><span>👩</span><em>\u200D</em><b>💻</b>終</p>');
    expect(index.text).toBe('👩\u200D💻終');
    native(index.runs[0]!.node, 0);
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(caretOffsetAtPoint(document, index, 115, 110)).toBe(5);
    native(index.runs.at(-1)!.node, 1);
    hit(document.querySelector('em'));
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(caretOffsetAtPoint(document, index, 115, 110)).toBe(5);
  });

  it('projects ruby readings onto their base without indexing annotation text', () => {
    const { index, native, hit } = fixture('<p style="direction:rtl">一<ruby>二<rp>（</rp><rt>に</rt><rp>）</rp></ruby>三</p>');
    native(index.runs[0]!.node, 0);
    hit(document.querySelector('ruby'));
    expect(caretOffsetAtPoint(document, index, 125, 110)).toBe(1);
    expect(caretOffsetAtPoint(document, index, 135, 110)).toBe(2);
    hit(document.querySelector('rt'));
    expect(caretOffsetAtPoint(document, index, 125, 90)).toBe(1);
    expect(hitTextAtPoint(document, index, 135, 90)).toMatchObject({ offset: 2, start: 1, end: 2, kind: 'ruby-base' });
    hit(document.querySelector('rp'));
    expect(caretOffsetAtPoint(document, index, 125, 110)).toBe(1);
    expect(index.text).toBe('一二三');
  });

  it('respects the opposite glyph direction for Hebrew inside Japanese prose', () => {
    const { index, glyphs, native } = fixture('<p style="direction:rtl">一אב二</p>');
    const run = index.runs[0]!;
    const glyph = glyphs.get(run.node)!;
    glyph[1]!.rect = new DOMRect(140, 100, 20, 20);
    glyph[2]!.rect = new DOMRect(120, 100, 20, 20);
    native(run.node, 0);
    expect(caretOffsetAtPoint(document, index, 145, 110)).toBe(2);
    expect(caretOffsetAtPoint(document, index, 155, 110)).toBe(1);
  });

  it('uses the same correction when only caretRangeFromPoint is available', () => {
    const { index } = fixture();
    Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: undefined });
    Object.defineProperty(document, 'caretRangeFromPoint', {
      configurable: true,
      value: () => {
        const range = document.createRange();
        range.setStart(index.runs[0]!.node, 8);
        range.collapse(true);
        return range;
      },
    });
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
  });

  it('keeps the native English caret compatibility path', () => {
    const english = fixture('<p>English words remain unchanged.</p>', 'en');
    english.native(english.index.runs[0]!.node, 7);
    expect(caretOffsetAtPoint(document, english.index, 105, 110)).toBe(7);
    expect(english.measure).not.toHaveBeenCalled();
  });

  it('projects through line gaps without jumping back to a bad native caret', () => {
    const { index, native } = fixture();
    native(index.runs[0]!.node, 0);
    expect(caretOffsetAtPoint(document, index, 175, 119.9)).toBe(4);
    expect(caretOffsetAtPoint(document, index, 175, 120.1)).toBe(4);
    expect(hitTextAtPoint(document, index, 175, 127)).toMatchObject({ offset: 4, isTextHit: false, kind: 'line-edge' });
  });

  it.each(['vertical-rl', 'vertical-lr'])('resolves %s column halves and gaps using the inline Y axis', writingMode => {
    const { index, glyphs, native } = fixture(`<p style="writing-mode:${writingMode};direction:ltr">一二三四五六七八</p>`);
    const values = glyphs.get(index.runs[0]!.node)!;
    values.forEach((glyph, position) => {
      glyph.rect = new DOMRect(100 + (writingMode === 'vertical-rl' ? -1 : 1) * Math.floor(position / 4) * 35, 100 + (position % 4) * 20, 20, 20);
    });
    native(index.runs[0]!.node, 0);
    expect(caretOffsetAtPoint(document, index, 110, 165)).toBe(3);
    expect(caretOffsetAtPoint(document, index, 110, 175)).toBe(4);
    expect(hitTextAtPoint(document, index, writingMode === 'vertical-rl' ? 98 : 122, 175)).toMatchObject({ offset: 4, isTextHit: false });
  });

  it('uses neighbors across inline nodes to resolve neutral punctuation', () => {
    const { index, native, hit } = fixture('<p style="direction:rtl">一<span>。</span>二</p>');
    native(index.runs.at(-1)!.node, 1);
    hit(document.querySelector('span'));
    expect(caretOffsetAtPoint(document, index, 125, 110)).toBe(1);
    expect(caretOffsetAtPoint(document, index, 135, 110)).toBe(2);
  });

  it('searches a long text node with bounded range probes rather than measuring every glyph', () => {
    const { index, measure } = fixture(`<p style="direction:rtl">${'字'.repeat(2048)}</p>`);
    expect(caretOffsetAtPoint(document, index, 105, 110)).toBe(0);
    expect(measure.mock.calls.length).toBeLessThan(40);
  });
});
