import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstantTranslationService, type InstantTranslationOptions } from '../src/main/instant-translation';
import type { TextTranslationResult } from '../src/main/text-translation';
import type { InstantTranslationState } from '../src/shared/instant-translation';

const services: InstantTranslationService[] = [];
afterEach(() => { services.splice(0).forEach(service => service.dispose()); vi.useRealTimers(); });

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function flush() { for (let index = 0; index < 8; index += 1) await Promise.resolve(); }

function setup(options: Partial<InstantTranslationOptions> = {}) {
  const translate = vi.fn<NonNullable<InstantTranslationOptions['translate']>>(async input => ({ sourceText: input.text, translatedText: '中文译文。' }));
  const getApiKey = vi.fn(async () => 'synthetic-key');
  const service = new InstantTranslationService({ getApiKey, getModel: () => 'synthetic-model', translate, ...options });
  services.push(service);
  return { service, translate, getApiKey };
}

describe('ephemeral external selection translation lifecycle', () => {
  it('publishes capture, translation and success with auto source, and retains no store dependency', async () => {
    const { service, translate } = setup();
    const states: InstantTranslationState[] = [];
    const off = service.subscribe(state => states.push(state));
    expect(service.getState()).toEqual({ requestId: 0, status: 'idle' });
    const id = service.startCapture();
    expect(service.getState()).toEqual({ requestId: id, status: 'capturing' });
    service.translateCaptured(id, '図書館');
    expect(service.getState()).toEqual({ requestId: id, status: 'translating', sourceText: '図書館' });
    await flush();
    expect(service.getState()).toEqual({ requestId: id, status: 'success', sourceText: '図書館', translatedText: '中文译文。' });
    expect(translate).toHaveBeenCalledWith({ text: '図書館', sourceLanguage: 'auto' }, expect.objectContaining({ apiKey: 'synthetic-key', model: 'synthetic-model', signal: expect.any(AbortSignal) }));
    expect(states.map(state => state.status)).toEqual(['capturing', 'translating', 'success']);
    off();
    service.cancel(id);
    expect(states).toHaveLength(3);
  });

  it('invalidates generation before waiting for a slow key provider', async () => {
    const oldKey = deferred<string>();
    const getApiKey = vi.fn().mockImplementationOnce(() => oldKey.promise).mockResolvedValue('new-key');
    const { service, translate } = setup({ getApiKey });
    const first = service.startCapture(); service.translateCaptured(first, 'Old');
    const second = service.startCapture(); service.translateCaptured(second, 'New');
    await flush();
    oldKey.resolve('old-key'); await flush();
    expect(translate).toHaveBeenCalledTimes(1);
    expect(translate.mock.calls[0]![0].text).toBe('New');
    expect(service.getState()).toMatchObject({ requestId: second, sourceText: 'New', status: 'success' });
  });

  it('ignores a stale key error and stale capture callbacks after the next capture starts', async () => {
    const key = deferred<string>();
    const { service, translate } = setup({ getApiKey: () => key.promise });
    const first = service.startCapture(); service.translateCaptured(first, 'Old');
    const second = service.startCapture();
    service.failCapture(first, 'stale failure'); service.translateCaptured(first, 'stale text');
    key.reject(new Error('old provider failed')); await flush();
    expect(service.getState()).toEqual({ requestId: second, status: 'capturing' });
    expect(translate).not.toHaveBeenCalled();
  });

  it('aborts an older transport and ignores its late success even if it ignores AbortSignal', async () => {
    const old = deferred<TextTranslationResult>();
    const translate = vi.fn<NonNullable<InstantTranslationOptions['translate']>>()
      .mockImplementationOnce(() => old.promise)
      .mockImplementation(async input => ({ sourceText: input.text, translatedText: '新译文。' }));
    const { service } = setup({ translate });
    const first = service.startCapture(); service.translateCaptured(first, 'Old'); await flush();
    const signal = translate.mock.calls[0]![1].signal;
    const second = service.startCapture(); service.translateCaptured(second, 'New'); await flush();
    expect(signal.aborted).toBe(true);
    old.resolve({ sourceText: 'Old', translatedText: '迟到的旧译文。' }); await flush();
    expect(service.getState()).toMatchObject({ requestId: second, status: 'success', translatedText: '新译文。' });
  });

  it('active cancellation clears source and result without later becoming a timeout error', async () => {
    vi.useFakeTimers();
    const pending = deferred<TextTranslationResult>();
    const translate = vi.fn<NonNullable<InstantTranslationOptions['translate']>>(() => pending.promise);
    const { service } = setup({ translate, timeoutMs: 10 });
    const id = service.startCapture(); service.translateCaptured(id, 'Private selection'); await flush();
    service.cancel(id);
    const cancelled = service.getState();
    expect(cancelled.status).toBe('idle');
    expect(cancelled).not.toHaveProperty('sourceText');
    expect(translate.mock.calls[0]![1].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    pending.reject(new Error('late abort failure')); await flush();
    expect(service.getState()).toEqual(cancelled);
  });

  it('makes timeout visible even while the key provider has not resolved, then ignores the late provider', async () => {
    vi.useFakeTimers();
    const key = deferred<string>();
    const { service, translate } = setup({ getApiKey: () => key.promise, timeoutMs: 10 });
    const id = service.startCapture(); service.translateCaptured(id, 'Book');
    await vi.advanceTimersByTimeAsync(10);
    expect(service.getState()).toMatchObject({ requestId: id, status: 'error', sourceText: 'Book', message: expect.stringContaining('超时') });
    key.resolve('late-key'); await flush();
    expect(translate).not.toHaveBeenCalled();
  });

  it('does not promote a valid late transport answer after timeout', async () => {
    vi.useFakeTimers();
    const pending = deferred<TextTranslationResult>();
    const { service } = setup({ translate: () => pending.promise, timeoutMs: 10 });
    const id = service.startCapture(); service.translateCaptured(id, 'Book'); await flush();
    await vi.advanceTimersByTimeAsync(10);
    const timedOut = service.getState();
    pending.resolve({ sourceText: 'Book', translatedText: '迟到译文。' }); await flush();
    expect(service.getState()).toEqual(timedOut);
    expect(timedOut.message).toContain('超时');
  });

  it('retries the captured text under a new id and reads current credentials and model', async () => {
    let key = 'first-key', model = 'first-model';
    const translate = vi.fn<NonNullable<InstantTranslationOptions['translate']>>()
      .mockRejectedValueOnce(new Error('synthetic request failed'))
      .mockImplementation(async input => ({ sourceText: input.text, translatedText: '重试译文。' }));
    const { service } = setup({ getApiKey: async () => key, getModel: () => model, translate });
    const first = service.startCapture(); service.translateCaptured(first, 'Same snapshot'); await flush();
    expect(service.getState().status).toBe('error');
    key = 'new-key'; model = 'new-model';
    service.retry(first); const next = service.getState().requestId;
    expect(next).toBeGreaterThan(first);
    service.cancel(first); // A stale popup cannot cancel the new request.
    await flush();
    expect(translate.mock.calls[1]).toEqual([{ text: 'Same snapshot', sourceLanguage: 'auto' }, expect.objectContaining({ apiKey: key, model })]);
    expect(service.getState()).toMatchObject({ requestId: next, status: 'success', translatedText: '重试译文。' });
    service.retry(first); await flush(); expect(translate).toHaveBeenCalledTimes(2);
  });

  it('reports missing or inaccessible keys without sending a request and permits explicit retry', async () => {
    let key: string | null = null;
    const { service, translate } = setup({ getApiKey: async () => key });
    const id = service.startCapture(); service.translateCaptured(id, 'Book'); await flush();
    expect(service.getState()).toMatchObject({ status: 'error', sourceText: 'Book', message: expect.stringContaining('密钥') });
    expect(translate).not.toHaveBeenCalled();
    key = 'configured-key'; service.retry(id); await flush();
    expect(service.getState().status).toBe('success');
    expect(translate).toHaveBeenCalledTimes(1);
  });

  it('sanitizes a vault error and keeps source only for manual retry', async () => {
    const { service, translate } = setup({ getApiKey: async () => { throw new Error('synthetic-secret-details'); } });
    const id = service.startCapture(); service.translateCaptured(id, 'Book'); await flush();
    expect(service.getState()).toMatchObject({ status: 'error', sourceText: 'Book', message: expect.stringContaining('密钥暂时无法读取') });
    expect(service.getState().message).not.toContain('synthetic-secret-details');
    expect(translate).not.toHaveBeenCalled();
  });

  it.each(['', ' \n ', 'x'.repeat(8001)])('does not retain or translate invalid captured source', async text => {
    const { service, translate, getApiKey } = setup();
    const id = service.startCapture(); service.translateCaptured(id, text); await flush();
    expect(service.getState().status).toBe('error');
    expect(service.getState()).not.toHaveProperty('sourceText');
    expect(translate).not.toHaveBeenCalled(); expect(getApiKey).not.toHaveBeenCalled();
    service.retry(id); expect(service.getState().requestId).toBe(id);
  });

  it('allows 8000 UTF-16 units without silently truncating the selected text', async () => {
    const { service, translate } = setup();
    const text = '😀'.repeat(4000);
    const id = service.startCapture(); service.translateCaptured(id, text); await flush();
    expect(service.getState()).toMatchObject({ status: 'success', sourceText: text });
    expect(translate.mock.calls[0]![0].text.length).toBe(8000);
  });

  it('does not accept a mismatched source or blank translation from an injected translator', async () => {
    for (const result of [{ sourceText: 'Other', translatedText: '译文。' }, { sourceText: 'Book', translatedText: ' ' }]) {
      const { service } = setup({ translate: async () => result });
      const id = service.startCapture(); service.translateCaptured(id, 'Book'); await flush();
      expect(service.getState()).toMatchObject({ status: 'error', message: expect.stringContaining('不完整') });
    }
  });

  it('clears a successful source and result on close and rejects retry from the old popup', async () => {
    const { service, translate } = setup();
    const id = service.startCapture(); service.translateCaptured(id, 'Private selection'); await flush();
    expect(service.getState().status).toBe('success');
    service.cancel();
    expect(service.getState()).toEqual({ requestId: expect.any(Number), status: 'idle' });
    service.retry(id); await flush();
    expect(translate).toHaveBeenCalledTimes(1);
    expect(service.getState()).not.toHaveProperty('sourceText');
    expect(service.getState()).not.toHaveProperty('translatedText');
  });

  it('clears pending work and ignores outstanding key reads after disposal', async () => {
    const key = deferred<string>();
    const { service, translate } = setup({ getApiKey: () => key.promise });
    const listener = vi.fn(); service.subscribe(listener);
    const id = service.startCapture(); service.translateCaptured(id, 'Private');
    service.dispose(); const closed = service.getState(); const events = listener.mock.calls.length;
    expect(closed).toEqual({ requestId: expect.any(Number), status: 'idle' });
    key.resolve('late-key'); await flush();
    expect(service.getState()).toEqual(closed);
    expect(listener).toHaveBeenCalledTimes(events);
    expect(translate).not.toHaveBeenCalled();
    expect(service.startCapture()).toBe(closed.requestId);
  });

  it('returns immutable snapshots to callers and isolates consumer exceptions', async () => {
    const onChange = vi.fn(() => { throw new Error('consumer gone'); });
    const { service } = setup({ onChange });
    service.subscribe(state => { state.sourceText = 'mutated snapshot'; });
    const id = service.startCapture(); service.translateCaptured(id, 'Book'); await flush();
    const snapshot = service.getState(); snapshot.translatedText = 'mutated result';
    expect(service.getState()).toMatchObject({ sourceText: 'Book', translatedText: '中文译文。' });
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('does not read a key if a consumer cancels synchronously at the translating notification', async () => {
    const { service, getApiKey } = setup();
    service.subscribe(state => { if (state.status === 'translating') service.cancel(state.requestId); });
    const id = service.startCapture(); service.translateCaptured(id, 'Book'); await flush();
    expect(service.getState().status).toBe('idle');
    expect(getApiKey).not.toHaveBeenCalled();
  });
});
