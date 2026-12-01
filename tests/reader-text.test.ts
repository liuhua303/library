// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { translationUnits } from '../src/shared/translation';
import {
  boundsOfRange, findPhraseBounds, indexText, inferSelectionKind,
  rangeFromOffsets, sameChapter, selectionContext, selectionParagraphBreaks, wordAtOffset,
} from '../src/renderer/reader/text';

describe('persistent chapter text anchors', () => {
  it('retains whitespace and offsets across nested inline elements and UTF-16 characters', () => {
    document.body.innerHTML = '<p> A 😀 <em>give</em> up\n now.</p><p>Afterwards.</p>';
    const index = indexText(document.body);
    expect(index.text).toBe(document.body.textContent);
    const start = index.text.indexOf('give');
    const end = index.text.indexOf('now') + 3;
    const range = rangeFromOffsets(index, start, end)!;
    expect(range.toString()).toBe('give up\n now');
    expect(boundsOfRange(index, range)).toEqual({ start, end });
  });

  it('recreates the same logical range after markup changes without relying on page pixels', () => {
    document.body.innerHTML = '<p>Never <em>give up</em> hope.</p>';
    const first = indexText(document.body);
    const start = first.text.indexOf('give');
    document.body.innerHTML = '<p>Never <span>give</span> <b>up</b> hope.</p>';
    const second = indexText(document.body);
    expect(rangeFromOffsets(second, start, start + 7)!.toString()).toBe('give up');
  });

  it('finds only the phrase containing the selected occurrence', () => {
    const text = 'They give up early. We do not give up now.';
    const start = text.lastIndexOf('give');
    expect(findPhraseBounds(text, 'give up', { start, end: start + 4 }))
      .toEqual({ start, end: start + 7 });
    expect(findPhraseBounds(text, 'not give', { start, end: start + 4 }))
      .toEqual({ start: start - 4, end: start + 4 });
    expect(findPhraseBounds(text, 'early', { start, end: start + 4 })).toBeNull();
  });

  it('handles layout whitespace without expanding into part of another word', () => {
    const text = 'A forgiven upbringing. Never give \n up.';
    const start = text.lastIndexOf('give');
    expect(findPhraseBounds(text, 'give up', { start, end: start + 4 }))
      .toEqual({ start, end: text.lastIndexOf('.') });
    expect(findPhraseBounds('forgive up', 'give up', { start: 3, end: 7 })).toBeNull();
  });

  it('creates context whose start offset maps back exactly to the chapter', () => {
    const text = ' \n'.repeat(600) + 'give up' + '\n More.';
    const start = text.indexOf('give');
    const context = selectionContext(text, start, start + 4);
    expect(text.slice(context.startOffset, context.startOffset + context.text.length)).toBe(context.text);
    expect(context.text.slice(start - context.startOffset, start - context.startOffset + 4)).toBe('give');
  });
});

describe('selected paragraph boundaries', () => {
  it('retains all three adjacent paragraphs without inserting characters into anchors', () => {
    document.body.innerHTML = '<p>First <em>paragraph</em>.</p><p>Second paragraph.</p><p>Third paragraph.</p>';
    const index = indexText(document.body);
    const first = 'First paragraph.';
    const second = 'Second paragraph.';
    expect(index.text).toBe(first + second + 'Third paragraph.');
    const breaks = selectionParagraphBreaks(index, 0, index.text.length);
    expect(breaks).toEqual([first.length, first.length + second.length]);
    expect(rangeFromOffsets(index, 0, index.text.length)!.toString()).toBe(index.text);
  });

  it('reports UTF-16 offsets relative to a partial selection across nested blocks', () => {
    document.body.innerHTML = '<section><p>Skip 😀first tail</p><div><p>Second <b>tail</b></p></div><p>Third ending</p></section>';
    const index = indexText(document.body);
    const start = index.text.indexOf('😀');
    const end = index.text.indexOf('ending');
    const breaks = selectionParagraphBreaks(index, start, end);
    expect(breaks).toEqual([index.text.indexOf('Second') - start, index.text.indexOf('Third') - start]);
    expect(index.text.slice(start, start + breaks[0]!)).toBe('😀first tail');
  });

  it('coalesces formatting whitespace and nested wrapper boundaries without empty parts', () => {
    document.body.innerHTML = '<div><p>One</p>\n <div><p>Two</p></div>\n\n <p>Three</p></div>';
    const index = indexText(document.body);
    expect(selectionParagraphBreaks(index, 0, index.text.length))
      .toEqual([index.text.indexOf('Two'), index.text.indexOf('Three')]);
    expect(selectionParagraphBreaks(index, 0, 3)).toEqual([]);
    expect(selectionParagraphBreaks(index, index.text.indexOf('Two'), index.text.indexOf('Three'))).toEqual([]);
  });

  it('recognizes BR and CSS block boundaries while retaining nested inline prose', () => {
    document.body.innerHTML = '<p>One <em>inline</em><br>Two<span style="display:block">Three <b>inline</b></span>Four</p>';
    const index = indexText(document.body);
    expect(selectionParagraphBreaks(index, 0, index.text.length))
      .toEqual([index.text.indexOf('Two'), index.text.indexOf('Three'), index.text.indexOf('Four')]);
    document.body.innerHTML = '<p><span>One </span><em>continuous </em><b>phrase</b></p>';
    const inline = indexText(document.body);
    expect(selectionParagraphBreaks(inline, 0, inline.text.length)).toEqual([]);
  });

  it('handles lowercase XHTML block elements and empty BR runs', () => {
    const xml = new DOMParser().parseFromString('<html xmlns="http://www.w3.org/1999/xhtml"><body><p>One<br/><br/>Two</p><p>Three</p></body></html>', 'application/xhtml+xml');
    const index = indexText(xml.querySelector('body')!);
    expect(selectionParagraphBreaks(index, 0, index.text.length)).toEqual([3, 6]);
    expect(selectionParagraphBreaks(index, -1, index.text.length)).toEqual([]);
    expect(selectionParagraphBreaks(index, 0, index.text.length + 1)).toEqual([]);
  });

  it('distinguishes formatting newlines in one DOM paragraph from missing legacy metadata', () => {
    document.body.innerHTML = '<p>He left.\nShe stayed</p>';
    const index = indexText(document.body);
    const paragraphBreaks = selectionParagraphBreaks(index, 0, index.text.length);
    expect(paragraphBreaks).toEqual([]);
    expect(translationUnits(index.text, 'en', paragraphBreaks).map(unit => unit.paragraphIndex)).toEqual([0, 0]);
    expect(translationUnits(index.text, 'en').map(unit => unit.paragraphIndex)).toEqual([0, 1]);
  });
});

describe('word selection', () => {
  it('includes apostrophes and hyphens, without collecting punctuation or whitespace', () => {
    const text = "We can't forget a well-known name.";
    const start = text.indexOf("can't");
    expect(wordAtOffset(text, start + 2)).toEqual({ start, end: start + 5 });
    const other = text.indexOf('well');
    expect(wordAtOffset(text, other + 5)).toEqual({ start: other, end: other + 10 });
    expect(wordAtOffset(text, text.length)).toBeNull();
  });
  it('separates words, short expressions and complete sentences', () => {
    expect(inferSelectionKind('reader')).toBe('word');
    expect(inferSelectionKind('give up')).toBe('phrase');
    expect(inferSelectionKind('Never give up.')).toBe('sentence');
  });
  it('recognizes multiple sentences when the final selected sentence has no punctuation', () => {
    expect(inferSelectionKind('He left. She stayed')).toBe('sentence');
    expect(inferSelectionKind('"Go!" Then wait')).toBe('sentence');
    expect(inferSelectionKind('give up')).toBe('phrase');
    expect(inferSelectionKind('well-known name')).toBe('phrase');
    expect(inferSelectionKind('Dr. Smith')).toBe('phrase');
    expect(inferSelectionKind('e.g. a reader')).toBe('phrase');
    expect(inferSelectionKind('version 2.0')).toBe('word');
    expect(inferSelectionKind('reader')).toBe('word');
  });
  it('compares chapter hrefs independently of fragments', () => {
    expect(sameChapter('./Text/part%20one.xhtml#p1', 'Text/part one.xhtml')).toBe(true);
    expect(sameChapter('one.xhtml', 'two.xhtml')).toBe(false);
  });
});
