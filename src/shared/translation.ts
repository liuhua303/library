import type { SourceLanguage } from './types';

export interface TranslationUnit {
  id: number;
  sourceText: string;
  paragraphIndex: number;
}

const sentenceSegmenters = {
  en: new Intl.Segmenter('en', { granularity: 'sentence' }),
  ja: new Intl.Segmenter('ja', { granularity: 'sentence' }),
};

/** Detect clear sentence transitions without treating common abbreviations as sentences. */
export function hasMultipleSentences(text: string, language: SourceLanguage = 'en'): boolean {
  return [...text.matchAll(/[.!?][”"')\]]*\s+\S/gu)].some(match => (
    match[0][0] !== '.' || !/\b(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|[a-z])$/iu.test(text.slice(0, match.index))
  )) || (language === 'ja' && /[。！？!?][\s」』”"'）)\]】〉》〕〗〙〛]*\S/u.test(text));
}

/** Split without changing the collected text or the offsets used by its anchor. */
export function translationUnits(
  selectedText: string,
  language: SourceLanguage = 'en',
  paragraphBreaks?: readonly number[],
): TranslationUnit[] {
  let paragraphs: string[];
  if (paragraphBreaks !== undefined) {
    let previous = 0;
    paragraphs = [];
    for (const boundary of paragraphBreaks) {
      if (!Number.isSafeInteger(boundary) || boundary <= previous || boundary >= selectedText.length) {
        throw new Error('选文段落分界无效。');
      }
      paragraphs.push(selectedText.slice(previous, boundary));
      previous = boundary;
    }
    paragraphs.push(selectedText.slice(previous));
  } else {
    // Legacy collections have no DOM paragraph metadata. Preserve every line
    // as a paragraph instead of letting sentence splitting discard later text.
    paragraphs = selectedText.split(/\r\n|[\n\r\u2028\u2029]/u);
  }
  const units: TranslationUnit[] = [];
  for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
    const paragraph = paragraphs[paragraphIndex]!.trim();
    if (!paragraph) continue;
    for (const segment of sentenceSegmenters[language].segment(paragraph)) {
      const sourceText = segment.segment.trim();
      if (sourceText) units.push({ id: units.length + 1, sourceText, paragraphIndex });
    }
  }
  return units;
}
