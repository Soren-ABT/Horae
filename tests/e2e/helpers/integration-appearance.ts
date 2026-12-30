import { expect, type Page } from '@playwright/test';

export async function integrationLanguage(page: Page, lang: 'zh-CN' | 'en-US') {
  await page.evaluate((newValue) => {
    const key = 'horae.interface-language.v1';
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));
  }, lang);
  await expect(page.locator('html')).toHaveAttribute('lang', lang);
}

/** Isolated test profile. Exercise live language and scale changes in an open settings page. */
export async function largeEnglishIntegration(page: Page) {
  await page.evaluate(() => {
    const appearance = JSON.stringify({
      style: 'daylight',
      colorMode: 'dark',
      motion: 'reduced',
      uiScale: 1.25,
      interfaceSize: 18,
    });
    for (const [key, newValue] of [
      ['horae.appearance.v1', appearance],
      ['horae.interface-language.v1', 'en-US'],
    ] as const) {
      localStorage.setItem(key, newValue);
      window.dispatchEvent(
        new StorageEvent('storage', { key, newValue, storageArea: localStorage }),
      );
    }
  });
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
}
