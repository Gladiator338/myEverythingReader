import { useEffect, useState } from 'react';
import type { FontInfo, FontsState, ReaderTheme, ThemesState } from '@shelfsync/core';
import { blobUrl, nodeOrigin } from './api.ts';

const SERIF = "Georgia, 'Iowan Old Style', 'Times New Roman', serif";
const SANS = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

export const BUILT_IN: Record<string, ReaderTheme> = {
  light: { name: 'Light', bg: '#ffffff', fg: '#1d1d1f', link: '#1a5fb4', line: '#e5e5e5', fontFamily: SERIF, lineHeight: 1.6, margin: 6, paragraphSpacing: 0.6, builtIn: true },
  sepia: { name: 'Sepia', bg: '#f4ecd8', fg: '#433422', link: '#8a4b16', line: '#e0d4b8', fontFamily: SERIF, lineHeight: 1.6, margin: 6, paragraphSpacing: 0.6, builtIn: true },
  paper: { name: 'Paper', bg: '#ecebe6', fg: '#2b2b2b', link: '#2d5d7b', line: '#d6d4cd', fontFamily: SANS, lineHeight: 1.55, margin: 8, paragraphSpacing: 0.8, builtIn: true },
  dark: { name: 'Dark', bg: '#1b1a17', fg: '#d8d4cc', link: '#8ab4f8', line: '#33302b', fontFamily: SERIF, lineHeight: 1.6, margin: 6, paragraphSpacing: 0.6, builtIn: true },
  black: { name: 'Black (OLED)', bg: '#000000', fg: '#c8c8c8', link: '#7fb0ff', line: '#222222', fontFamily: SERIF, lineHeight: 1.6, margin: 6, paragraphSpacing: 0.6, builtIn: true },
};

export const FONT_CHOICES = [
  { label: 'Serif', value: SERIF },
  { label: 'Sans-serif', value: SANS },
  { label: 'Monospace', value: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace" },
  { label: "Book's own fonts", value: '' },
];

// Synced themes and fonts come from other devices and end up inside CSS (also in EPUB
// pages), so every value is checked: colours must be #rrggbb, numbers are clamped, and
// font names may not contain characters that could end a CSS string or rule.
const COLOR = /^#[0-9a-f]{6}$/i;
const color = (v: unknown, fallback: string) => (typeof v === 'string' && COLOR.test(v) ? v : fallback);
const num = (v: unknown, min: number, max: number, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);
export const safeFamily = (v: unknown) => (typeof v === 'string' ? v.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60) : '');
/** CSS font-family value for one of the user's fonts (with a fallback). */
export const customFamilyValue = (family: string) => `"${safeFamily(family)}", ${SERIF}`;
/** A font-family list: the built-in choices, or one quoted custom family. */
function fontFamily(v: unknown): string {
  if (typeof v !== 'string' || !v) return '';
  if (FONT_CHOICES.some((f) => f.value === v)) return v;
  const fam = safeFamily(v.match(/^"([^"]*)"/)?.[1] ?? v);
  return fam ? customFamilyValue(fam) : '';
}

export function sanitizeTheme(t: unknown): ReaderTheme | undefined {
  if (!t || typeof t !== 'object') return undefined;
  const x = t as Partial<ReaderTheme>;
  const base = BUILT_IN.light;
  return {
    name: typeof x.name === 'string' && x.name.trim() ? x.name.slice(0, 40) : 'Theme',
    bg: color(x.bg, base.bg),
    fg: color(x.fg, base.fg),
    link: color(x.link, base.link),
    line: color(x.line, base.line),
    fontFamily: fontFamily(x.fontFamily),
    lineHeight: num(x.lineHeight, 1, 3, base.lineHeight),
    margin: num(x.margin, 0, 25, base.margin),
    paragraphSpacing: num(x.paragraphSpacing, 0, 3, base.paragraphSpacing),
  };
}

/** Built-in themes plus the custom ones synced across devices (deleted and invalid ones skipped). */
export function allThemes(synced: ThemesState | undefined): Record<string, ReaderTheme> {
  const out: Record<string, ReaderTheme> = { ...BUILT_IN };
  for (const [k, r] of Object.entries(synced ?? {})) {
    const t = sanitizeTheme(r.value);
    if (t) out[k.slice('theme:'.length)] = t;
  }
  return out;
}

const FONT_FORMATS = new Set(['truetype', 'opentype', 'woff', 'woff2']);
const BLOB = /^sha256:[0-9a-f]{64}$/;

export function liveFonts(fonts: FontsState | undefined): FontInfo[] {
  return Object.values(fonts ?? {})
    .map((r) => r.value)
    .filter((f): f is FontInfo => !!f && typeof f.blob === 'string' && BLOB.test(f.blob) && FONT_FORMATS.has(f.format) && !!safeFamily(f.family))
    .map((f) => ({ ...f, family: safeFamily(f.family) }));
}

/** @font-face rules for the user's synced fonts. URLs are absolute so they also work inside EPUB iframes. */
export function fontFaceCss(fonts: FontInfo[]): string {
  const base = nodeOrigin();
  return fonts
    .map((f) => `@font-face { font-family: ${JSON.stringify(f.family)}; src: url(${JSON.stringify(new URL(blobUrl(f.blob), base).href)}) format(${JSON.stringify(f.format)}); font-display: swap; }`)
    .join('\n');
}

/** Keeps a <style> with the user's fonts in the app document. */
export function useFontFaces(fonts: FontsState | undefined) {
  useEffect(() => {
    let el = document.getElementById('shelf-fonts') as HTMLStyleElement | null;
    if (!el) {
      el = document.createElement('style');
      el.id = 'shelf-fonts';
      document.head.appendChild(el);
    }
    el.textContent = fontFaceCss(liveFonts(fonts));
  }, [fonts]);
}

export function isDark(hex: string): boolean {
  const m = hex.replace('#', '').match(/.{2}/g);
  if (!m) return false;
  const [r, g, b] = m.map((x) => parseInt(x, 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.45;
}

/** CSS variables for the reader chrome and text views. */
export function themeVars(t: ReaderTheme): React.CSSProperties {
  return {
    '--r-bg': t.bg,
    '--r-fg': t.fg,
    '--r-link': t.link,
    '--r-line': t.line,
    '--r-font': t.fontFamily || 'inherit',
    '--r-lh': String(t.lineHeight),
    '--r-margin': `${t.margin}%`,
    '--r-para': `${t.paragraphSpacing}em`,
  } as React.CSSProperties;
}

// ---- per-device preferences -------------------------------------------------

export interface DevicePrefs {
  themeId: string;
  /** follow the OS light/dark setting, using these two themes */
  followSystem: boolean;
  lightThemeId: string;
  darkThemeId: string;
  fontScale: number;
  /** app chrome (library, settings) */
  ui: 'system' | 'light' | 'dark';
  epubFlow: 'paginated' | 'scrolled';
  pdfMode: 'page' | 'scroll';
  comicFit: 'page' | 'width' | 'height';
  comicRtl: boolean;
  /** width of each side tap zone, % of the screen; 0 disables */
  tapZone: number;
  tapCenterToggles: boolean;
  swapTapZones: boolean;
  ttsRate: number;
  ttsVoice: string;
}

const PREFS_KEY = 'shelfsync.prefs';
export const DEFAULT_PREFS: DevicePrefs = {
  themeId: 'light',
  followSystem: false,
  lightThemeId: 'light',
  darkThemeId: 'dark',
  fontScale: 1,
  ui: 'system',
  epubFlow: 'paginated',
  pdfMode: 'page',
  comicFit: 'page',
  comicRtl: false,
  tapZone: 18,
  tapCenterToggles: true,
  swapTapZones: false,
  ttsRate: 1,
  ttsVoice: '',
};

function loadPrefs(): DevicePrefs {
  try {
    const legacy = JSON.parse(localStorage.getItem('shelfsync.reader') ?? '{}'); // v0.1 reader settings
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}');
    return { ...DEFAULT_PREFS, ...(legacy.theme ? { themeId: legacy.theme, fontScale: legacy.fontScale ?? 1 } : {}), ...saved };
  } catch {
    return DEFAULT_PREFS;
  }
}

const listeners = new Set<(p: DevicePrefs) => void>();
let current = loadPrefs();

export function setPrefs(patch: Partial<DevicePrefs>) {
  current = { ...current, ...patch };
  localStorage.setItem(PREFS_KEY, JSON.stringify(current));
  for (const l of listeners) l(current);
}

/** Device-local view settings; position and annotations sync, these don't. */
export function usePrefs(): [DevicePrefs, (patch: Partial<DevicePrefs>) => void] {
  const [p, setP] = useState(current);
  useEffect(() => {
    listeners.add(setP);
    return () => void listeners.delete(setP);
  }, []);
  return [p, setPrefs];
}

function useSystemDark() {
  const [dark, setDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const h = () => setDark(mq.matches);
    mq.addEventListener('change', h);
    return () => mq.removeEventListener('change', h);
  }, []);
  return dark;
}

/** The theme to read with on this device right now. */
export function useActiveTheme(synced: ThemesState | undefined): { id: string; theme: ReaderTheme } {
  const [prefs] = usePrefs();
  const dark = useSystemDark();
  const themes = allThemes(synced);
  const id = prefs.followSystem ? (dark ? prefs.darkThemeId : prefs.lightThemeId) : prefs.themeId;
  return themes[id] ? { id, theme: themes[id] } : { id: 'light', theme: BUILT_IN.light };
}

/** Applies the app chrome theme (library/settings) to <html>. */
export function useUiTheme() {
  const [prefs] = usePrefs();
  useEffect(() => {
    document.documentElement.dataset.ui = prefs.ui;
  }, [prefs.ui]);
}
