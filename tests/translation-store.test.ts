import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReaderStore } from '../src/main/store';
import { AnalysisQueue } from '../src/main/queue';
import { validCollect } from '../src/main/validation';
import type { CollectInput } from '../src/shared/types';

const cleanups: (() => void)[] = [];

function setup() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'yuejian-translation-store-'));
  const store = new ReaderStore(directory);
  cleanups.push(() => {
    store.close();
    const relative = path.relative(os.tmpdir(), directory);
    if (!relative.startsWith('yuejian-translation-store-') || relative.includes(path.sep)) throw new Error('Unsafe test cleanup path');
    rmSync(directory, { recursive: true, force: true });
  });
  const book = store.addBook(new Uint8Array([1, 2, 3]), { title: 'Translation sample', author: '', fileName: 'sample.epub', language: 'en' });
  const paragraphs = ['The first morning was quiet.', 'The second morning was rainy.', 'The third morning was bright.'];
  const text = paragraphs.join('');
  const input: CollectInput = {
    bookId: book.id, text, kind: 'sentence', context: text, chapterTitle: 'Sample',
    anchor: { cfi: 'epubcfi(/6/2!/4/2/1:0)', chapterHref: 'chapter.xhtml', startOffset: 0, endOffset: text.length, contextStartOffset: 0 },
    paragraphBreaks: [paragraphs[0]!.length, paragraphs[0]!.length + paragraphs[1]!.length],
  };
  return { store, directory, book, input, paragraphs };
}

afterEach(() => cleanups.reverse().splice(0).forEach(cleanup => cleanup()));

describe('paragraph metadata and durable translation tasks', () => {
  it('rejects malformed boundaries and treats multiple paragraphs as a translation', () => {
    const { input } = setup();
    expect(validCollect({ ...input, kind: 'phrase' })).toMatchObject({ kind: 'sentence', paragraphBreaks: input.paragraphBreaks });
    for (const paragraphBreaks of [null, '3', [0], [-1], [2.5], [NaN], [input.text.length], [4, 3], [3, 3], ['3']]) {
      expect(() => validCollect({ ...input, paragraphBreaks })).toThrow('段落边界');
    }
    const { paragraphBreaks: _ignored, ...legacy } = input;
    expect(validCollect(legacy)).not.toHaveProperty('paragraphBreaks');
  });

  it('preserves boundaries and anchors across interrupted tasks and restart', () => {
    const { store, directory, input } = setup();
    const saved = store.collect(validCollect(input));
    store.claim();
    store.close();
    const reopened = new ReaderStore(directory);
    cleanups.push(() => reopened.close());
    expect(reopened.getOccurrence(saved.id)).toMatchObject({
      status: 'pending', selectedText: input.text, paragraphBreaks: input.paragraphBreaks,
      anchor: input.anchor, originalAnchor: input.anchor,
    });
  });

  it('replaces paragraph metadata with rebuilt failed selections and leaves completed records intact', () => {
    const { store, input } = setup();
    const saved = store.collect(input);
    store.setTaskState(saved.id, 'failed', 'Synthetic old failure');
    const rebuilt = { ...input, paragraphBreaks: [input.paragraphBreaks![1]!] };
    expect(store.retry(saved.id, rebuilt)).toMatchObject({ id: saved.id, collectedAt: saved.collectedAt, paragraphBreaks: rebuilt.paragraphBreaks });
    store.setTaskState(saved.id, 'failed', 'Synthetic old failure');
    const { paragraphBreaks: _ignored, ...legacy } = input;
    expect(store.retry(saved.id, legacy)).not.toHaveProperty('paragraphBreaks');
    store.complete(saved.id, { kind: 'sentence', targetText: input.text, meaningZh: '历史译文。' });
    expect(store.retry(saved.id, rebuilt)).toMatchObject({ status: 'completed', analysis: { meaningZh: '历史译文。' } });
    expect(store.getOccurrence(saved.id)).not.toHaveProperty('paragraphBreaks');
  });

  it.each(['sentence', 'phrase'] as const)('rejects incomplete responses and recovers every segment for saved %s tasks', async kind => {
    const { store, input, paragraphs } = setup();
    if (kind === 'phrase') {
      // Before this fix, a short multi-sentence selection without a final full
      // stop could be stored as a phrase with no DOM paragraph metadata.
      input.text = paragraphs.join('\n\n');
      input.context = input.text;
      input.anchor.endOffset = input.text.length;
      input.kind = 'phrase';
      delete input.paragraphBreaks;
    }
    const saved = store.collect(input);
    let complete = false;
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      const payload = JSON.parse(request.messages[1].content);
      expect(payload.selection).toBe(input.text);
      expect(payload.translationSegments.map((segment: { sourceText: string }) => segment.sourceText)).toEqual(paragraphs);
      const translations = payload.translationSegments.map((segment: { id: number; sourceText: string }) => ({ ...segment, meaningZh: `第${segment.id}段译文。` }));
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ kind: 'sentence', translations: complete ? translations : translations.slice(0, 1) }) } }] }), { status: 200 });
    });
    const queue = new AnalysisQueue(store, {
      getApiKey: async () => 'synthetic-test-only', getModel: () => 'synthetic-model', onChange: () => {},
      fetchFn, retryDelayMs: 1, timeoutMs: 2000,
    });
    cleanups.push(() => queue.stop());
    queue.start();
    await vi.waitFor(() => expect(store.getOccurrence(saved.id)?.status).toBe('failed'));
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(store.getOccurrence(saved.id)?.analysis).toBeNull();
    complete = true;
    store.retry(saved.id);
    queue.kick();
    await vi.waitFor(() => expect(store.getOccurrence(saved.id)?.status).toBe('completed'));
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(store.getOccurrence(saved.id)?.analysis).toMatchObject({ targetText: input.text, meaningZh: '第1段译文。\n\n第2段译文。\n\n第3段译文。' });
    expect(store.listOccurrences(input.bookId)).toHaveLength(1);
  });
});
