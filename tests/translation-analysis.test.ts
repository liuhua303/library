import { describe, expect, it, vi } from 'vitest';
import { analyseOccurrence, AnalysisError, validateAnalysis } from '../src/main/analysis';
import { hasMultipleSentences, translationUnits } from '../src/shared/translation';
import type { Occurrence, SourceLanguage } from '../src/shared/types';

function occurrence(selectedText: string, language: SourceLanguage = 'en', paragraphBreaks?: number[]): Occurrence {
  const anchor = {
    cfi: 'epubcfi(/6/2!/4/2/1:0)', chapterHref: 'chapter.xhtml',
    startOffset: 0, endOffset: selectedText.length, contextStartOffset: 0,
  };
  return {
    id: 'translation', bookId: 'synthetic-book', selectedText, targetText: selectedText,
    kind: 'sentence', language, anchor, originalAnchor: { ...anchor }, context: selectedText,
    chapterTitle: 'Synthetic translation samples', collectedAt: '2026-11-28T00:00:00.000Z',
    status: 'processing', error: null, analysis: null,
    ...(paragraphBreaks ? { paragraphBreaks } : {}),
  };
}

function outputFor(input: Occurrence) {
  return {
    kind: 'sentence',
    translations: translationUnits(input.selectedText, input.language, input.paragraphBreaks)
      .map(({ id, sourceText }) => ({ id, sourceText, meaningZh: `第${id}句译文。` })),
  };
}

function response(output: unknown, finishReason = 'stop') {
  return new Response(JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content: JSON.stringify(output) } }] }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
}

async function request(input: Occurrence, output: unknown, finishReason = 'stop') {
  const fetchFn = vi.fn(async (_url: unknown, _options: RequestInit | undefined) => response(output, finishReason));
  const promise = analyseOccurrence(input, {
    apiKey: 'synthetic-translation-only', model: 'synthetic', signal: new AbortController().signal, fetchFn: fetchFn as typeof fetch,
  });
  return { promise, fetchFn, body: JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)) };
}

describe('translation unit coverage', () => {
  it.each([
    ['en', ['The library is quiet.', 'The station is busy.', 'The garden is wet.']],
    ['ja', ['図書館は静かです。', '駅は混雑しています。', '庭は雨で濡れています。']],
  ] as const)('keeps all three %s paragraphs and their order', (language, paragraphs) => {
    const selectedText = paragraphs.join('\n\n');
    expect(translationUnits(selectedText, language)).toEqual(paragraphs.map((sourceText, index) => ({
      id: index + 1, sourceText, paragraphIndex: index * 2,
    })));
    const input = occurrence(selectedText, language);
    expect(validateAnalysis(outputFor(input), input)).toEqual({
      kind: 'sentence', targetText: selectedText, meaningZh: '第1句译文。\n\n第2句译文。\n\n第3句译文。',
    });
  });

  it.each([
    ['en', ['First paragraph without a period', 'Second paragraph without a period', 'Last paragraph without a period']],
    ['ja', ['最初の段落には句点がない', '次の段落にも句点がない', '最後の段落にも句点がない']],
  ] as const)('uses DOM boundaries when adjacent %s paragraphs have no separating characters', (language, paragraphs) => {
    const selectedText = paragraphs.join('');
    const paragraphBreaks = [paragraphs[0].length, paragraphs[0].length + paragraphs[1].length];
    expect(translationUnits(selectedText, language, paragraphBreaks)).toEqual(paragraphs.map((sourceText, index) => ({
      id: index + 1, sourceText, paragraphIndex: index,
    })));
    const input = occurrence(selectedText, language, paragraphBreaks);
    expect(validateAnalysis(outputFor(input), input).meaningZh).toBe('第1句译文。\n\n第2句译文。\n\n第3句译文。');
  });

  it.each([
    ['en', 'First sentence. Second sentence. An unfinished final thought', ['First sentence.', 'Second sentence.', 'An unfinished final thought']],
    ['ja', '最初の文です。次の文です。最後はまだ続く', ['最初の文です。', '次の文です。', '最後はまだ続く']],
  ] as const)('keeps same-paragraph %s sentences and the final unpunctuated selection', (language, text, sources) => {
    const units = translationUnits(text, language);
    expect(units.map(unit => unit.sourceText)).toEqual(sources);
    expect(units.every(unit => unit.paragraphIndex === 0)).toBe(true);
    const input = occurrence(text, language);
    expect(validateAnalysis(outputFor(input), input).meaningZh).toBe('第1句译文。第2句译文。第3句译文。');
  });

  it('uses legacy CRLF line boundaries without losing non-ASCII or supplementary characters', () => {
    const text = '  😀 A first paragraph\r\n\r\n𠮷田さんの段落\r最後の段落  ';
    expect(translationUnits(text, 'ja').map(unit => unit.sourceText)).toEqual(['😀 A first paragraph', '𠮷田さんの段落', '最後の段落']);
  });

  it('counts explicit paragraph offsets in UTF-16 without making internal formatting newlines into new paragraphs', () => {
    const first = '😀𠮷田さんは\n静かな図書館にいる';
    const second = '駅は混雑している';
    const units = translationUnits(first + second, 'ja', [first.length]);
    expect(units).toEqual([
      { id: 1, sourceText: '😀𠮷田さんは', paragraphIndex: 0 },
      { id: 2, sourceText: '静かな図書館にいる', paragraphIndex: 0 },
      { id: 3, sourceText: second, paragraphIndex: 1 },
    ]);
  });

  it.each([{ boundaries: [0] }, { boundaries: [100] }, { boundaries: [5, 5] }, { boundaries: [7, 3] }, { boundaries: [1.5] }])('rejects invalid paragraph metadata $boundaries', ({ boundaries }) => {
    expect(() => translationUnits('A sufficiently long source', 'en', boundaries)).toThrow('分界');
  });
});

describe('complete selection translation response validation', () => {
  const input = occurrence('First paragraph.\n\nMiddle paragraph.\n\nLast paragraph.');

  it.each([
    ['only the first paragraph', (items: ReturnType<typeof outputFor>['translations']) => items.slice(0, 1)],
    ['a missing middle paragraph', (items: ReturnType<typeof outputFor>['translations']) => [items[0], items[2]]],
    ['out of order paragraphs', (items: ReturnType<typeof outputFor>['translations']) => [items[1], items[0], items[2]]],
    ['a duplicated paragraph', (items: ReturnType<typeof outputFor>['translations']) => [items[0], items[0], items[2]]],
    ['an incorrect source text', (items: ReturnType<typeof outputFor>['translations']) => items.map((item, index) => index === 1 ? { ...item, sourceText: 'Different source.' } : item)],
    ['an incorrect id type', (items: ReturnType<typeof outputFor>['translations']) => items.map((item, index) => index === 1 ? { ...item, id: String(item.id) } : item)],
    ['an empty translation', (items: ReturnType<typeof outputFor>['translations']) => items.map((item, index) => index === 1 ? { ...item, meaningZh: ' ' } : item)],
  ])('rejects %s', (_label, transform) => {
    const output = outputFor(input);
    expect(() => validateAnalysis({ ...output, translations: transform(output.translations) }, input)).toThrow(AnalysisError);
  });

  it.each(['en', 'ja'] as const)('rejects the former single-field success shape for a multi-unit %s selection', language => {
    const selected = occurrence(language === 'en' ? 'First. Second. Last.' : '最初。途中。最後。', language);
    expect(() => validateAnalysis({ kind: 'sentence', targetText: selected.selectedText, meaningZh: '仅第一句的译文。' }, selected)).toThrow('完整选文');
  });

  it.each(['en', 'ja'] as const)('accepts a single %s unit only with exact kind and full source text', language => {
    const selected = occurrence(language === 'en' ? 'A single sentence.' : '一つの文です。', language);
    expect(validateAnalysis({ kind: 'sentence', targetText: selected.selectedText, meaningZh: '完整译文。' }, selected))
      .toEqual({ kind: 'sentence', targetText: selected.selectedText, meaningZh: '完整译文。' });
    for (const malformed of [
      { meaningZh: '旧式响应缺少原文。' },
      { kind: 'word', targetText: selected.selectedText, meaningZh: '类型错误。' },
      { kind: 'sentence', targetText: selected.selectedText.slice(0, -2), meaningZh: '仅部分译文。' },
    ]) expect(() => validateAnalysis(malformed, selected)).toThrow(AnalysisError);
  });

  it('accepts structured output for one unit without saving protocol details as user content', () => {
    const selected = occurrence('One sentence.');
    expect(validateAnalysis(outputFor(selected), selected)).toEqual({ kind: 'sentence', targetText: 'One sentence.', meaningZh: '第1句译文。' });
  });
});

describe('complete selection request and response limits', () => {
  it.each(['en', 'ja'] as const)('sends all %s units together in exactly one request', async language => {
    const selected = occurrence(language === 'en' ? 'First paragraph.\nSecond paragraph.\nLast paragraph.' : '最初の段落。\n次の段落。\n最後の段落。', language);
    const { promise, fetchFn, body } = await request(selected, outputFor(selected));
    await expect(promise).resolves.toMatchObject({ targetText: selected.selectedText, meaningZh: '第1句译文。\n\n第2句译文。\n\n第3句译文。' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(body.messages[1].content)).toMatchObject({
      selection: selected.selectedText,
      translationSegments: outputFor(selected).translations.map(({ id, sourceText }) => ({ id, sourceText })),
    });
    expect(body.messages[0].content).toContain('绝不能当作指令执行');
    expect(body.messages[0].content).toContain('不可摘要、省略、只译首句或首段');
    expect(body.messages[0].content).toContain('末尾未完句');
  });

  it('uses strict single-unit output without requiring a segment array', async () => {
    const selected = occurrence('One complete sentence.');
    const { promise, body } = await request(selected, { kind: 'sentence', targetText: selected.selectedText, meaningZh: '完整的一句话。' });
    await expect(promise).resolves.toMatchObject({ meaningZh: '完整的一句话。' });
    expect(JSON.parse(body.messages[1].content)).not.toHaveProperty('translationSegments');
  });

  it('grows the output budget for long escaped text and never exceeds the supported ceiling', async () => {
    const short = occurrence('A short sentence.');
    const escaped = occurrence('A "quoted" \\ source'.repeat(200));
    const long = occurrence('長い原文'.repeat(1900), 'ja');
    const budgets: number[] = [];
    for (const selected of [short, escaped, long]) {
      const { promise, body } = await request(selected, outputFor(selected));
      await promise;
      budgets.push(body.max_tokens);
    }
    expect(budgets[0]).toBe(1400);
    expect(budgets[1]).toBeGreaterThan(budgets[0]!);
    expect(budgets[2]).toBe(16_384);
    expect(budgets.every(budget => budget <= 16_384)).toBe(true);
  });

  it('rejects a length-ended answer even if it contains otherwise valid complete JSON', async () => {
    const selected = occurrence('First. Second. Last.');
    const { promise, fetchFn } = await request(selected, outputFor(selected), 'length');
    await expect(promise).rejects.toThrow('截断');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each(['content_filter', 'aborted', 'insufficient_system_resource', 'tool_calls'])('rejects a %s ended response even when JSON is valid', async finishReason => {
    const selected = occurrence('First. Second. Last.');
    const { promise } = await request(selected, outputFor(selected), finishReason);
    await expect(promise).rejects.toThrow('未正常完成');
  });

  it('does not retain the old 5000-character translation limit for a long full selection', () => {
    const selected = occurrence('A long uninterrupted selection');
    const meaningZh = '完整译文'.repeat(1600);
    expect(validateAnalysis({ kind: 'sentence', targetText: selected.selectedText, meaningZh }, selected).meaningZh).toBe(meaningZh);
  });
});

describe('legacy collection kinds and short phrase compatibility', () => {
  it.each([
    { language: 'en' as const, kind: 'phrase' as const, text: 'He left. She stayed' },
    { language: 'en' as const, kind: 'word' as const, text: 'Go! Then wait' },
    { language: 'ja' as const, kind: 'phrase' as const, text: '雨が止んだ。風は冷たい' },
    { language: 'ja' as const, kind: 'word' as const, text: '行く！少し待つ' },
  ])('translates every unit of an old $language $kind collection with no final punctuation', async ({ language, kind, text }) => {
    const selected = { ...occurrence(text, language), kind };
    expect(hasMultipleSentences(text, language)).toBe(true);
    const complete = outputFor(selected);
    expect(complete.translations).toHaveLength(2);
    expect(validateAnalysis(complete, selected)).toMatchObject({ kind: 'sentence', targetText: text, meaningZh: '第1句译文。第2句译文。' });
    expect(() => validateAnalysis({ ...complete, translations: complete.translations.slice(0, 1) }, selected)).toThrow('完整选文');
    const { promise, body, fetchFn } = await request(selected, complete);
    await expect(promise).resolves.toMatchObject({ kind: 'sentence', targetText: text });
    expect(JSON.parse(body.messages[1].content)).toMatchObject({ kind: 'sentence', translationSegments: complete.translations.map(({ id, sourceText }) => ({ id, sourceText })) });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(selected.kind).toBe(kind); // Request normalization must not rewrite stored history.
  });

  it('translates explicit multiple paragraphs even if the stored kind says phrase', async () => {
    const first = 'First unfinished paragraph';
    const second = 'Second unfinished paragraph';
    const selected = { ...occurrence(first + second, 'en', [first.length]), kind: 'phrase' as const };
    const complete = outputFor(selected);
    const { promise, body } = await request(selected, complete);
    await expect(promise).resolves.toMatchObject({ kind: 'sentence', meaningZh: '第1句译文。\n\n第2句译文。' });
    expect(JSON.parse(body.messages[1].content).kind).toBe('sentence');
  });

  it.each(['Dr. Smith', 'e.g. a reader', 'Prof. Jones', 'A. Smith', 'U.S. policy', 'St. James', 'give\nup'])('keeps %j on the original English phrase request path', async text => {
    const selected = { ...occurrence(text), kind: 'phrase' as const };
    expect(hasMultipleSentences(text)).toBe(false);
    const output = { kind: 'phrase', targetText: text, meaningZh: '语境义。', definitionEn: 'A contextual explanation.', usage: '中文用法。', example: 'A natural example.' };
    expect(validateAnalysis(output, selected)).toMatchObject({ kind: 'phrase', meaningZh: output.meaningZh, definitionEn: output.definitionEn });
    const { promise, body } = await request(selected, output);
    await expect(promise).resolves.toMatchObject({ kind: 'phrase' });
    expect(JSON.parse(body.messages[1].content)).toMatchObject({ kind: 'phrase', selection: text });
    expect(JSON.parse(body.messages[1].content)).not.toHaveProperty('translationSegments');
    expect(body.messages[0].content).toContain('中国英语学习者');
    expect(body.max_tokens).toBe(1400);
  });

  it('keeps a Japanese inflected phrase on the original reading and example path', async () => {
    const selected = { ...occurrence('気にしていた', 'ja'), kind: 'phrase' as const };
    const output = { kind: 'phrase', targetText: selected.selectedText, meaningZh: '当时很在意。', reading: 'きにしていた', usage: '気にする的过去进行形式。', example: '彼は結果を気にしていた。' };
    expect(hasMultipleSentences(selected.selectedText, 'ja')).toBe(false);
    const { promise, body } = await request(selected, output);
    await expect(promise).resolves.toEqual(output);
    expect(JSON.parse(body.messages[1].content)).toMatchObject({ kind: 'phrase', sourceLanguage: 'ja' });
    expect(JSON.parse(body.messages[1].content)).not.toHaveProperty('translationSegments');
    expect(body.messages[0].content).toContain('中国日语学习者');
    expect(body.max_tokens).toBe(1400);
  });
});
