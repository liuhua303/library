export type InstantTranslationStatus = 'idle' | 'capturing' | 'translating' | 'success' | 'error';

export interface InstantTranslationState {
  requestId: number;
  status: InstantTranslationStatus;
  sourceText?: string;
  translatedText?: string;
  message?: string;
}

export interface InstantTranslationApi {
  getState(): Promise<InstantTranslationState>;
  onStateChanged(listener: (state: InstantTranslationState) => void): () => void;
  retry(requestId: number): Promise<void>;
  cancel(requestId: number): Promise<void>;
  copyResult(requestId: number): Promise<void>;
  close(): Promise<void>;
}

declare global {
  interface Window {
    instantTranslationApi: InstantTranslationApi;
  }
}
