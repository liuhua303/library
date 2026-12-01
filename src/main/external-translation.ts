import { app, BrowserWindow, clipboard, globalShortcut, ipcMain, Menu, nativeImage, screen, Tray } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { InstantTranslationService } from './instant-translation';
import { captureFailureMessages, loadSelectionCapture, type SelectionCapture } from './selection-capture';
import { DEFAULT_TRANSLATION_SHORTCUT, translationPopupBounds, validExternalTranslationPreferences, type ExternalTranslationSettings } from '../shared/external-translation';
import type { InstantTranslationState } from '../shared/instant-translation';

interface Options {
  getApiKey(): Promise<string | null | undefined>;
  getModel(): string;
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
  onSettingsChanged(): void;
  openMainWindow(): Promise<void>;
  isQuitting(): boolean;
  capture?: SelectionCapture;
}

export class ExternalTranslation {
  readonly service: InstantTranslationService;
  private capture?: SelectionCapture;
  private nativeError = '';
  private enabled = false;
  private shortcut = DEFAULT_TRANSLATION_SHORTCUT;
  private registered?: string;
  private registrationError = '';
  private tray?: Tray;
  private popup: BrowserWindow | null = null;
  private capturing?: number;
  private readonly captureWork = new Set<Promise<void>>();
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: Options) {
    try { this.capture = options.capture ?? loadSelectionCapture(); }
    catch { this.nativeError = '取词组件未加载，请重新构建应用。'; }
    this.service = new InstantTranslationService({ getApiKey: options.getApiKey, getModel: options.getModel });
    this.unsubscribe = this.service.subscribe(state => this.sendState(state));
    this.registerIpc();
  }

  initialize(): void {
    try {
      const value = validExternalTranslationPreferences({ enabled: this.options.getSetting('externalTranslation.enabled') === 'true', shortcut: this.options.getSetting('externalTranslation.shortcut') || DEFAULT_TRANSLATION_SHORTCUT });
      this.enabled = value.enabled;
      this.shortcut = value.shortcut;
    } catch { this.enabled = false; }
    if (this.enabled && this.capture) {
      try { this.ensureTray(); this.registerShortcut(); }
      catch { this.enabled = false; this.registrationError = '后台入口创建失败，请重新开启划词翻译。'; }
    } else if (this.enabled) this.enabled = false;
  }

  getSettings(): ExternalTranslationSettings {
    const accessibilityGranted = Boolean(this.capture?.hasAccessibilityPermission());
    return {
      enabled: this.enabled, shortcut: this.shortcut, shortcutRegistered: Boolean(this.registered),
      accessibilityGranted, nativeAvailable: Boolean(this.capture),
      ...((this.nativeError || this.registrationError || (this.enabled && !accessibilityGranted ? '需要辅助功能授权。' : ''))
        ? { message: this.nativeError || this.registrationError || '需要辅助功能授权。' } : {}),
    };
  }

  savePreferences(input: unknown): void {
    const next = validExternalTranslationPreferences(input);
    if (next.enabled && !this.capture) throw new Error(this.nativeError);
    if (next.enabled) {
      this.ensureTray();
      if (this.registered !== next.shortcut) {
        let success = false;
        try { success = globalShortcut.register(next.shortcut, () => this.handleShortcut()); } catch { /* Invalid OS accelerator. */ }
        if (!success) { if (!this.enabled) { this.tray?.destroy(); this.tray = undefined; } throw new Error('快捷键不可用或已被占用，请更换快捷键。'); }
        if (this.registered) globalShortcut.unregister(this.registered);
        this.registered = next.shortcut;
      }
    } else {
      this.cancelCurrent(); this.closePopup();
      if (this.registered) globalShortcut.unregister(this.registered);
      this.registered = undefined;
      this.tray?.destroy(); this.tray = undefined;
    }
    this.enabled = next.enabled; this.shortcut = next.shortcut; this.registrationError = '';
    this.options.setSetting('externalTranslation.enabled', String(next.enabled));
    this.options.setSetting('externalTranslation.shortcut', next.shortcut);
    this.options.onSettingsChanged();
  }

  requestPermission(): void { this.capture?.requestAccessibilityPermission(); }
  shouldStayRunning(): boolean { return this.enabled && Boolean(this.tray) && !this.disposed; }

  async trigger(): Promise<void> {
    if (this.disposed || !this.enabled || this.options.isQuitting() || !this.capture) return;
    this.cancelCurrent();
    this.closePopup();
    const requestId = this.service.startCapture();
    this.capturing = requestId;
    const point = screen.getCursorScreenPoint();
    // Call synchronously at the shortcut boundary so the native job snapshots
    // this foreground window, before waiting for an earlier copy to restore.
    let pending: ReturnType<SelectionCapture['captureSelection']>;
    try { pending = this.capture.captureSelection(requestId); }
    catch { pending = Promise.reject(new Error('capture-failed')); }
    const work = (async () => {
      try {
        const result = await pending;
        if (!this.isCurrent(requestId)) return;
        this.capturing = undefined;
        if (result.status === 'cancelled') { this.service.cancel(requestId); return; }
        if (result.clipboardRestored === false) this.service.failCapture(requestId, '剪贴板未能恢复，请检查剪贴板内容后重试。');
        else if (result.status !== 'ok' || !result.text?.trim()) this.service.failCapture(requestId,
          result.status === 'permission' && process.platform === 'win32' ? '无法读取受保护或管理员权限窗口的选文。' : captureFailureMessages[result.status] || captureFailureMessages.empty);
        else this.service.translateCaptured(requestId, result.text);
      } catch { if (this.isCurrent(requestId)) this.service.failCapture(requestId, captureFailureMessages.error); }
      if (this.isCurrent(requestId)) await this.showPopup(requestId, point);
    })();
    this.captureWork.add(work);
    try { await work; } finally { this.captureWork.delete(work); }
  }

  cancelCurrent(): void {
    if (this.capturing !== undefined) this.capture?.cancelCapture(this.capturing);
    this.capturing = undefined;
    this.service.cancel();
  }

  closePopup(): void {
    const window = this.popup;
    this.popup = null;
    if (window && !window.isDestroyed()) window.destroy();
  }

  prepareQuit(): void { this.cancelCurrent(); this.closePopup(); }
  hasPendingCapture(): boolean { return this.captureWork.size > 0; }
  async settled(): Promise<void> { await Promise.allSettled([...this.captureWork]); }

  dispose(): void {
    this.disposed = true; this.prepareQuit(); this.unsubscribe(); this.service.dispose();
    if (this.registered) globalShortcut.unregister(this.registered);
    this.registered = undefined;
    this.tray?.destroy(); this.tray = undefined;
    for (const name of ['get-state', 'retry', 'cancel', 'copy-result', 'close']) ipcMain.removeHandler(`translation:${name}`);
  }

  private isCurrent(id: number): boolean {
    return !this.disposed && !this.options.isQuitting() && this.service.getState().requestId === id && this.service.getState().status !== 'idle';
  }

  private registerShortcut(): void {
    try {
      if (globalShortcut.register(this.shortcut, () => this.handleShortcut())) { this.registered = this.shortcut; this.registrationError = ''; }
      else this.registrationError = '快捷键已被占用，请在设置中更换。';
    } catch { this.registrationError = '快捷键不可用，请在设置中更换。'; }
  }

  private handleShortcut(): void {
    void this.trigger().catch(() => {
      if (!this.disposed && !this.options.isQuitting()) {
        this.registrationError = '翻译窗口暂时无法打开，请重试。';
        this.options.onSettingsChanged();
      }
    });
  }

  private ensureTray(): void {
    if (this.tray) return;
    const pixels = Buffer.alloc(32 * 32 * 4);
    for (let y = 5; y < 27; y++) for (let x = 4; x < 28; x++) {
      const ink = x === 4 || x === 15 || x === 16 || x === 27 || y === 5 || y === 26 || ((y === 11 || y === 17) && x > 7 && x < 24);
      if (ink) pixels[(y * 32 + x) * 4 + 3] = 255;
    }
    const icon = nativeImage.createFromBitmap(pixels, { width: 32, height: 32, scaleFactor: 2 });
    if (process.platform === 'darwin') icon.setTemplateImage(true);
    this.tray = new Tray(icon);
    this.tray.setToolTip('阅间 · 划词翻译');
    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开阅间', click: () => void this.options.openMainWindow() },
      { type: 'separator' }, { label: '退出阅间', click: () => app.quit() },
    ]));
    this.tray.on('click', () => void this.options.openMainWindow());
  }

  private async showPopup(requestId: number, point: { x: number; y: number }): Promise<void> {
    if (!this.isCurrent(requestId)) return;
    const rendererUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
    const window = new BrowserWindow({
      ...translationPopupBounds(point, screen.getDisplayNearestPoint(point).workArea),
      title: '阅间 · 翻译', show: false, frame: false, resizable: false, minimizable: false,
      maximizable: false, alwaysOnTop: true, skipTaskbar: true, backgroundColor: '#ffffff',
      webPreferences: { preload: path.join(__dirname, 'translation-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, backgroundThrottling: false },
    });
    this.popup = window;
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-attach-webview', event => event.preventDefault());
    window.webContents.on('will-navigate', event => event.preventDefault());
    const dismiss = () => { if (this.popup === window) { this.popup = null; this.cancelCurrent(); if (!window.isDestroyed()) window.destroy(); } };
    window.on('blur', dismiss);
    window.on('close', dismiss);
    window.on('closed', () => { if (this.popup === window) { this.popup = null; this.cancelCurrent(); } });
    window.webContents.on('render-process-gone', dismiss);
    try {
      if (rendererUrl) await window.loadURL(`${rendererUrl.replace(/\/$/, '')}/?view=translation`);
      else await window.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { view: 'translation' } });
      if (this.popup !== window || !this.isCurrent(requestId) || window.isDestroyed()) { if (!window.isDestroyed()) window.destroy(); return; }
      window.webContents.send('translation:state', this.service.getState());
      window.show(); window.focus();
    } catch { if (this.popup === window) { this.closePopup(); this.service.cancel(); } }
  }

  private sendState(state: InstantTranslationState): void {
    if (this.popup && !this.popup.isDestroyed()) this.popup.webContents.send('translation:state', state);
  }

  private assertPopup(event: IpcMainInvokeEvent): void {
    if (!this.popup || event.sender !== this.popup.webContents || event.senderFrame !== this.popup.webContents.mainFrame) throw new Error('不允许的翻译调用。');
  }

  private registerIpc(): void {
    const handle = (name: string, fn: (...args: unknown[]) => unknown) => ipcMain.handle(`translation:${name}`, (event, ...args: unknown[]) => { this.assertPopup(event); return fn(...args); });
    const id = (value: unknown): number => { if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error('翻译请求无效。'); return Number(value); };
    handle('get-state', () => this.service.getState());
    handle('retry', value => this.service.retry(id(value)));
    handle('cancel', value => this.service.cancel(id(value)));
    handle('close', () => { this.cancelCurrent(); this.closePopup(); });
    handle('copy-result', async value => {
      const state = this.service.getState();
      if (id(value) !== state.requestId || state.status !== 'success' || !state.translatedText) throw new Error('当前没有可复制的译文。');
      await clipboard.writeText(state.translatedText);
    });
  }
}
