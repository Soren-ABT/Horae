import { describe, expect, it } from 'vitest';
import {
  draggedPanelWidth,
  parsePreferredPanelWidth,
  resolvePanelLayout,
} from '../apps/desktop/src/renderer/panel-resize.js';

describe('bounded visual panel preferences', () => {
  it.each([0.9, 1, 1.1, 1.25])('tracks both handles at %sx interface zoom', (zoom) => {
    const viewportDelta = 80;
    for (const edge of ['start', 'end'] as const) {
      const origin = 520;
      const width = draggedPanelWidth(origin, viewportDelta, zoom, edge);
      expect((width - origin) * zoom).toBeCloseTo(edge === 'end' ? 80 : -80);
      expect(draggedPanelWidth(width, -viewportDelta, zoom, edge)).toBeCloseTo(origin);
    }
  });
  it('applies collapse thresholds to the unrounded layout width', () => {
    expect(draggedPanelWidth(520, 49, 1.25, 'start')).toBeGreaterThan(480);
    expect(draggedPanelWidth(520, 50, 1.25, 'start')).toBe(480);
  });
  it.each([
    null,
    '',
    '{',
    'null',
    '278',
    '"278"',
    '[]',
    '{"version":2,"width":300}',
    '{"version":1,"width":"300"}',
    '{"version":1,"width":299}',
    '{"version":1,"width":721}',
    '{"version":1,"width":300.5}',
    '{"version":1,"width":1e999}',
  ])('falls back for missing or malformed storage %j', (raw) => {
    expect(parsePreferredPanelWidth(raw, 440, 300, 720)).toBe(440);
  });
  it.each([300, 440, 720])('accepts the inclusive stored bounds %i', (width) => {
    expect(parsePreferredPanelWidth(JSON.stringify({ version: 1, width }), 440, 300, 720)).toBe(
      width,
    );
  });
  it('clamps to the actual parent and restores the unchanged preference when it grows', () => {
    const preference = {
      preferredWidth: 720,
      min: 300,
      max: 720,
      minRemaining: 360,
      overlaySize: 430,
    };
    expect(resolvePanelLayout({ ...preference, parentWidth: 900 })).toEqual({
      maximum: 540,
      width: 540,
      overlay: false,
    });
    expect(resolvePanelLayout({ ...preference, parentWidth: 1200 })).toEqual({
      maximum: 720,
      width: 720,
      overlay: false,
    });
    expect(preference.preferredWidth).toBe(720);
  });
  it('leaves the 360px chat at the exact split boundary and overlays below it', () => {
    const options = {
      preferredWidth: 600,
      min: 300,
      max: 720,
      minRemaining: 360,
      overlaySize: 430,
    };
    expect(resolvePanelLayout({ ...options, parentWidth: 660 })).toEqual({
      maximum: 300,
      width: 300,
      overlay: false,
    });
    expect(resolvePanelLayout({ ...options, parentWidth: 659 })).toEqual({
      maximum: 299,
      width: 430,
      overlay: true,
    });
    expect(resolvePanelLayout({ ...options, parentWidth: 240 })).toEqual({
      maximum: 0,
      width: 240,
      overlay: true,
    });
  });
  it('accounts for a rail in sidebar geometry without using the window width', () => {
    const result = resolvePanelLayout({
      parentWidth: 760,
      preferredWidth: 400,
      min: 200,
      max: 400,
      minRemaining: 360,
      reservedSize: 56,
      overlaySize: 278,
    });
    expect(result).toEqual({ maximum: 344, width: 344, overlay: false });
    expect(760 - 56 - result.width).toBe(360);
  });
  it('sizes a fresh work panel against the available conversation space and honors a saved width', () => {
    const options = {
      min: 520,
      max: 1200,
      minRemaining: 400,
      overlaySize: 520,
      preferredWidth: 720,
    };
    expect(resolvePanelLayout({ ...options, parentWidth: 1080, defaultFraction: 0.45 }).width).toBe(
      520,
    );
    expect(resolvePanelLayout({ ...options, parentWidth: 1400, defaultFraction: 0.45 }).width).toBe(
      630,
    );
    expect(resolvePanelLayout({ ...options, parentWidth: 1800, defaultFraction: 0.45 }).width).toBe(
      720,
    );
    expect(resolvePanelLayout({ ...options, parentWidth: 1080, preferredWidth: 620 }).width).toBe(
      620,
    );
  });
  it('keeps every split in bounds across parent sizes and saved widths', () => {
    for (let parentWidth = 0; parentWidth <= 1600; parentWidth += 13) {
      for (const preferredWidth of [300, 440, 720]) {
        const result = resolvePanelLayout({
          parentWidth,
          preferredWidth,
          min: 300,
          max: 720,
          minRemaining: 360,
          overlaySize: 430,
        });
        expect(result.width).toBeLessThanOrEqual(parentWidth);
        expect(result.width).toBeGreaterThanOrEqual(0);
        if (!result.overlay) {
          expect(result.width).toBeGreaterThanOrEqual(300);
          expect(result.width).toBeLessThanOrEqual(720);
          expect(parentWidth - result.width).toBeGreaterThanOrEqual(360);
        }
      }
    }
  });
});
