import { describe, expect, it } from 'vitest';
import { DEFAULT_TRANSLATION_SHORTCUT, translationPopupBounds, validExternalTranslationPreferences } from '../src/shared/external-translation';

describe('external translation preferences', () => {
  it('accepts the cross-platform default and custom platform accelerators', () => {
    for (const shortcut of [DEFAULT_TRANSLATION_SHORTCUT, 'Ctrl+Shift+F8', 'Cmd+Alt+T']) {
      expect(validExternalTranslationPreferences({ enabled: true, shortcut })).toEqual({ enabled: true, shortcut });
    }
  });
  it.each([null, [], { enabled: 'true', shortcut: DEFAULT_TRANSLATION_SHORTCUT }, { enabled: true, shortcut: 'T' }, { enabled: true, shortcut: 'Ctrl++' }, { enabled: true, shortcut: 'Ctrl+Control+T' }, { enabled: true, shortcut: 'Ctrl+rm -rf' }, { enabled: true, shortcut: 'Shift+T' }])('rejects malformed or unmodified shortcut %j', input => {
    expect(() => validExternalTranslationPreferences(input)).toThrow();
  });
  it('keeps the popup inside negative-coordinate and small work areas', () => {
    expect(translationPopupBounds({ x: -1, y: 999 }, { x: -1200, y: -40, width: 1200, height: 900 })).toEqual({ x: -420, y: 400, width: 420, height: 460 });
    expect(translationPopupBounds({ x: 399, y: 299 }, { x: 0, y: 0, width: 320, height: 240 })).toEqual({ x: 0, y: 0, width: 320, height: 240 });
  });
});
