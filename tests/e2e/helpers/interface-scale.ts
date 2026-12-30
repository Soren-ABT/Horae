import { expect, type Page } from '@playwright/test';

/** Exercise the desktop appearance listener in an isolated test profile. */
export async function setInterfaceScale(page: Page, uiScale: 0.9 | 1 | 1.1 | 1.25) {
  await page.evaluate((scale) => {
    const key = 'horae.appearance.v1';
    const oldValue = localStorage.getItem(key);
    const newValue = JSON.stringify({ ...JSON.parse(oldValue ?? '{}'), uiScale: scale });
    localStorage.setItem(key, newValue);
    window.dispatchEvent(
      new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage }),
    );
  }, uiScale);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.currentCSSZoom))
    .toBeCloseTo(uiScale, 3);
}
