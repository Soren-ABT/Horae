import { describe, expect, it } from 'vitest';
import {
  DEFAULT_APPEARANCE,
  clampCodeSize,
  clampUiScale,
  normalizeAppearance,
} from '../apps/desktop/src/renderer/features/settings/appearance-store.js';
import {
  settingsGroups,
  settingsLabels,
} from '../apps/desktop/src/renderer/features/settings/registry.js';

describe('appearance preferences', () => {
  it('only moves new chat drafts to the center when explicitly enabled', () => {
    expect(normalizeAppearance({}).welcomeLayout).toBe('docked');
    expect(normalizeAppearance({ welcomeLayout: 'center' }).welcomeLayout).toBe('docked');
    expect(normalizeAppearance({ welcomeLayout: 'centered' }).welcomeLayout).toBe('centered');
  });
  it('falls back to defaults for malformed storage payloads', () => {
    expect(normalizeAppearance(null)).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance('nope')).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance({ uiScale: 'big', codeSize: {}, motion: 'hyper' })).toEqual(
      DEFAULT_APPEARANCE,
    );
  });

  it('clamps code size into the supported range and rounds to integers', () => {
    expect(clampCodeSize(5)).toBe(11);
    expect(clampCodeSize(99)).toBe(20);
    expect(clampCodeSize(13.4)).toBe(13);
    expect(clampCodeSize(Number.NaN)).toBe(DEFAULT_APPEARANCE.codeSize);
  });

  it('snaps the UI scale to the nearest supported step', () => {
    expect(clampUiScale(1.13)).toBe(1.1);
    expect(clampUiScale(1.4)).toBe(1.25);
    expect(clampUiScale(0.1)).toBe(0.9);
    expect(clampUiScale(Number.POSITIVE_INFINITY)).toBe(DEFAULT_APPEARANCE.uiScale);
  });

  it('keeps only known motion preferences', () => {
    expect(normalizeAppearance({ motion: 'reduced' }).motion).toBe('reduced');
    expect(normalizeAppearance({ motion: 'fast' }).motion).toBe('system');
  });

  it('opens older preferences in daylight and preserves a stored paper style', () => {
    const legacy = { uiScale: 1.1, codeSize: 15, motion: 'reduced' };
    expect(normalizeAppearance(legacy)).toEqual({ ...DEFAULT_APPEARANCE, ...legacy });
    expect(normalizeAppearance({ ...legacy, style: 'paper' })).toEqual({
      ...DEFAULT_APPEARANCE,
      ...legacy,
      style: 'paper',
      font: 'theme',
    });
    expect(normalizeAppearance({ ...legacy, style: 'unknown' }).style).toBe('daylight');
    expect(normalizeAppearance({ ...legacy, style: 'prism' })).toEqual({
      ...DEFAULT_APPEARANCE,
      ...legacy,
      style: 'prism',
    });
    expect(normalizeAppearance({ ...legacy, style: 'paper', font: 'source-han' }).font).toBe(
      'source-han',
    );
  });

  it('keeps independent type sizes and a device color mode', () => {
    expect(
      normalizeAppearance({
        colorMode: 'system',
        interfaceSize: 17,
        contentSize: 19,
        codeSize: 12,
      }),
    ).toMatchObject({ colorMode: 'system', interfaceSize: 17, contentSize: 19, codeSize: 12 });
    expect(
      normalizeAppearance({ colorMode: 'dark', interfaceSize: 24, contentSize: 4 }),
    ).toMatchObject({ colorMode: 'dark', interfaceSize: 18, contentSize: 13 });
    expect(
      normalizeAppearance({ colorMode: 'unknown', interfaceSize: null, contentSize: NaN }),
    ).toEqual(DEFAULT_APPEARANCE);
  });
  it('remembers independent light and dark Prism palettes and reads legacy Prism settings', () => {
    expect(normalizeAppearance({ style: 'prism' })).toMatchObject({
      prismLight: 'crystal',
      prismDark: 'obsidian',
    });
    expect(
      normalizeAppearance({
        style: 'prism',
        colorMode: 'system',
        prismLight: 'alabaster',
        prismDark: 'charcoal',
      }),
    ).toMatchObject({
      prismLight: 'alabaster',
      prismDark: 'charcoal',
      colorMode: 'system',
    });
    expect(normalizeAppearance({ prismLight: 'charcoal', prismDark: 'alabaster' })).toMatchObject({
      prismLight: 'crystal',
      prismDark: 'obsidian',
    });
  });
  it('resolves the reading font independently from the interface font', () => {
    expect(normalizeAppearance({ font: 'source-han' }).contentFont).toBe('interface');
    expect(normalizeAppearance({ font: 'source-han', contentFont: 'theme' })).toMatchObject({
      font: 'source-han',
      contentFont: 'theme',
    });
    expect(normalizeAppearance({ font: 'theme', contentFont: 'source-han' })).toMatchObject({
      font: 'theme',
      contentFont: 'source-han',
    });
  });
});

describe('settings registry', () => {
  it('keeps section ids unique and labels complete', () => {
    const entries = settingsGroups.flatMap((group) => group.entries);
    const ids = entries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(settingsLabels[id]).toBeTruthy();
  });

  it('never ships an empty navigation group', () => {
    for (const group of settingsGroups) expect(group.entries.length).toBeGreaterThan(0);
  });
});
