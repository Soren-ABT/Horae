import { expect, type Page } from '@playwright/test';

export async function verifyComposerSettings(page: Page) {
  const modelMenu = page.getByRole('button', { name: '模型与协作模式', exact: true });
  for (const title of ['API 与模型', '模型角色池']) {
    await modelMenu.click();
    await page.getByRole('menuitem', { name: title, exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(modelMenu).toBeVisible();
  }
  await page.locator('.composer-option-approval:visible').click();
  await page.getByRole('menuitem', { name: '了解更多', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: '常规', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '执行权限', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modelMenu).toBeVisible();
}
