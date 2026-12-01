import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { SelectionCapture, SelectionCaptureResult } from '../src/main/selection-capture';

const mocks = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>(), shortcuts: new Map<string, () => void>(), conflicts: new Set<string>(), windows: [] as any[], trays: [] as any[], copy: vi.fn(async (_text: string) => {}) }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Window extends EventEmitter {
    destroyed = false; visible = false;
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn(), setWindowOpenHandler: vi.fn() });
    constructor(readonly options: unknown) { super(); mocks.windows.push(this); }
    async loadFile() {}
    async loadURL() {}
    isDestroyed() { return this.destroyed; }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('closed'); } }
    show() { this.visible = true; }
    focus() {}
  }
  class Tray extends EventEmitter {
    destroyed = false;
    constructor(_icon: unknown) { super(); mocks.trays.push(this); }
    setToolTip() {}
    setContextMenu() {}
    destroy() { this.destroyed = true; }
  }
  return {
    app: { isPackaged: true, quit: vi.fn() }, BrowserWindow: Window, Tray,
    clipboard: { writeText: mocks.copy }, Menu: { buildFromTemplate: (items: unknown) => items },
    nativeImage: { createFromBitmap: () => ({ setTemplateImage() {} }) },
    screen: { getCursorScreenPoint: () => ({ x: 500, y: 300 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }) },
    globalShortcut: { register: (key: string, fn: () => void) => { if (mocks.conflicts.has(key)) return false; mocks.shortcuts.set(key, fn); return true; }, unregister: (key: string) => mocks.shortcuts.delete(key) },
    ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => mocks.handlers.set(name, fn), removeHandler: (name: string) => mocks.handlers.delete(name) },
  };
});

import { ExternalTranslation } from '../src/main/external-translation';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

let runtime: ExternalTranslation;
let capture: { captureSelection: Mock<SelectionCapture['captureSelection']>; cancelCapture: Mock<SelectionCapture['cancelCapture']>; hasAccessibilityPermission: () => boolean; requestAccessibilityPermission: Mock<SelectionCapture['requestAccessibilityPermission']> };
let saved: Map<string, string>;
let quitting: boolean;

beforeEach(() => {
  for (const collection of [mocks.handlers, mocks.shortcuts, mocks.conflicts]) collection.clear();
  mocks.windows.length = 0; mocks.trays.length = 0; mocks.copy.mockClear();
  saved = new Map(); quitting = false;
  capture = { captureSelection: vi.fn(async () => ({ status: 'empty' } as SelectionCaptureResult)), cancelCapture: vi.fn(), hasAccessibilityPermission: () => true, requestAccessibilityPermission: vi.fn(() => true) };
  runtime = new ExternalTranslation({ capture, getApiKey: async () => null, getModel: () => 'synthetic-model', getSetting: key => saved.get(key), setSetting: (key, value) => { saved.set(key, value); }, onSettingsChanged: vi.fn(), openMainWindow: async () => {}, isQuitting: () => quitting });
  runtime.initialize();
});
afterEach(() => { runtime.dispose(); vi.unstubAllGlobals(); });

const enable = (shortcut = 'Ctrl+Alt+T') => runtime.savePreferences({ enabled: true, shortcut });
const trusted = (window = mocks.windows.at(-1)) => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });

describe('external translation host integration', () => {
  it('stays off by default and rolls back a conflicted first activation', () => {
    expect(runtime.shouldStayRunning()).toBe(false);
    mocks.conflicts.add('Ctrl+Alt+T');
    expect(() => enable()).toThrow(/占用/);
    expect(saved.size).toBe(0);
    expect(runtime.shouldStayRunning()).toBe(false);
    expect(mocks.trays.every(tray => tray.destroyed)).toBe(true);
  });
  it('retains the previous binding and preferences when rebinding conflicts', () => {
    enable(); mocks.conflicts.add('Ctrl+Shift+T');
    expect(() => enable('Ctrl+Shift+T')).toThrow();
    expect(mocks.shortcuts.has('Ctrl+Alt+T')).toBe(true);
    expect(runtime.getSettings().shortcut).toBe('Ctrl+Alt+T');
    expect(saved.get('externalTranslation.shortcut')).toBe('Ctrl+Alt+T');
  });
  it('does not capture while disabled or quitting, and clearing the feature releases its background entry', async () => {
    await runtime.trigger();
    enable(); quitting = true; await runtime.trigger();
    expect(capture.captureSelection).not.toHaveBeenCalled();
    quitting = false;
    runtime.savePreferences({ enabled: false, shortcut: 'Ctrl+Alt+T' });
    expect(runtime.shouldStayRunning()).toBe(false);
    expect(mocks.shortcuts.size).toBe(0);
  });
  it('keeps clipboard failures separate from translation and never reads existing clipboard text', async () => {
    enable(); capture.captureSelection.mockResolvedValue({ status: 'clipboard-unavailable' });
    await runtime.trigger();
    expect(runtime.service.getState()).toMatchObject({ status: 'error', message: expect.stringContaining('剪贴板') });
    expect(runtime.service.getState().sourceText).toBeUndefined();
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.windows.at(-1).visible).toBe(true);
  });
  it('snapshots the new target immediately and discards an obsolete native result', async () => {
    enable();
    const first = deferred<SelectionCaptureResult>();
    capture.captureSelection.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ status: 'ok', text: 'Second selection.' });
    const old = runtime.trigger();
    await vi.waitFor(() => expect(capture.captureSelection).toHaveBeenCalledTimes(1));
    const oldId = capture.captureSelection.mock.calls[0][0];
    const next = runtime.trigger();
    expect(capture.cancelCapture).toHaveBeenCalledWith(oldId);
    expect(capture.captureSelection).toHaveBeenCalledTimes(2);
    first.resolve({ status: 'ok', text: 'Obsolete selection.' });
    await Promise.all([old, next]);
    await vi.waitFor(() => expect(runtime.service.getState().status).toBe('error'));
    expect(runtime.service.getState().sourceText).toBe('Second selection.');
    expect(mocks.windows).toHaveLength(1);
    expect(mocks.windows[0].webContents.send.mock.calls.every((call: any[]) => !JSON.stringify(call).includes('Obsolete'))).toBe(true);
  });
  it('rejects IPC from other windows and child frames, including clipboard writes', async () => {
    enable(); await runtime.trigger();
    const get = mocks.handlers.get('translation:get-state')!;
    expect(() => get({ sender: {}, senderFrame: {} })).toThrow(/不允许/);
    expect(() => get({ sender: trusted().sender, senderFrame: {} })).toThrow(/不允许/);
    expect(get(trusted()).status).toBe('error');
    await expect(mocks.handlers.get('translation:copy-result')!(trusted(), 999)).rejects.toThrow(/可复制/);
    expect(mocks.copy).not.toHaveBeenCalled();
  });
  it('keeps the background entry when a popup blurs, and an old window cannot dismiss its replacement', async () => {
    enable(); await runtime.trigger(); const old = mocks.windows.at(-1);
    await runtime.trigger(); const current = mocks.windows.at(-1);
    old.emit('blur');
    expect(current.destroyed).toBe(false);
    expect(runtime.service.getState().status).toBe('error');
    current.emit('blur');
    expect(runtime.service.getState().status).toBe('idle');
    expect(runtime.shouldStayRunning()).toBe(true);
  });
  it('cancels pending capture at quit and exposes settlement before the host terminates', async () => {
    enable(); const gate = deferred<SelectionCaptureResult>();
    capture.captureSelection.mockReturnValueOnce(gate.promise);
    const running = runtime.trigger();
    await vi.waitFor(() => expect(capture.captureSelection).toHaveBeenCalledTimes(1));
    quitting = true; runtime.prepareQuit();
    expect(runtime.hasPendingCapture()).toBe(true);
    expect(capture.cancelCapture).toHaveBeenCalled();
    gate.resolve({ status: 'cancelled', clipboardRestored: true });
    await runtime.settled(); await running;
    expect(runtime.hasPendingCapture()).toBe(false);
    expect(mocks.windows).toHaveLength(0);
    expect(mocks.shortcuts.size).toBe(1);
  });
});
