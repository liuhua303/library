import path from 'node:path';
import { app } from 'electron';

export interface SelectionCaptureResult {
  status: 'ok' | 'empty' | 'permission' | 'unsupported' | 'clipboard-unavailable' | 'foreground-changed' | 'cancelled' | 'timeout' | 'too-long' | 'error';
  text?: string;
  method?: 'accessibility' | 'copy';
  message?: string;
  clipboardRestored?: boolean;
}

export interface SelectionCapture {
  captureSelection(requestId: number): Promise<SelectionCaptureResult>;
  cancelCapture(requestId: number): void;
  hasAccessibilityPermission(): boolean;
  requestAccessibilityPermission(): boolean;
}

export function loadSelectionCapture(): SelectionCapture {
  // An unpacked Node-API module runs in the host process, including its macOS
  // accessibility identity. No document text crosses a shell command line.
  const filename = !app.isPackaged && process.env.APP_TEST_MODE === '1' && process.env.SELECTION_TEST_FIXTURE === '1'
    ? path.join(__dirname, '..', 'native', 'build', 'Release', 'selection_fixture.node')
    : path.join(__dirname, 'native', 'selection.node');
  return require(filename) as SelectionCapture;
}

export const captureFailureMessages: Record<SelectionCaptureResult['status'], string> = {
  ok: '', empty: '请先在其他应用中选中文字。', permission: '请授予阅间辅助功能权限后重试。',
  unsupported: '暂时无法读取这个应用的选文。', 'clipboard-unavailable': '无法完整备份剪贴板，请先保存剪贴板内容后重试。',
  'foreground-changed': '当前窗口已变化，请重新选择文字。', cancelled: '', timeout: '读取选文超时，请重试。', 'too-long': '选文超过 8,000 字符，请缩小范围。', error: '读取选文失败，请重试。',
};
