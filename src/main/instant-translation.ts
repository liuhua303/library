import type { InstantTranslationState } from '../shared/instant-translation';
import { translateText } from './text-translation';

export interface InstantTranslationOptions {
  getApiKey(): Promise<string | null | undefined>;
  getModel(): string;
  translate?: typeof translateText;
  timeoutMs?: number;
  onChange?: (state: InstantTranslationState) => void;
}

/** One ephemeral request; it never writes to the reader store or durable queue. */
export class InstantTranslationService {
  private state: InstantTranslationState = { requestId: 0, status: 'idle' };
  private generation = 0;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private readonly listeners = new Set<(state: InstantTranslationState) => void>();

  constructor(private readonly options: InstantTranslationOptions) {}

  getState(): InstantTranslationState { return { ...this.state }; }

  subscribe(listener: (state: InstantTranslationState) => void): () => void {
    if (!this.disposed) this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  startCapture(): number {
    if (this.disposed) return this.state.requestId;
    const requestId = ++this.generation;
    this.abortActive();
    this.publish({ requestId, status: 'capturing' });
    return requestId;
  }

  translateCaptured(requestId: number, text: string): void {
    if (!this.current(requestId) || this.state.status !== 'capturing') return;
    if (typeof text !== 'string' || !text.trim()) {
      this.failCapture(requestId, '未读取到可翻译的选文。');
      return;
    }
    if (text.length > 8000) {
      this.failCapture(requestId, '选文超过 8000 字符，请缩短后重试。');
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.publish({ requestId, status: 'translating', sourceText: text });
    if (!this.active(requestId, controller)) return;
    this.timer = setTimeout(() => {
      if (!this.active(requestId, controller)) return;
      this.controller = undefined;
      this.timer = undefined;
      controller.abort(new Error('translation-timeout'));
      this.publish({ requestId, status: 'error', sourceText: text, message: '翻译等待超时，请重试。' });
    }, this.options.timeoutMs ?? 90_000);
    void this.run(requestId, text, controller);
  }

  failCapture(requestId: number, message: string): void {
    if (!this.current(requestId) || this.state.status !== 'capturing') return;
    this.publish({ requestId, status: 'error', message: message || '读取选文失败，请重试。' });
  }

  retry(requestId: number): void {
    if (!this.current(requestId) || !this.state.sourceText || !['success', 'error'].includes(this.state.status)) return;
    const text = this.state.sourceText;
    const next = this.startCapture();
    this.translateCaptured(next, text);
  }

  cancel(requestId?: number): void {
    if (this.disposed || (requestId !== undefined && requestId !== this.state.requestId)) return;
    const next = ++this.generation;
    this.abortActive();
    this.publish({ requestId: next, status: 'idle' });
  }

  dispose(): void {
    if (this.disposed) return;
    this.cancel();
    this.disposed = true;
    this.listeners.clear();
  }

  private current(requestId: number): boolean {
    return !this.disposed && this.generation === requestId && this.state.requestId === requestId;
  }

  private active(requestId: number, controller: AbortController): boolean {
    return this.current(requestId) && this.controller === controller && this.state.status === 'translating';
  }

  private abortActive(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const controller = this.controller;
    this.controller = undefined;
    controller?.abort(new Error('translation-cancelled'));
  }

  private publish(state: InstantTranslationState): void {
    this.state = { ...state };
    for (const listener of [this.options.onChange, ...this.listeners]) {
      try { listener?.(this.getState()); } catch { /* A closed consumer cannot revive or fail the request. */ }
    }
  }

  private async run(requestId: number, text: string, controller: AbortController): Promise<void> {
    try {
      let apiKey: string | null | undefined;
      try { apiKey = await this.options.getApiKey(); }
      catch {
        if (this.active(requestId, controller)) throw new Error('API 密钥暂时无法读取，请返回书架设置重新保存。');
        return;
      }
      if (!this.active(requestId, controller)) return;
      if (!apiKey?.trim()) throw new Error('请返回书架设置 DeepSeek API 密钥。');
      const result = await (this.options.translate ?? translateText)({ text, sourceLanguage: 'auto' }, {
        apiKey, model: this.options.getModel(), signal: controller.signal,
      });
      if (!this.active(requestId, controller)) return;
      if (result.sourceText !== text || !result.translatedText?.trim()) throw new Error('翻译结果不完整，请重试。');
      this.publish({ requestId, status: 'success', sourceText: text, translatedText: result.translatedText });
    } catch (error) {
      if (!this.active(requestId, controller)) return;
      this.publish({ requestId, status: 'error', sourceText: text, message: error instanceof Error ? error.message : '翻译未完成，请重试。' });
    } finally {
      if (this.controller === controller) {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        this.controller = undefined;
      }
    }
  }
}
