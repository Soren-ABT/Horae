import { applyColorMode } from './color-mode.js';

/**
 * Appearance preferences are device-local UI state. They never influence task authority, so they
 * live in `localStorage` next to the display profile rather than in the runtime store.
 */
export type MotionPreference = 'system' | 'reduced' | 'full';
export type AppearanceStyle = 'daylight' | 'paper' | 'prism';
export type InterfaceFont = 'theme' | 'source-han' | 'claude';
export type ContentFont = 'interface' | InterfaceFont;
export type ColorMode = 'system' | 'light' | 'dark';

export interface Appearance {
  style: AppearanceStyle;
  prismLight: 'crystal' | 'alabaster';
  prismDark: 'obsidian' | 'charcoal';
  font: InterfaceFont;
  contentFont: ContentFont;
  colorMode: ColorMode;
  interfaceSize: number;
  /** A missing override keeps the reading size of the selected style. */
  contentSize: number | null;
  /** Whole-UI scale factor, one of UI_SCALES. */
  uiScale: number;
  /** Code block font size in px. */
  codeSize: number;
  motion: MotionPreference;
  welcomeLayout: 'docked' | 'centered';
}

export const APPEARANCE_KEY = 'horae.appearance.v1';
export const UI_SCALES = [0.9, 1, 1.1, 1.25] as const;
export const MOTION_OPTIONS: MotionPreference[] = ['system', 'reduced', 'full'];
export const DEFAULT_APPEARANCE: Appearance = {
  style: 'daylight',
  prismLight: 'crystal',
  prismDark: 'obsidian',
  font: 'theme',
  contentFont: 'interface',
  colorMode: 'light',
  interfaceSize: 14,
  contentSize: null,
  uiScale: 1,
  codeSize: 15,
  motion: 'system',
  welcomeLayout: 'docked',
};

export function clampCodeSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APPEARANCE.codeSize;
  return Math.min(20, Math.max(11, Math.round(value)));
}

function normalizeSize(value: unknown, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : null;
}

export function clampUiScale(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APPEARANCE.uiScale;
  return UI_SCALES.reduce(
    (best, scale) => (Math.abs(scale - value) < Math.abs(best - value) ? scale : best),
    DEFAULT_APPEARANCE.uiScale,
  );
}

function knownFont(value: unknown): InterfaceFont | undefined {
  if (value === 'theme' || value === 'source-han' || value === 'claude') return value;
}

export function normalizeAppearance(raw: unknown): Appearance {
  if (!raw || typeof raw !== 'object') return DEFAULT_APPEARANCE;
  const record = raw as Record<string, unknown>;
  const motion = MOTION_OPTIONS.includes(record.motion as MotionPreference)
    ? (record.motion as MotionPreference)
    : DEFAULT_APPEARANCE.motion;
  return {
    style: record.style === 'paper' || record.style === 'prism' ? record.style : 'daylight',
    prismLight: record.prismLight === 'alabaster' ? 'alabaster' : 'crystal',
    prismDark: record.prismDark === 'charcoal' ? 'charcoal' : 'obsidian',
    font: knownFont(record.font) ?? DEFAULT_APPEARANCE.font,
    contentFont: knownFont(record.contentFont) ?? DEFAULT_APPEARANCE.contentFont,
    colorMode:
      record.colorMode === 'system' || record.colorMode === 'dark' ? record.colorMode : 'light',
    interfaceSize: normalizeSize(record.interfaceSize, 12, 18) ?? DEFAULT_APPEARANCE.interfaceSize,
    contentSize: normalizeSize(record.contentSize, 13, 22),
    uiScale: typeof record.uiScale === 'number' ? clampUiScale(record.uiScale) : 1,
    codeSize:
      typeof record.codeSize === 'number'
        ? clampCodeSize(record.codeSize)
        : DEFAULT_APPEARANCE.codeSize,
    motion,
    welcomeLayout: record.welcomeLayout === 'centered' ? 'centered' : 'docked',
  };
}

let current: Appearance | null = null;
let storageUnavailable = false;
const listeners = new Set<() => void>();
let revision = 0;

function publishAppearance(value: Appearance): void {
  current = value;
  revision++;
  applyAppearance(value);
  for (const listener of listeners) listener();
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (
      event.storageArea !== window.localStorage ||
      (event.key !== APPEARANCE_KEY && event.key !== null)
    )
      return;
    publishAppearance(normalizeAppearance(readStored()));
  });
}

function readStored(): unknown {
  if (typeof localStorage === 'undefined') return null;
  try {
    return JSON.parse(localStorage.getItem(APPEARANCE_KEY) ?? 'null') as unknown;
  } catch {
    return null;
  }
}

export function getAppearance(): Appearance {
  if (!current) {
    const bootstrap =
      typeof window !== 'undefined' ? window.horae?.bootstrapSettings?.appearance : undefined;
    current = normalizeAppearance(readStored() ?? bootstrap);
  }
  return current;
}

export function applyAppearance(appearance: Appearance = getAppearance()): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.appearance = appearance.style;
  root.dataset.prismLight = appearance.prismLight;
  root.dataset.prismDark = appearance.prismDark;
  root.dataset.interfaceFont = appearance.font;
  root.dataset.contentFont = appearance.contentFont;
  applyColorMode(appearance.colorMode);
  root.style.setProperty('--app-interface-size', `${appearance.interfaceSize}px`);
  root.toggleAttribute(
    'data-custom-interface-size',
    appearance.interfaceSize !== DEFAULT_APPEARANCE.interfaceSize,
  );
  root.toggleAttribute('data-custom-content-size', appearance.contentSize !== null);
  if (appearance.contentSize === null) root.style.removeProperty('--app-content-size');
  else root.style.setProperty('--app-content-size', `${appearance.contentSize}px`);
  root.style.setProperty('--app-ui-scale', String(appearance.uiScale));
  root.style.setProperty('--app-code-size', `${appearance.codeSize}px`);
  root.dataset.motion = appearance.motion;
  root.dataset.welcomeLayout = appearance.welcomeLayout;
}

/** Mirror to the main-process settings file so the value survives profile resets. */
async function persistAppearance(value: Appearance): Promise<void> {
  if (typeof window === 'undefined') return;
  const bridge = window.horae;
  if (!bridge || typeof bridge.patchSettings !== 'function') return;
  try {
    await bridge.patchSettings({ appearance: value });
  } catch {
    // localStorage remains the fallback; a failed mirror must not break the UI.
  }
}

export function setAppearance(patch: Partial<Appearance>): Appearance {
  const next = normalizeAppearance({ ...getAppearance(), ...patch });
  if (typeof localStorage !== 'undefined' && !storageUnavailable) {
    try {
      localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next));
    } catch {
      // Surface quota/private-mode failures once; the app keeps running with in-memory values.
      storageUnavailable = true;
    }
  }
  publishAppearance(next);
  void persistAppearance(next);
  return next;
}

/** Pull the device settings file after boot; localStorage already applied for a flash-free start. */
export async function hydrateAppearance(): Promise<void> {
  if (typeof window === 'undefined') return;
  const bridge = window.horae;
  if (!bridge || typeof bridge.getSettings !== 'function') return;
  const initialRevision = revision;
  try {
    const snapshot = await bridge.getSettings();
    const stored = snapshot.values?.appearance;
    if (!stored || revision !== initialRevision) return;
    const next = normalizeAppearance(stored);
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next));
      } catch {
        /* keep in-memory */
      }
    }
    publishAppearance(next);
  } catch {
    // Keep the values already applied from localStorage.
  }
}

export function resetAppearance(): Appearance {
  return setAppearance(DEFAULT_APPEARANCE);
}

export function subscribeAppearance(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isAppearanceStorageAvailable(): boolean {
  return !storageUnavailable;
}
