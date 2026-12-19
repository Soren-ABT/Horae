import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { launchProjectDesktop } from './helpers/local-model-project.js';
import { captureDesktopPage } from './helpers/capture-desktop-page.js';
import { electronProcessExit } from './helpers/electron-process.js';

async function seedSettings(page: Page) {
  // Only local configuration mutations. Do not discover, probe or invoke provider models.
  await page.evaluate(async () => {
    await window.horae.saveApiConnection({
      id: 'test-api',
      label: 'DeepSeek',
      provider: 'anthropic',
      endpoint: 'https://api.deepseek.com/anthropic',
      apiKey: 'local-test-only',
    });
    await window.horae.saveModelEntry({
      id: 'test-flash',
      apiConnectionId: 'test-api',
      label: 'DeepSeek Flash',
      model: 'deepseek-flash',
      maxOutputTokens: 8192,
      capabilities: { contextTokens: 262144, nativeTools: false },
      parameters: { temperature: 0.25, topP: 0.93, topK: 18 },
    });
  });
  await page.reload();
  await page.locator('#root-goal').waitFor();
}

function modelControls(page: Page) {
  const form = page.getByRole('form', { name: '模型配置' });
  const preset = form.getByRole('combobox', { name: '上下文窗口', exact: true });
  const input = form.getByRole('textbox', { name: '上下文 token 上限', exact: true });
  const output = form.getByRole('spinbutton', { name: '输出 token 上限', exact: true });
  const tools = form.getByLabel('此模型支持原生工具调用与会话续接', { exact: true });
  const recommended = form.getByRole('button', { name: '采用推荐设置', exact: true });
  const checkValues = async (
    contextTokens: number,
    maxOutputTokens: number,
    nativeTools: boolean,
  ) => {
    await expect(input).toHaveValue(String(contextTokens));
    await expect(output).toHaveValue(String(maxOutputTokens));
    await expect(tools).toBeChecked({ checked: nativeTools });
  };
  return { form, preset, input, output, tools, recommended, checkValues };
}

test('DeepSeek settings preserve existing models and explain local history without a context model', async () => {
  test.setTimeout(90000);
  const directory = test.info().outputPath('data');
  await mkdir(directory, { recursive: true });
  const app = await launchProjectDesktop(join(directory, 'runtime'), join(directory, 'profile'));
  const exited = electronProcessExit(app);
  const page = await app.firstWindow();
  const unexpectedRequests: string[] = [];
  await page.context().route(/^https?:\/\/api\.deepseek\.com\//, async (route) => {
    unexpectedRequests.push(route.request().url());
    await route.abort();
  });
  const capture = async (name: string) => {
    await page.mouse.move(0, 0);
    await captureDesktopPage(app, page, 'deepseek-settings', name);
  };
  try {
    await page.locator('#root-goal').waitFor();
    await seedSettings(page);
    await page.keyboard.press('Control+,');
    const navigation = page.getByRole('navigation', { name: '设置分类' });
    await navigation.getByRole('button', { name: 'API 与模型', exact: true }).click();
    const edit = page.getByRole('button', { name: '编辑模型 DeepSeek Flash', exact: true });
    const { form, preset, input, output, tools, recommended, checkValues } = modelControls(page);
    const readModel = () =>
      page.evaluate(async () =>
        (await window.horae.listModelResources()).models.find((m) => m.id === 'test-flash'),
      );
    const saveAndReopen = async (
      contextTokens: number,
      maxOutputTokens: number,
      nativeTools: boolean,
    ) => {
      await form.getByRole('button', { name: '保存模型', exact: true }).click();
      await expect(form).toBeHidden();
      expect(await readModel()).toMatchObject({
        capabilities: { contextTokens, nativeTools },
        maxOutputTokens,
        verification: 'UNTESTED',
        parameters: { temperature: 0.25, topP: 0.93, topK: 18 },
      });
      await edit.click();
      await checkValues(contextTokens, maxOutputTokens, nativeTools);
    };

    await edit.click();
    await checkValues(262144, 8192, false);
    await expect(form).toContainText('当前连接的实际能力尚未验证');
    await expect(form).toContainText('已有会话保留原配置');
    await expect(recommended).toBeVisible();
    await capture('existing-model');
    await recommended.click();
    await checkValues(1048576, 32768, true);
    await expect(preset).toHaveValue('1048576');
    await expect(recommended).toBeHidden();
    expect(await readModel()).toMatchObject({
      revision: 1,
      maxOutputTokens: 8192,
      capabilities: { contextTokens: 262144, nativeTools: false },
    });
    await saveAndReopen(1048576, 32768, true);
    await expect(form).toContainText('已选推荐设置');
    await form.locator('summary').click();
    await expect(form.getByLabel('Temperature', { exact: true })).toHaveValue('0.25');
    await expect(form.getByLabel('Top-P', { exact: true })).toHaveValue('0.93');
    await capture('recommended');
    await preset.selectOption('custom');
    await input.fill('1,000,000');
    await output.fill('16384');
    await tools.uncheck();
    await expect(recommended).toBeVisible();
    await saveAndReopen(1000000, 16384, false);
    await expect(preset).toHaveValue('custom');
    await capture('manual');
    await form.getByRole('button', { name: '取消', exact: true }).click();

    await navigation.getByRole('button', { name: '模型角色池', exact: true }).click();
    await page.locator('.resource-run-settings > summary').click();
    const enabled = page.getByRole('checkbox', {
      name: '按需调用上下文管理模型，计入任务调用次数',
      exact: true,
    });
    await expect(enabled).not.toBeChecked();
    await enabled.click();
    await expect(enabled).toBeChecked();
    const note = page.getByText('本地历史摘要仍会按需生成', { exact: false });
    await expect(note).toBeVisible();
    await note.scrollIntoViewIfNeeded();
    await capture('local-history');
    await page.locator('[data-resource-role="CONTEXT"]').click();
    await page
      .getByRole('combobox', { name: '选择已有模型', exact: true })
      .selectOption('test-flash');
    await page.getByRole('button', { name: '加入', exact: true }).click();
    await expect(note).toBeHidden();
    await expect(enabled).toBeChecked();

    // The role editor starts in manual mode without auto-discovery.
    await page
      .getByRole('combobox', { name: '新模型使用的 API', exact: true })
      .selectOption('test-api');
    await page.getByRole('button', { name: '新建模型', exact: true }).click();
    const id = form.getByLabel('模型 ID', { exact: true });
    await id.fill('deepseek-v4-pro');
    await checkValues(1048576, 32768, true);
    await output.fill('19000');
    await id.fill('deepseek-v4-pro-other');
    await checkValues(262144, 19000, false);
    await expect(recommended).toBeHidden();
    await id.fill('deepseek-v4-pro');
    await checkValues(1048576, 19000, true);
    await expect(recommended).toBeVisible();
    expect(unexpectedRequests).toEqual([]);
  } finally {
    const closed = app.waitForEvent('close');
    await page.evaluate(() => window.horae.shutdownAndExit());
    await closed;
    await exited;
  }
});
