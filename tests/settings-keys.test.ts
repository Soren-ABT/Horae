import { describe, expect, it } from 'vitest';
import {
  DEFAULT_APPEARANCE,
  normalizeAppearance,
} from '../apps/desktop/src/renderer/features/settings/appearance-store.js';
import {
  DEFAULT_PREFERENCES,
  normalizePreferences,
} from '../apps/desktop/src/renderer/features/settings/preferences.js';
import {
  AppearanceSettingsSchema,
  SETTINGS_KEY_PATTERN,
  SETTINGS_KEYS,
  SETTINGS_LIMITS,
  SETTINGS_LOCAL_KEYS,
  SENSITIVE_SETTINGS_KEYS,
  UiPreferencesSettingsSchema,
  findSettingsKey,
  resolveSettingsValues,
  validateSettingsPatch,
} from '../packages/contracts/src/settings-keys.js';

describe('settings key registry', () => {
  it('keeps keys unique, well-formed and described', () => {
    const keys = SETTINGS_KEYS.map((descriptor) => descriptor.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const descriptor of SETTINGS_KEYS) {
      expect(descriptor.key).toMatch(SETTINGS_KEY_PATTERN);
      expect(descriptor.summary.length).toBeGreaterThan(0);
      expect(descriptor.fallback).toBeDefined();
      expect(findSettingsKey(descriptor.key)).toBe(descriptor);
    }
    expect(findSettingsKey('no.such.key')).toBeUndefined();
  });

  it('accepts the values the renderer actually ships', () => {
    // The registry duplicates these shapes; if a page changes its default and
    // this fails, the two definitions have drifted.
    expect(AppearanceSettingsSchema.parse(DEFAULT_APPEARANCE)).toEqual(DEFAULT_APPEARANCE);
    expect(UiPreferencesSettingsSchema.parse(DEFAULT_PREFERENCES)).toEqual(DEFAULT_PREFERENCES);
  });

  it.each([
    { font: 'claude', contentFont: 'interface' },
    { font: 'source-han', contentFont: 'claude' },
    { font: 'claude', contentFont: 'theme' },
  ])('restores the chosen interface and content fonts ($font / $contentFont)', (choice) => {
    const stored = AppearanceSettingsSchema.parse(choice);
    expect(normalizeAppearance(stored)).toMatchObject(choice);
  });

  it('normalizes a partial patch into the canonical shape', () => {
    const centered = AppearanceSettingsSchema.parse({ welcomeLayout: 'centered' });
    expect(normalizeAppearance(centered).welcomeLayout).toBe('centered');
    expect(AppearanceSettingsSchema.safeParse({ welcomeLayout: 'bad' }).success).toBe(false);
    const parsed = AppearanceSettingsSchema.parse({ codeSize: 15 });
    expect(parsed).toEqual({ ...DEFAULT_APPEARANCE, codeSize: 15 });
    // Whatever the registry stores must still be a value the renderer can read.
    expect(normalizeAppearance(parsed)).toEqual(parsed);
    expect(normalizePreferences(UiPreferencesSettingsSchema.parse({}))).toEqual(
      DEFAULT_PREFERENCES,
    );
  });

  it('fills defaults for absent known keys without touching unknown ones', () => {
    const resolved = resolveSettingsValues({ appearance: { uiScale: 1.25 }, future: 'x' });
    expect(resolved.appearance).toEqual({ uiScale: 1.25 });
    expect(resolved.future).toBe('x');
    expect(resolved.uiPreferences).toEqual(
      SETTINGS_KEYS.find((descriptor) => descriptor.key === 'uiPreferences')?.fallback,
    );
  });
});

describe('settings patch validation', () => {
  it('accepts an unknown key while it is still inside the generic bounds', () => {
    expect(validateSettingsPatch({ futurePage: { a: 1 } })).toEqual({ futurePage: { a: 1 } });
  });

  it('rejects a malformed known key instead of storing it', () => {
    expect(() => validateSettingsPatch({ appearance: { uiScale: 'big' } })).toThrow(
      'SETTINGS_VALUE_INVALID: appearance',
    );
    expect(() => validateSettingsPatch({ uiPreferences: { sendKey: 'space' } })).toThrow(
      'SETTINGS_VALUE_INVALID: uiPreferences',
    );
  });

  it('refuses an identifier that is not a settings key shape', () => {
    expect(() => validateSettingsPatch({ 'Bad Key': 1 })).toThrow('SETTINGS_KEY_INVALID');
    expect(() => validateSettingsPatch({ 'a/b': 1 })).toThrow('SETTINGS_KEY_INVALID');
    expect(() => validateSettingsPatch({ '0leading': 1 })).toThrow('SETTINGS_KEY_INVALID');
  });

  it('refuses to persist a secret, because settings.json reaches the command line', () => {
    for (const key of SENSITIVE_SETTINGS_KEYS)
      expect(() => validateSettingsPatch({ [key]: 'sk-live' })).toThrow(
        `SETTINGS_KEY_SENSITIVE: ${key}`,
      );
    expect(() => validateSettingsPatch({ accessToken: 'x' })).toThrow('SETTINGS_KEY_SENSITIVE');
  });

  it('bounds an unknown value by encoded size', () => {
    const oversized = 'x'.repeat(SETTINGS_LIMITS.valueBytes);
    expect(() => validateSettingsPatch({ note: oversized })).toThrow(
      'SETTINGS_VALUE_INVALID: note',
    );
    expect(validateSettingsPatch({ note: 'short' })).toEqual({ note: 'short' });
  });

  it('names every preference mirror the renderer must clear on reset', () => {
    // The reset is only complete when the renderer clears these; a key added to
    // a page without being listed here survives "恢复默认" invisibly.
    expect(SETTINGS_LOCAL_KEYS).toContain('horae.appearance.v1');
    expect(SETTINGS_LOCAL_KEYS).toContain('horae.preferences.v1');
    expect(SETTINGS_LOCAL_KEYS).toContain('horae.display-profile.v1');
    expect(new Set(SETTINGS_LOCAL_KEYS).size).toBe(SETTINGS_LOCAL_KEYS.length);
    for (const key of SETTINGS_LOCAL_KEYS) expect(key.startsWith('horae.')).toBe(true);
  });
});
