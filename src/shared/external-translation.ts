export const DEFAULT_TRANSLATION_SHORTCUT = 'CommandOrControl+Alt+T';

export interface ExternalTranslationSettings {
  enabled: boolean;
  shortcut: string;
  shortcutRegistered: boolean;
  accessibilityGranted: boolean;
  nativeAvailable: boolean;
  message?: string;
}

export interface ExternalTranslationPreferences {
  enabled: boolean;
  shortcut: string;
}

export function validExternalTranslationPreferences(value: unknown): ExternalTranslationPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('划词翻译设置无效。');
  const { enabled, shortcut } = value as Record<string, unknown>;
  if (typeof enabled !== 'boolean' || typeof shortcut !== 'string') throw new Error('划词翻译设置无效。');
  const normalized = shortcut.trim();
  const parts = normalized.split('+');
  const modifiers = parts.slice(0, -1);
  if (normalized.length > 100 || parts.length < 2 || parts.length > 5
    || !modifiers.every(part => /^(CommandOrControl|CmdOrCtrl|Control|Ctrl|Command|Cmd|Alt|Option|Shift|Super|Meta)$/i.test(part))
    || !modifiers.some(part => /^(CommandOrControl|CmdOrCtrl|Control|Ctrl|Command|Cmd|Alt|Option|Super|Meta)$/i.test(part))
    || !/^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space)$/i.test(parts.at(-1)!)) {
    throw new Error('请输入有效的快捷键，例如 CommandOrControl+Alt+T。');
  }
  const modifierNames = modifiers.map(part => part.toLowerCase().replace(/^(ctrl|control)$/, 'control').replace(/^(cmd|command)$/, 'command').replace(/^(option|alt)$/, 'alt').replace(/^(cmdorctrl|commandorcontrol)$/, 'commandorcontrol'));
  if (new Set(modifierNames).size !== modifiers.length) throw new Error('快捷键中不能重复修饰键。');
  return { enabled, shortcut: normalized };
}

export function translationPopupBounds(point: { x: number; y: number }, workArea: { x: number; y: number; width: number; height: number }) {
  const width = Math.min(420, workArea.width);
  const height = Math.min(460, workArea.height);
  return {
    width, height,
    x: Math.max(workArea.x, Math.min(point.x + 14, workArea.x + workArea.width - width)),
    y: Math.max(workArea.y, Math.min(point.y + 18, workArea.y + workArea.height - height)),
  };
}
