import { expect, type Locator } from '@playwright/test';

/** Compare the given text with the opaque surface behind it. */
export async function expectReadableLayerText(panel: Locator, selector = '') {
  const contrast = await panel.evaluate((element, textSelector) => {
    const luminance = (color: string) => {
      const channels = color
        .match(/[\d.]+/g)!
        .slice(0, 3)
        .map((part) => {
          const value = Number(part) / 255;
          return value < 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
      return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
    };
    const ink = luminance(
      getComputedStyle(textSelector ? element.querySelector(textSelector)! : element).color,
    );
    let surface: Element | null = element;
    while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') {
      surface = surface.parentElement;
    }
    if (!surface) throw new Error('Missing layer background');
    const paper = luminance(getComputedStyle(surface).backgroundColor);
    return (Math.max(ink, paper) + 0.05) / (Math.min(ink, paper) + 0.05);
  }, selector);
  expect(contrast).toBeGreaterThanOrEqual(4.5);
}

export const expectReadableHeading = (panel: Locator) => expectReadableLayerText(panel, 'h2');
