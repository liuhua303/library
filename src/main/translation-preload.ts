import { contextBridge, ipcRenderer } from 'electron';
import type { InstantTranslationApi, InstantTranslationState } from '../shared/instant-translation';

const api: InstantTranslationApi = {
  getState: () => ipcRenderer.invoke('translation:get-state'),
  retry: requestId => ipcRenderer.invoke('translation:retry', requestId),
  cancel: requestId => ipcRenderer.invoke('translation:cancel', requestId),
  copyResult: requestId => ipcRenderer.invoke('translation:copy-result', requestId),
  close: () => ipcRenderer.invoke('translation:close'),
  onStateChanged: listener => {
    const handler = (_event: Electron.IpcRendererEvent, state: InstantTranslationState) => listener(state);
    ipcRenderer.on('translation:state', handler);
    return () => ipcRenderer.removeListener('translation:state', handler);
  },
};
contextBridge.exposeInMainWorld('instantTranslationApi', api);
