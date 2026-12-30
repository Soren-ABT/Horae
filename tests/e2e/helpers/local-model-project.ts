import {
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

// The native importer excludes test-results and cache directories from project roots.
export function temporaryProjectSource() {
  const path = mkdtempSync(join(tmpdir(), 'horae-desktop-source-'));
  return {
    path,
    close() {
      if (
        dirname(resolve(path)) !== resolve(tmpdir()) ||
        !basename(path).startsWith('horae-desktop-source-')
      )
        throw new Error('UNSAFE_TEST_CLEANUP');
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

export function launchProjectDesktop(runtime: string, profile: string) {
  const packaged = process.env.HORAE_E2E_WORKBENCH_APP;
  return electron.launch({
    executablePath: packaged ?? createRequire(import.meta.url)('electron'),
    args: packaged ? [] : [resolve('apps/desktop')],
    env: {
      ...process.env,
      HORAE_E2E: '1',
      HORAE_DATA_DIR: runtime,
      HORAE_ELECTRON_USER_DATA: profile,
      ...(!packaged && { HORAE_NODE_PATH: process.execPath }),
    },
  });
}

export async function configureLocalModelProject(
  app: ElectronApplication,
  page: Page,
  url: string,
  model: string,
  project: string,
  projectName: string,
  provider: 'openai' | 'anthropic' = 'openai',
  maxSteps = 5,
  profile?: { nativeTools: boolean; contextTokens: number; maxOutputTokens: number },
) {
  await page.locator('#root-goal').waitFor();
  await page.evaluate(
    async ({ url, model, provider, maxSteps, profile }) => {
      await window.horae.saveApiConnection({
        id: 'fixture',
        label: '离线测试',
        provider,
        ...(provider === 'openai' && { openaiProtocol: 'chat-completions' as const }),
        endpoint: provider === 'openai' ? url + '/v1' : url,
        apiKey: 'local-test-only',
      });
      const catalog = await window.horae.saveModelEntry({
        id: 'fixture-model',
        label: model,
        model,
        apiConnectionId: 'fixture',
        capabilities: profile
          ? { nativeTools: profile.nativeTools, contextTokens: profile.contextTokens }
          : { nativeTools: false },
        ...(profile && { maxOutputTokens: profile.maxOutputTokens }),
      });
      const { revision, ...preferences } = catalog.preferences;
      await window.horae.saveResourcePreferences({
        ...preferences,
        expectedRevision: revision,
        pinnedModelEntryId: 'fixture-model',
        strategy: 'SINGLE',
        autoReasoning: false,
        limits: { ...preferences.limits, maxSteps },
      });
    },
    { url, model, provider, maxSteps, profile },
  );
  await page.reload();
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, project);
  await page.getByRole('menuitem', { name: '应用菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '新建项目…', exact: true }).click();
  const create = page.getByRole('dialog', { name: '创建项目', exact: true });
  await create.getByLabel('名称', { exact: true }).fill(projectName);
  await create.getByRole('button', { name: '添加源文件夹', exact: true }).click();
  await expect(create.locator('.project-root-row')).toHaveCount(1);
  await create.getByRole('button', { name: '保存', exact: true }).click();
  await expect(create).toHaveCount(0);
  await expect(page.getByRole('button', { name: '选择项目', exact: true })).toContainText(
    projectName,
  );
}
