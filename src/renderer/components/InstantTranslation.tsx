import { useEffect, useRef, useState } from 'react';
import { Check, Copy, LoaderCircle, RotateCcw, X } from 'lucide-react';
import type { InstantTranslationState } from '../../shared/instant-translation';

export function InstantTranslation() {
  const [state, setState] = useState<InstantTranslationState>({ requestId: 0, status: 'idle' });
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const current = useRef({ active: false, generation: 0 });
  const perform = (action: () => Promise<unknown>, onSuccess?: () => void) => {
    const generation = current.current.generation;
    setError('');
    void Promise.resolve().then(action).then(() => {
      if (current.current.active && generation === current.current.generation) onSuccess?.();
    }).catch(reason => {
      if (current.current.active && generation === current.current.generation) setError(reason instanceof Error ? reason.message : '操作失败，请重试。');
    });
  };
  useEffect(() => {
    let active = true;
    current.current.active = true;
    let receivedEvent = false;
    const off = window.instantTranslationApi.onStateChanged(next => { receivedEvent = true; if (active) { current.current.generation++; setState(next); setError(''); setCopied(false); } });
    void window.instantTranslationApi.getState().then(next => { if (active && !receivedEvent) { current.current.generation++; setState(next); } }).catch(() => { if (active && !receivedEvent) setError('读取翻译状态失败。'); });
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') perform(() => window.instantTranslationApi.close()); };
    document.addEventListener('keydown', key);
    return () => { active = false; current.current.active = false; current.current.generation++; off(); document.removeEventListener('keydown', key); };
  }, []);
  return <main className="instant-translation" aria-label="划词翻译">
    <header className="instant-translation-header"><h1>翻译</h1><button className="icon-button" aria-label="关闭翻译" onClick={() => perform(() => window.instantTranslationApi.close())}><X size={18} /></button></header>
    <div className="instant-translation-content">
      {state.sourceText && <details className="instant-translation-source"><summary>原文</summary><p lang="und">{state.sourceText}</p></details>}
      {(state.status === 'capturing' || state.status === 'translating') && <p className="instant-translation-loading" role="status"><LoaderCircle size={17} className="spinning" />{state.status === 'capturing' ? '正在读取选文' : '正在翻译'}</p>}
      {state.status === 'success' && <p className="instant-translation-result" lang="zh-CN">{state.translatedText}</p>}
      {state.status === 'error' && <p className="inline-error" role="alert">{state.message}</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
    </div>
    <footer className="instant-translation-actions">
      {state.sourceText && (state.status === 'success' || state.status === 'error') && <button className="text-button" onClick={() => perform(() => window.instantTranslationApi.retry(state.requestId))}><RotateCcw size={15} />重试</button>}
      {state.status === 'success' && <button className="text-button" onClick={() => perform(() => window.instantTranslationApi.copyResult(state.requestId), () => setCopied(true))}>{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? '已复制' : '复制译文'}</button>}
    </footer>
  </main>;
}
