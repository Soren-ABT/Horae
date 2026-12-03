import { chromium } from '@playwright/test';
import { expect } from 'vitest';

export async function verifyMcpAppBrowser(url: string, channel: string, firstOutput: string) {
  const browser = await chromium.launch({ channel, headless: true });
  try {
    const page = await browser.newPage();
    const main = await page.goto(url);
    expect(main?.ok()).toBe(true);
    const frame = page.frameLocator('iframe[title="MCP App"]');
    const output = frame.locator('#echo');
    const readOutput = () => output.textContent({ timeout: 1_500 });
    await expect.poll(readOutput, { timeout: 5_000 }).toBe(firstOutput);
    // The ungranted request must be rejected regardless of browser pointer activation.
    await frame
      .getByRole('button', { name: 'Call unrelated tool' })
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect.poll(readOutput, { timeout: 5_000 }).toBe('This app has no grant for that tool.');
    const again = frame.getByRole('button', { name: 'Echo again' });
    for (const accept of [false, true]) {
      await Promise.all([
        page.waitForEvent('dialog', { timeout: 8_000 }).then(async (dialog) => {
          expect(dialog.message()).toContain('echo-action');
          if (accept) await dialog.accept();
          else await dialog.dismiss();
        }),
        again.press('Enter', { timeout: 8_000 }),
      ]);
      await expect
        .poll(readOutput, { timeout: 8_000 })
        .toBe(accept ? 'browser echo confirmed' : 'The user declined this app action.');
    }
  } finally {
    await browser.close();
  }
}
