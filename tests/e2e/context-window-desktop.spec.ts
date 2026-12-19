import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { launchProjectDesktop } from './helpers/local-model-project.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { electronProcessExit } from './helpers/electron-process.js';

test('context presets and exact token limits survive saving and reopening without changing the output limit', async () => {
  test.setTimeout(90000);
  const directory = test.info().outputPath('data');
  await mkdir(directory, { recursive: true });
  const app = await launchProjectDesktop(join(directory, 'runtime'), join(directory, 'profile'));
  const exited = electronProcessExit(app);
  const page = await app.firstWindow();
  try {
    await page.locator('#root-goal').waitFor();
    await page.evaluate(async () => {
      await window.horae.saveApiConnection({
        id: 'context-window-api',
        label: '本地模型',
        provider: 'openai',
        openaiProtocol: 'chat-completions',
        endpoint: 'http://127.0.0.1:48315/v1',
        apiKey: 'local-test-only',
      });
      await window.horae.saveModelEntry({
        id: 'context-window-model',
        apiConnectionId: 'context-window-api',
        label: '长文阅读',
        model: 'reading-model',
        maxOutputTokens: 8192,
        capabilities: { contextTokens: 262144, nativeTools: false },
      });
    });
    await page.reload();
    await page.locator('#root-goal').waitFor();
    await page.keyboard.press('Control+,');
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: 'API 与模型', exact: true })
      .click();
    const edit = page.getByRole('button', { name: '编辑模型 长文阅读', exact: true });
    const form = page.getByRole('form', { name: '模型配置' });
    const preset = form.getByRole('combobox', { name: '上下文窗口', exact: true });
    const input = form.getByRole('textbox', { name: '上下文 token 上限', exact: true });
    const output = form.getByRole('spinbutton', { name: '输出 token 上限', exact: true });
    const saveAndReopen = async (value: number, selected: string) => {
      await form.getByRole('button', { name: '保存模型', exact: true }).click();
      await expect(form).toBeHidden();
      const catalog = await page.evaluate(() => window.horae.listModelResources());
      expect(catalog.models[0]).toMatchObject({
        maxOutputTokens: 8192,
        capabilities: { contextTokens: value },
      });
      await edit.click();
      await expect(preset).toHaveValue(selected);
      await expect(input).toHaveValue(String(value));
      await expect(output).toHaveValue('8192');
    };
    await edit.click();
    await expect(preset).toHaveValue('262144');
    await expect(input).toHaveValue('262144');
    await input.fill('8192');
    await form.getByRole('button', { name: '保存模型', exact: true }).click();
    await expect(form).toContainText('至少需要 4,096');
    await preset.selectOption({ label: '1M' });
    await expect(input).toHaveValue('1048576');
    await saveAndReopen(1_048_576, '1048576');
    await page.mouse.move(0, 0);
    await captureDesktopPage(app, page, 'context-window', 'one-million-preset');
    await preset.selectOption('custom');
    await input.fill('1,000,000');
    await saveAndReopen(1_000_000, 'custom');
    await page.mouse.move(0, 0);
    await captureDesktopPage(app, page, 'context-window', 'exact-limit');
    await preset.selectOption({ label: '256K' });
    await saveAndReopen(262_144, '262144');
  } finally {
    const closed = app.waitForEvent('close');
    await page.evaluate(() => window.horae.shutdownAndExit());
    await closed;
    await exited;
  }
});
