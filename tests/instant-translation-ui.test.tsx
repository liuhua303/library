// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { InstantTranslation } from '../src/renderer/components/InstantTranslation';
import type { InstantTranslationApi, InstantTranslationState } from '../src/shared/instant-translation';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const success = (requestId: number, translatedText = '当前译文。'): InstantTranslationState => ({ requestId, status: 'success', sourceText: `Source ${requestId}`, translatedText });
let host: HTMLDivElement, root: Root, api: InstantTranslationApi;
let listener: (state: InstantTranslationState) => void;
let unsubscribe: Mock<() => void>;
let mounted = false;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  unsubscribe = vi.fn<() => void>();
  listener = () => {};
  api = {
    getState: vi.fn(async () => ({ requestId: 0, status: 'idle' as const })),
    onStateChanged: vi.fn(next => { listener = next; return unsubscribe; }),
    retry: vi.fn(async () => {}), cancel: vi.fn(async () => {}), copyResult: vi.fn(async () => {}), close: vi.fn(async () => {}),
  };
  window.instantTranslationApi = api;
  host = document.createElement('div'); document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (mounted) await act(async () => { root.unmount(); });
  mounted = false; host.remove(); vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => { root.render(<InstantTranslation />); });
  mounted = true;
}

async function emit(state: InstantTranslationState) { await act(async () => { listener(state); }); }

async function click(label: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.getAttribute('aria-label') === label || item.textContent?.trim() === label);
  expect(button, `Missing button ${label}`).toBeDefined();
  await act(async () => { button!.click(); });
}

describe('instant translation UI and asynchronous request generations', () => {
  it('keeps a newer state event when the initial getState result arrives late', async () => {
    const initial = deferred<InstantTranslationState>();
    vi.mocked(api.getState).mockReturnValue(initial.promise);
    await mount();
    await emit(success(8, '新请求译文。'));
    await act(async () => { initial.resolve(success(2, '过期初始译文。')); });
    expect(host.querySelector('.instant-translation-result')?.textContent).toBe('新请求译文。');
    expect(host.textContent).not.toContain('过期初始译文');
  });

  it('ignores an initial getState failure once a valid event has supplied the current state', async () => {
    const initial = deferred<InstantTranslationState>();
    vi.mocked(api.getState).mockReturnValue(initial.promise);
    await mount(); await emit(success(9));
    await act(async () => { initial.reject(new Error('late IPC failure')); });
    expect(host.querySelector('.instant-translation-result')?.textContent).toBe('当前译文。');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows an initial IPC failure when no state event was received', async () => {
    vi.mocked(api.getState).mockRejectedValue(new Error('state unavailable'));
    await mount();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('读取翻译状态失败。');
  });

  it('closes through the API on Esc and removes its listener on unmount', async () => {
    await mount();
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(api.close).toHaveBeenCalledTimes(1);
    await act(async () => { root.unmount(); }); mounted = false;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it('handles a rejected Esc close promise as a visible current-operation error', async () => {
    vi.mocked(api.close).mockRejectedValue(new Error('关闭失败。'));
    await mount();
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('关闭失败。');
  });

  it('does not mark a new request as copied when the previous copy finishes late', async () => {
    const copied = deferred<void>(); vi.mocked(api.copyResult).mockReturnValue(copied.promise);
    await mount(); await emit(success(10, '旧译文。')); await click('复制译文');
    expect(api.copyResult).toHaveBeenCalledWith(10);
    await emit(success(11, '新译文。'));
    await act(async () => { copied.resolve(); });
    expect(host.querySelector('.instant-translation-result')?.textContent).toBe('新译文。');
    expect(host.textContent).toContain('复制译文'); expect(host.textContent).not.toContain('已复制');
  });

  it('ignores an old copy rejection after a newer request state arrives', async () => {
    const copied = deferred<void>(); vi.mocked(api.copyResult).mockReturnValue(copied.promise);
    await mount(); await emit(success(12)); await click('复制译文');
    await emit(success(13, '下一份译文。'));
    await act(async () => { copied.reject(new Error('stale copy failure')); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('.instant-translation-result')?.textContent).toBe('下一份译文。');
  });

  it('shows copied only after the current request copy succeeds', async () => {
    const copied = deferred<void>(); vi.mocked(api.copyResult).mockReturnValue(copied.promise);
    await mount(); await emit(success(14)); await click('复制译文');
    expect(host.textContent).not.toContain('已复制');
    await act(async () => { copied.resolve(); });
    expect(host.textContent).toContain('已复制');
    await emit({ requestId: 15, status: 'translating', sourceText: 'Next' });
    expect(host.textContent).not.toContain('已复制');
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在翻译');
  });

  it('sends the current request id for retry and ignores its late error after replacement', async () => {
    const retry = deferred<void>(); vi.mocked(api.retry).mockReturnValue(retry.promise);
    await mount();
    await emit({ requestId: 16, status: 'error', sourceText: 'Book', message: '网络连接失败。' });
    await click('重试'); expect(api.retry).toHaveBeenCalledWith(16);
    await emit(success(17));
    await act(async () => { retry.reject(new Error('stale retry failure')); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps capture errors without a source from offering a translation retry', async () => {
    await mount();
    await emit({ requestId: 18, status: 'error', message: '请先在其他应用中选中文字。' });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('请先在其他应用中选中文字。');
    expect([...host.querySelectorAll('button')].some(button => button.textContent?.includes('重试'))).toBe(false);
    expect(host.querySelector('.instant-translation-source')).toBeNull();
  });

  it('does not update an unmounted view when an outstanding copy finishes', async () => {
    const copied = deferred<void>(); vi.mocked(api.copyResult).mockReturnValue(copied.promise);
    await mount(); await emit(success(19)); await click('复制译文');
    await act(async () => { root.unmount(); }); mounted = false;
    await act(async () => { copied.resolve(); });
    expect(host.textContent).toBe(''); expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
