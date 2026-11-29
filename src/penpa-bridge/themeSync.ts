import type { PenpaUserSettingsLike } from './types';

declare const UserSettings: PenpaUserSettingsLike | undefined;

export function syncParentThemeTokensSync(): void {
  try {
    if (window.parent && window.parent !== window) {
      const parentRootStyle = window.parent.document.documentElement.style;
      const selfRootStyle = document.documentElement?.style;
      if (parentRootStyle && selfRootStyle) {
        for (let i = 0; i < parentRootStyle.length; i++) {
          const propName = parentRootStyle.item(i);
          if (propName && propName.startsWith('--md-sys-color-')) {
            selfRootStyle.setProperty(propName, parentRootStyle.getPropertyValue(propName));
          }
        }
        if (parentRootStyle.colorScheme) {
          selfRootStyle.colorScheme = parentRootStyle.colorScheme;
        }
      }
    }
  } catch {
    // ignore
  }
}

export function applyMd3Tokens(tokens: Record<string, string> | null | undefined): void {
  if (!tokens || typeof tokens !== 'object') return;
  const rootStyle = document.documentElement?.style;
  if (!rootStyle) return;
  for (const k of Object.keys(tokens)) {
    if (k.startsWith('--md-sys-color-') && typeof tokens[k] === 'string') {
      rootStyle.setProperty(k, tokens[k]);
    }
  }
}

export function applyCustomCss(cssText: string): void {
  const id = 'penpaanywhere-custom-css';
  let el = document.getElementById(id);
  if (!cssText || typeof cssText !== 'string' || !cssText.trim()) {
    if (el?.parentNode) el.parentNode.removeChild(el);
    return;
  }
  if (!el) {
    el = document.createElement('style');
    el.id = id;
    (document.head || document.documentElement).appendChild(el);
  }
  el.textContent = cssText;
}

export function applyPenpaLanguage(
  lang: 'ZH' | 'EN' | 'JP',
  onApplied: (lang: 'ZH' | 'EN' | 'JP') => void,
  onAfterPatch: () => void,
): void {
  if (lang !== 'ZH' && lang !== 'EN' && lang !== 'JP') return;
  onApplied(lang);
  try {
    if (typeof UserSettings !== 'undefined') {
      UserSettings.app_language = lang;
      onAfterPatch();
      return;
    }
  } catch {
    // ignore
  }
  try {
    const opt = document.getElementById('language_opt') as HTMLSelectElement | null;
    if (opt) {
      opt.value = lang;
      opt.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } catch {
    // ignore
  }
  onAfterPatch();
}
