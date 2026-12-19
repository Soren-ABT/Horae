import { electronProcessExit } from './helpers/electron-process.js';
import { evidenceDirectory } from './helpers/evidence.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { createDesktopController } from '../../dist/packages/control/src/index.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { UserTaskView, WorkProposal } from '../../packages/contracts/src/user-task.js';
import type { ProjectSnapshotSummary } from '../../packages/contracts/src/project.js';
import type { DesktopApi } from '../../apps/desktop/src/shared/types.js';
const require = createRequire(import.meta.url);
async function openTaskPanel(page: Page, title: string) {
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
  await palette.getByRole('searchbox').fill(title);
  await palette
    .getByRole('group', { name: '搜索分类', exact: true })
    .getByRole('button', { name: '操作', exact: true })
    .click();
  await palette
    .getByRole('region', { name: '快捷操作', exact: true })
    .getByRole('button', { name: new RegExp('^' + title) })
    .click();
}

// This four-file scenario covers project editing and immutable review originals in DocumentReader.
// Its native result must be reported separately; it does not validate other legacy desktop specs.
test('real immutable edits, independent review, and the actual execution environment are presented in Electron', async () => {
  test.setTimeout(420000);
  const root = resolve('.');
  const directory = mkdtempSync(join(tmpdir(), 'horae-workspace-e2e-'));
  const dataDir = join(directory, 'runtime');
  const source = join(directory, 'project');
  const conversationTitle = '更新项目示例';
  mkdirSync(source);
  mkdirSync(join(source, 'src'));
  mkdirSync(join(source, 'docs'));
  writeFileSync(
    join(source, 'docs', '工作说明.md'),
    [
      '# 项目工作说明',
      '',
      '这里记录项目的运行方式，以及如何核对这次修改。',
      '',
      '## 本地运行',
      '',
      '```bash',
      'pnpm install',
      'pnpm test',
      '```',
      '',
      '## 文件说明',
      '',
      '| 路径 | 用途 |',
      '| --- | --- |',
      '| `answer.ts` | 计算并格式化结果 |',
      '| `notes.md` | 本次修改说明 |',
      '',
    ].join('\n'),
  );
  writeFileSync(join(source, 'docs', '约定.md'), '# 编码约定\n\n保持输出格式一致。\n');
  mkdirSync(join(source, 'samples'));
  for (let index = 1; index <= 52; index++) {
    writeFileSync(join(source, 'samples', 'sample-' + index + '.txt'), String(index) + '\n');
  }
  writeFileSync(
    join(source, 'src', 'format.ts'),
    'export function formatValue(value: number): string {\n  return String(value);\n}\n',
  );
  const original = [
    "import { formatValue } from './src/format';",
    '',
    'export const answer = 41;',
    '',
    'export function formatAnswer(): string {',
    '  return formatValue(answer);',
    '}',
    '',
  ].join('\n');
  const editedAnswer = original.replace('answer = 41', 'answer = 42');
  const initialAnswer = original.replace('answer = 41', 'answer = 40');
  const longOriginal =
    '// long file pagination\n' + 'const text = 0;\n'.repeat(1400) + 'export const tail = 1;\n';
  writeFileSync(join(source, 'long.ts'), longOriginal);
  writeFileSync(join(source, 'answer.ts'), initialAnswer);
  writeFileSync(join(source, 'obsolete.txt'), 'remove from working copy only\n');
  let processExited: Promise<void> | undefined;
  let application: ElectronApplication | undefined;
  let kernel: KernelClient | undefined;
  try {
    // Prepare the durable state through the official SDK and real tool runner.
    // Only the SDK HTTP transport is injected; renderer and actor data are real.
    kernel = await KernelClient.open(dataDir);
    let revisionHash = '';
    let calls = 0;
    const service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async () => {
        calls++;
        const proposal: WorkProposal = {
          version: 1,
          kind: 'tool',
          message: calls === 1 ? '先把答案改为 41。' : '把答案改为 42，并更新项目说明。',
          frontier: {
            summary: 'Synthetic transport; real workspace execution.',
            nextSteps: [],
            unresolved: [],
          },
          tool: {
            name: 'workspace.edit',
            arguments: {
              expectedRevisionHash: revisionHash,
              edits:
                calls === 1
                  ? [
                      {
                        op: 'write',
                        path: 'answer.ts',
                        expectedHash: createHash('sha256').update(initialAnswer).digest('hex'),
                        content: original,
                      },
                    ]
                  : [
                      {
                        op: 'replace',
                        path: 'long.ts',
                        expectedHash: createHash('sha256').update(longOriginal).digest('hex'),
                        oldText: 'export const tail = 1;',
                        newText: 'export const tail = 2;',
                      },
                      {
                        op: 'write',
                        path: 'answer.ts',
                        expectedHash: createHash('sha256').update(original).digest('hex'),
                        content: editedAnswer,
                      },
                      {
                        op: 'create',
                        path: 'notes.md',
                        expectedHash: null,
                        content:
                          '# Local fixture\n<iframe src="app://local/index.html"></iframe>\n',
                      },
                      {
                        op: 'delete',
                        path: 'obsolete.txt',
                        expectedHash: createHash('sha256')
                          .update('remove from working copy only\n')
                          .digest('hex'),
                      },
                    ],
            },
          },
        };
        return new Response(
          [
            { type: 'response.output_text.delta', delta: JSON.stringify(proposal) },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'offline-e2e',
                service_tier: 'default',
                output: [],
                usage: {
                  input_tokens: 4,
                  output_tokens: 2,
                  total_tokens: 6,
                  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                },
              },
            },
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const connection = (await service.handle('desktop.saveConnection', {
      id: 'offline-workspace',
      provider: 'openai',
      model: 'offline-e2e',
      label: 'Offline SDK fixture',
      apiKey: 'FAKE-OFFLINE-KEY',
    })) as { id: string; revision: number };
    const snapshot = (await service.handle('desktop.importProjectSnapshot', {
      rootPath: source,
    })) as ProjectSnapshotSummary;
    const rate = (numerator: number) => ({ numerator, denominator: 1 });
    const created = (await seedHistoricalTask(kernel!, {
      mode: 'coding',
      title: conversationTitle,
      goal: '把 answer.ts 中的答案更新为 42，补齐项目说明，清理 obsolete.txt，并保留本次修改记录。',
      hardConstraints: [
        { id: 'source', text: 'Keep immutable before/after versions; do not claim execution.' },
      ],
      connectionId: connection.id,
      connectionRevision: connection.revision,
      projectSnapshotId: snapshot.id,
      budgetMicroUsd: 1000000,
      maxOutputTokens: 1024,
      priceProfile: {
        id: 'offline-price',
        revision: 1,
        provider: 'openai',
        model: 'offline-e2e',
        usageProfile: 'openai-responses-text-v1',
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: {
          input: rate(1000000),
          cachedInput: rate(0),
          output: rate(1000000),
          cacheWriteShort: rate(0),
          cacheWriteLong: rate(0),
        },
        fixedRequestMicroUsd: 0,
        inputTokenCeiling: 10000,
        outputTokenCeiling: 1024,
        provenance: { kind: 'user-configured', reference: 'Offline test prices, not actual rates' },
      },
    })) as TaskView;
    const enabled = (await service.handle('desktop.enableUserWorkspace', {
      taskId: created.task.id,
      expectedRevision: created.task.revision,
    })) as TaskView;
    const initial = (await service.handle('desktop.userTask', {
      taskId: created.task.id,
    })) as UserTaskView;
    revisionHash = initial.workspace!.revisionHash;
    await service.handle('desktop.startUserTask', {
      taskId: created.task.id,
      expectedRevision: enabled.task.revision,
      maxSteps: 1,
    });
    await service.drain();
    const first = (await service.handle('desktop.userTask', {
      taskId: created.task.id,
    })) as UserTaskView;
    expect(first.workspace?.sequence).toBe(1);
    expect(readFileSync(join(source, 'answer.ts'), 'utf8')).toBe(original);
    const continued = (await service.handle('desktop.appendUserMessage', {
      taskId: created.task.id,
      expectedRevision: first.view.task.revision,
      message: '把 41 改成 42，再补齐说明并清理旧文件。',
    })) as TaskView;
    revisionHash = first.workspace!.revisionHash;
    await service.handle('desktop.startUserTask', {
      taskId: created.task.id,
      expectedRevision: continued.task.revision,
      maxSteps: 1,
    });
    await service.drain();
    const edited = (await service.handle('desktop.userTask', {
      taskId: created.task.id,
    })) as UserTaskView;
    expect(calls).toBe(2);
    expect(edited.workspace?.sequence).toBe(2);
    expect(edited.toolRequests[0]?.state).toBe('SUCCEEDED');
    expect(edited.workspace?.rootPath).toBe(source);
    // Project edits publish before review; review records an independent human decision.
    const editedLong = longOriginal.replace('export const tail = 1;', 'export const tail = 2;');
    const editedNotes = '# Local fixture\n<iframe src="app://local/index.html"></iframe>\n';
    expect(readFileSync(join(source, 'answer.ts'), 'utf8')).toBe(editedAnswer);
    expect(readFileSync(join(source, 'long.ts'), 'utf8')).toBe(editedLong);
    expect(existsSync(join(source, 'obsolete.txt'))).toBe(false);
    expect(readFileSync(join(source, 'notes.md'), 'utf8')).toBe(editedNotes);
    await service.handle('desktop.deleteConnection', connection.id);
    await kernel.close();
    kernel = undefined;
    application = await electron.launch({
      executablePath: require('electron') as string,
      args: [resolve('apps/desktop')],
      cwd: root,
      env: {
        ...process.env,
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    processExited = electronProcessExit(application);
    const page = await application.firstWindow();
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await page.locator('.conversation-name').filter({ hasText: conversationTitle }).click();
    await expect(page.locator('.breadcrumb')).toContainText(conversationTitle);
    const mode = page.locator('.sidebar').getByRole('button', { name: '工作模式', exact: true });
    await expect(mode).toContainText('Hephaestus');
    await mode.click();
    await page.getByRole('menuitemradio', { name: /Hephaestus/ }).click();
    await expect(page.locator('.breadcrumb')).toContainText(conversationTitle);
    await mode.click();
    await page.getByRole('menuitemradio', { name: /Metis/ }).click();
    await expect(mode).toContainText('Metis');
    await page.locator('.conversation-name').filter({ hasText: conversationTitle }).click();
    await expect(mode).toContainText('Hephaestus');
    const capture = async (name: string) => {
      await page.evaluate(async () => {
        for (const animation of document.getAnimations()) {
          if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
          else animation.pause();
        }
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      });
      await application!.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        window.webContents.invalidate();
        await window.capturePage(undefined, { stayHidden: true });
      });
      const image = await application!.evaluate(async ({ BrowserWindow }) => ({
        png: (await BrowserWindow.getAllWindows()[0]!.capturePage(undefined, { stayHidden: true }))
          .toPNG()
          .toString('base64'),
        visible: BrowserWindow.getAllWindows()[0]!.isVisible(),
      }));
      expect(image.visible).toBe(false);
      const evidence = evidenceDirectory('workspace');
      writeFileSync(join(evidence, name + '.png'), Buffer.from(image.png, 'base64'));
    };
    await test.step('open two files beside the conversation and return through Changes', async () => {
      const previousSize = await application!.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        const size = window.getContentSize();
        window.setContentSize(1707, 1020);
        return size;
      });
      const cards = page.getByRole('region', { name: '本次修改', exact: true });
      await expect(cards).toHaveCount(2);
      const card = cards.last();
      const composer = page.locator('.chat-main textarea').first();
      const draft = '这两个文件分别改了什么？';
      await composer.fill(draft);
      const dock = page.locator('.dock-panel');
      const tabs = dock.getByRole('tablist', { name: '工作区标签' });
      const tab = (name: string) => tabs.getByRole('tab', { name, exact: true });
      const open = (path: string) =>
        card.getByRole('button', { name: '在右侧打开文件 ' + path, exact: true });
      const longEditor = dock.getByRole('textbox', { name: 'long.ts', exact: true });
      await test.step('read the first reply after a second reply changed the same file', async () => {
        const firstCard = cards.first();
        await expect(firstCard).toContainText('已编辑 answer.ts');
        await expect(firstCard.getByTitle('撤销这次修改')).toHaveCount(0);
        await firstCard.getByRole('button', { name: '查看变更' }).click();
        const firstDiff = dock.getByRole('article', { name: 'answer.ts', exact: true });
        await expect(firstDiff.locator('.is-remove code')).toHaveText('export const answer = 40;');
        await expect(firstDiff.locator('.is-add code')).toHaveText('export const answer = 41;');
        await expect(dock.getByRole('article')).toHaveCount(1);
        await capture('first-reply-after-second-edit');
        await tabs.getByRole('button', { name: '关闭标签 本轮修改', exact: true }).click();
      });
      await open('long.ts').click();
      await expect(longEditor).toBeVisible();
      await dock.getByRole('separator', { name: '调整工作面板宽度' }).press('End');
      await dock.getByRole('button', { name: '显示文件', exact: true }).click();
      const scroll = await longEditor.evaluate((element) => {
        element.scrollTop = 800;
        return element.scrollTop;
      });
      expect(scroll).toBeGreaterThan(0);
      await expect(
        dock.getByRole('button', { name: '新建工作区标签', exact: true }).locator('svg'),
      ).toBeVisible();
      await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
      await expect(page.getByRole('region', { name: '知识库资料空间' })).toBeVisible();
      await page.keyboard.press('Alt+ArrowLeft');
      await expect(tab('long.ts')).toHaveAttribute('aria-selected', 'true');
      await expect(dock.getByRole('button', { name: '显示更改', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await expect(composer).toHaveValue(draft);
      await expect.poll(() => longEditor.evaluate((element) => element.scrollTop)).toBe(scroll);

      await open('answer.ts').click();
      await expect(dock.getByRole('textbox', { name: 'answer.ts' })).toContainText('answer = 42');
      const project = dock.getByRole('region', { name: '项目文件', exact: true });
      const projectFilter = project.getByRole('textbox', { name: '筛选文件' });
      await expect(project.getByRole('button', { name: /obsolete\.txt/ })).toHaveCount(0);
      await expect(project.getByRole('button', { name: /notes\.md/ })).toBeVisible();
      await expect(project.getByRole('button', { name: '加载更多文件' })).toBeVisible();
      await project.getByRole('button', { name: 'samples', exact: true }).click();
      await projectFilter.fill('src/format');
      await project.getByRole('button', { name: /format\.ts/ }).click();
      await expect(dock.getByRole('textbox', { name: 'format.ts' })).toContainText(
        'return String(value)',
      );
      await expect(dock.getByRole('button', { name: '显示更改', exact: true })).toBeDisabled();
      await page.keyboard.press('Control+w');
      await expect(tab('answer.ts')).toBeFocused();
      await project.getByRole('button', { name: '清除筛选' }).click();
      await expect(project.getByRole('button', { name: 'samples', exact: true })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await expect(project.getByRole('button', { name: /format\.ts/ })).toBeVisible();
      await test.step('browse sibling documents, compare the source, and reopen a closed file', async () => {
        const path = dock.getByRole('navigation', { name: '文件路径' });
        const menu = dock.getByRole('menu', { name: '浏览目录' });
        const root = path.getByRole('button').first();
        await root.click();
        await expect(menu.getByRole('menuitem', { name: 'docs', exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(root).toBeFocused();
        await root.click();
        await menu.getByRole('menuitem', { name: 'docs', exact: true }).click();
        await menu.getByRole('menuitem', { name: '工作说明.md', exact: true }).click();
        const preview = dock.getByRole('region', { name: '文档预览' });
        await expect(preview.getByRole('heading', { name: '项目工作说明' })).toBeVisible();
        await expect(preview.getByRole('figure', { name: 'bash 代码块' })).toBeVisible();
        await expect(preview.getByRole('table')).toBeVisible();
        await capture('document-workbench');
        await path.getByRole('button', { name: 'docs' }).click();
        await expect(menu.getByRole('menuitem', { name: /工作说明/ })).toBeFocused();
        await capture('document-path-menu');
        await menu.getByRole('menuitem', { name: '约定.md', exact: true }).click();
        await expect(preview.getByRole('heading', { name: '编码约定' })).toBeVisible();
        await page.keyboard.press('Control+w');
        await expect(tab('工作说明.md')).toBeFocused();
        await dock.getByRole('button', { name: '查看源代码' }).click();
        await expect(dock.getByRole('textbox', { name: '工作说明.md' })).toContainText(
          '# 项目工作说明',
        );
        await page.keyboard.press('Control+w');
        await expect(tab('answer.ts')).toBeFocused();
        await open('notes.md').click();
        await expect(preview.getByRole('heading', { name: 'Local fixture' })).toBeVisible();
        await expect(preview.locator('iframe')).toHaveCount(0);
        await dock.getByRole('button', { name: '查看源代码' }).click();
        await dock.getByRole('button', { name: '显示更改' }).click();
        await expect(dock.getByRole('textbox', { name: 'notes.md' })).toContainText(
          'Local fixture',
        );
        await dock.getByRole('button', { name: '显示文件' }).click();
        await expect(dock.getByRole('button', { name: '查看文档预览' })).toBeVisible();
        await page.keyboard.press('Control+w');
        await dock.getByRole('button', { name: '新建工作区标签' }).click();
        const recent = dock.getByRole('region', { name: '最近文件' });
        await expect(recent.getByRole('button').first()).toContainText('notes.md');
        await capture('recent-workspace-files');
        await recent.getByRole('button', { name: /工作说明/ }).click();
        await expect(preview.getByRole('heading', { name: '项目工作说明' })).toBeVisible();
        await page.keyboard.press('Control+w');
        await page.keyboard.press('Control+w');
        await expect(tab('answer.ts')).toBeFocused();
        await expect(composer).toHaveValue(draft);
      });
      await dock.getByRole('button', { name: '检查当前文件', exact: true }).click();
      await expect(
        dock.getByRole('region', { name: '文件诊断' }).getByRole('status'),
      ).toBeVisible();
      await dock.getByRole('button', { name: '收起文件诊断' }).click();
      await card.getByRole('button', { name: '查看变更', exact: true }).click();
      const diff = dock.getByRole('region', { name: '文件差异', exact: true });
      await expect(diff.getByRole('article')).toHaveCount(4);
      const currentAnswer = diff.getByRole('article', { name: 'answer.ts', exact: true });
      await expect(currentAnswer.locator('.is-remove code')).toHaveText(
        'export const answer = 41;',
      );
      await expect(currentAnswer.locator('.is-add code')).toHaveText('export const answer = 42;');
      await dock.getByTitle('打开工作区版本历史').click();
      await tabs.getByRole('button', { name: '关闭标签 本轮修改', exact: true }).press('Enter');
      await expect(diff.getByRole('article', { name: 'long.ts', exact: true })).toContainText(
        'export const tail = 2;',
      );
      await expect(diff.getByRole('article', { name: 'obsolete.txt', exact: true })).toContainText(
        'remove from working copy only',
      );
      await dock
        .getByRole('region', { name: '更改的文件' })
        .getByRole('button', { name: /answer\.ts/ })
        .click();
      const openPreview = dock.getByRole('button', { name: '在标签页打开 answer.ts', exact: true });
      await openPreview.click();
      await expect(tab('answer.ts')).toHaveAttribute('aria-selected', 'true');
      await expect(tab('answer.ts')).toBeFocused();
      await expect(tabs.getByRole('tab')).toHaveText(['long.ts', 'answer.ts', '变更']);
      await expect(card).toBeVisible();
      await expect(composer).toBeVisible();
      await expect(composer).toHaveValue(draft);
      const summaryFits = await card.evaluate((element) => {
        const title = element.querySelector<HTMLElement>('.change-inline-title')!;
        const text = title.getBoundingClientRect();
        const controls = element.querySelector('.change-inline-actions')!.getBoundingClientRect();
        return (
          title.scrollWidth === title.clientWidth &&
          (text.right <= controls.left || text.bottom <= controls.top)
        );
      });
      expect(summaryFits).toBe(true);
      await dock.getByRole('button', { name: '显示文件', exact: true }).click();
      await capture('multi-file-tabs');
      await tab('变更').click();
      await expect(openPreview).toBeVisible();
      const tree = dock.getByRole('region', { name: '更改的文件', exact: true });
      const answer = diff.getByRole('article', { name: 'answer.ts', exact: true });
      await expect(answer.locator('.is-add code')).toHaveText('export const answer = 42;');
      await expect(answer.locator('.is-remove code')).toHaveText('export const answer = 41;');
      const treeBounds = await tree.boundingBox();
      const diffBounds = await diff.boundingBox();
      expect(treeBounds!.x).toBeGreaterThanOrEqual(diffBounds!.x + diffBounds!.width - 1);
      expect(treeBounds!.width).toBeGreaterThan(217);
      expect(treeBounds!.width).toBeLessThanOrEqual(274);
      await expect(dock.getByRole('combobox', { name: '选择修改版本' })).toHaveValue('');
      const fits = await dock.locator('.bench-scope').evaluate((scope) => {
        const pill = scope.getBoundingClientRect();
        const counts = scope.querySelector('.bench-counts')!.getBoundingClientRect();
        return counts.top >= pill.top && counts.bottom <= pill.bottom && counts.right <= pill.right;
      });
      expect(fits).toBe(true);
      await capture('multi-file-changes');
      const group = tree.getByRole('button', { name: /已更改的文件/ });
      await group.click();
      await expect(tree.getByRole('button', { name: /notes\.md/ })).toBeHidden();
      await group.click();
      await dock.getByRole('button', { name: '折叠所有文件' }).click();
      await expect(diff.locator('.bench-file-disclosure[aria-expanded="false"]')).toHaveCount(4);
      const search = tree.getByRole('textbox', { name: '筛选文件' });
      await search.fill('missing-file');
      await expect(tree.getByText('没有匹配的文件')).toBeVisible();
      await search.press('Escape');
      await expect(search).toHaveValue('');
      await search.fill('answer');
      const row = tree.getByRole('button', { name: /answer\.ts/ });
      await row.click();
      await expect(answer.getByRole('button', { name: '折叠 answer.ts' })).toBeFocused();
      await expect(diff.locator('.bench-file-disclosure[aria-expanded="false"]')).toHaveCount(3);
      await tree.getByRole('button', { name: '清除筛选' }).click();
      await dock.getByRole('button', { name: '折叠所有文件' }).click();
      await dock.getByRole('button', { name: '展开所有文件' }).click();
      const context = diff
        .getByRole('article', { name: 'long.ts', exact: true })
        .getByRole('button', { name: /行未修改/ });
      await context.click();
      await expect(context).toHaveAttribute('aria-expanded', 'true');
      await expect(
        diff.getByRole('article', { name: 'long.ts' }).locator('.bench-code-line').first(),
      ).toContainText('long file pagination');
      await context.click();
      await dock.getByRole('button', { name: '自动换行' }).click();
      await expect(diff).toHaveClass(/is-wrapped/);
      const more = dock.getByRole('button', { name: '更多变更操作' });
      await more.click();
      await expect(dock.getByRole('button', { name: '撤销此次修改', exact: true })).toBeEnabled();
      await more.press('Escape');
      await expect(more).toBeFocused();
      await dock.getByRole('button', { name: '隐藏文件树' }).click();
      await expect(tree).toBeHidden();
      await tab('answer.ts').click();
      await expect(project).toBeHidden();
      await dock.getByRole('button', { name: '显示文件树' }).click();
      await tab('变更').click();
      await expect(tree).toBeVisible();
      const handle = dock.getByRole('separator', { name: '调整工作面板宽度' });
      const back = dock.getByRole('button', { name: '显示文件树', exact: true });
      await handle.press('Home');
      await expect(tree).toBeHidden();
      await expect(back).toBeVisible();
      await back.click();
      await expect(row).toBeFocused();
      await expect(diff).toBeHidden();
      await capture('compact-file-tree');
      await row.press('Enter');
      await expect(answer.getByRole('button', { name: '折叠 answer.ts' })).toBeFocused();
      await back.click();
      await page.keyboard.press('Escape');
      await expect(back).toBeFocused();
      await expect(diff).toBeVisible();
      await expect(composer).toHaveValue(draft);
      await handle.press('End');
      await expect(tree).toBeVisible();
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(tree).toHaveCSS('animation-name', 'none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await open('long.ts').click();
      await expect(tabs.getByRole('tab')).toHaveCount(3);
      await expect(dock.getByRole('button', { name: '显示更改', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await expect.poll(() => longEditor.evaluate((element) => element.scrollTop)).toBe(scroll);
      await dock.getByRole('button', { name: '继续读取', exact: true }).click();
      await expect(longEditor).toContainText('export const tail = 2;');

      await dock.getByRole('button', { name: '关闭工作面板', exact: true }).click();
      await expect(dock).toBeHidden();
      const toggle = page.getByRole('button', { name: '打开工作面板', exact: true });
      await toggle.click();
      const picker = page.getByRole('menu', { name: '已打开的标签页' });
      await expect(picker.getByRole('menuitemradio', { checked: true })).toContainText('long.ts');
      await page.keyboard.press('End');
      await expect(picker.getByRole('menuitemradio', { name: '变更' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(toggle).toBeFocused();
      await expect(dock).toBeHidden();
      await toggle.press('ArrowDown');
      await capture('open-workspace-tabs');
      await page.keyboard.press('Enter');
      await expect(tab('long.ts')).toHaveAttribute('aria-selected', 'true');
      await expect.poll(() => longEditor.evaluate((element) => element.scrollTop)).toBe(scroll);
      await dock.getByRole('button', { name: '展开工作面板', exact: true }).click();
      await expect(dock.getByRole('button', { name: '还原工作面板', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dock.getByRole('button', { name: '展开工作面板', exact: true })).toBeVisible();
      await expect(tab('long.ts')).toHaveAttribute('aria-selected', 'true');
      await tab('long.ts').focus();
      await page.keyboard.press('Control+Shift+Tab');
      await expect(tab('变更')).toBeFocused();
      await page.keyboard.press('Control+Tab');
      await expect(tab('long.ts')).toBeFocused();
      await page.keyboard.press('ArrowRight');
      await expect(tab('answer.ts')).toBeFocused();
      await tab('long.ts').hover();
      await tabs.getByRole('button', { name: '关闭标签 long.ts', exact: true }).click();
      await expect(tab('answer.ts')).toBeFocused();
      await page.keyboard.press('Control+w');
      await expect(tab('变更')).toBeFocused();
      await application!.evaluate(
        ({ BrowserWindow }, size) =>
          BrowserWindow.getAllWindows()[0]!.setContentSize(size[0]!, size[1]!),
        previousSize,
      );
      await page.keyboard.press('Control+w');
      await expect(dock).toHaveCount(0);
      await expect(toggle).toBeFocused();
      await expect(composer).toHaveValue(draft);
      await composer.fill('');
    });
    await test.step('follow the project source to its files', async () => {
      await page.keyboard.press('Control+Shift+b');
      await page
        .getByRole('region', { name: '新标签页工具' })
        .getByRole('button', { name: /^来源/ })
        .click();
      const dock = page.locator('.dock-panel');
      await dock.locator('button[data-source="project"]').click();
      await expect(dock.getByRole('tab', { name: '文件', exact: true })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(dock.getByRole('textbox', { name: '筛选文件' })).toBeVisible();
      await page.keyboard.press('Control+w');
      await expect(dock.getByRole('tab', { name: '来源', exact: true })).toBeFocused();
      await page.keyboard.press('Control+w');
      await page.keyboard.press('Control+w');
      await expect(dock).toHaveCount(0);
    });
    // The environment probe uses the real local Engine transport. No Docker
    // installation, image pull, execution authorization, or job is simulated.
    const probe = await page.evaluate(() =>
      (window as unknown as { horae: DesktopApi }).horae.getExecutionEnvironment(),
    );
    await openTaskPanel(page, '运行记录');
    const executionCard = page.getByRole('region', { name: '构建与测试', exact: true });
    await expect(executionCard.locator('.execution-disclosure')).not.toHaveAttribute('open');
    await executionCard.locator('.execution-summary').click();
    await expect(executionCard).toContainText('此任务尚未授权执行');
    await expect(executionCard).toContainText('尚无执行记录');
    const authorize = executionCard.getByRole('button', {
      name: '授权此任务使用隔离环境',
      exact: true,
    });
    if (probe.status === 'ENVIRONMENT_UNAVAILABLE') {
      await expect(executionCard).toContainText('环境不可用');
      await expect(authorize).toBeDisabled();
      if (probe.reasonCode === 'ENGINE_UNREACHABLE')
        await expect(executionCard).toContainText('无法连接本机 Docker Engine');
    } else {
      await expect(executionCard).toContainText('环境就绪');
      await expect(authorize).toBeEnabled();
    }
    await executionCard.getByText('环境版本与检测结果', { exact: true }).click();
    await expect(executionCard).toContainText(probe.environment.imageDigest);
    await executionCard.getByText('环境版本与检测结果', { exact: true }).click();
    await executionCard.getByRole('button', { name: '重新检测环境 ↻', exact: true }).click();
    await expect(
      executionCard.getByRole('button', { name: '重新检测环境 ↻', exact: true }),
    ).toBeEnabled();
    const afterProbe = await page.evaluate(async (taskId) => {
      const api = (window as unknown as { horae: DesktopApi }).horae;
      return {
        task: await api.getUserTask({ taskId }),
        executions: await api.getUserExecutions({ taskId }),
      };
    }, created.task.id);
    expect(afterProbe.task?.view.task.revision).toBe(edited.view.task.revision);
    expect(afterProbe.executions.grant).toBeNull();
    expect(afterProbe.executions.jobs).toHaveLength(0);
    expect(afterProbe.executions.budget.jobsAllocated).toBe(0);
    expect(afterProbe.task?.view.evidence).toHaveLength(0);
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await openTaskPanel(page, '文件与修改');
    await expect(page.locator('.working-copy-card')).toContainText('修改待审阅');
    await page.getByRole('button', { name: /查看修改与原件/ }).click();
    await expect(page.locator('.working-copy-files li')).toHaveCount(4);
    await expect(
      page.getByRole('button', { name: '批准此工作副本版本', exact: true }),
    ).toBeDisabled();
    for (const path of ['answer.ts', 'notes.md', 'obsolete.txt', 'long.ts']) {
      await page.getByRole('button', { name: `比较工作副本文件 ${path}`, exact: true }).click();
      const modal = page.getByRole('complementary', { name: path, exact: true });
      await expect(modal).toBeVisible();
      const changes = modal.getByRole('button', { name: '显示更改', exact: true });
      const sourceToggle = modal.getByRole('button', { name: '切换文档源码', exact: true });
      // Plain code has no preview action. Toggle changes off to read its exact current source.
      const originalControl = path === 'notes.md' ? sourceToggle : changes;
      await expect(changes).toHaveAttribute('aria-pressed', 'true');
      if (path === 'answer.ts') {
        await expect(sourceToggle).toHaveCount(0);
        await expect(modal.locator('.document-diff .diff-remove code')).toHaveText(
          'export const answer = 40;',
        );
        await expect(modal.locator('.document-diff .diff-add code')).toHaveText(
          'export const answer = 42;',
        );
        const modalState = await modal.evaluate((element) => {
          const rectangle = element.getBoundingClientRect();
          return {
            tag: element.tagName,
            opacity: getComputedStyle(element).opacity,
            within:
              rectangle.top >= 0 &&
              rectangle.left >= 0 &&
              rectangle.bottom <= innerHeight &&
              rectangle.right <= innerWidth,
            hit: element.contains(
              document.elementFromPoint(
                rectangle.x + rectangle.width / 2,
                rectangle.y + rectangle.height / 2,
              ),
            ),
          };
        });
        expect(modalState).toEqual({
          tag: 'ASIDE',
          opacity: '1',
          within: true,
          hit: true,
        });
        await capture('workspace-answer-ts-changes');
        await originalControl.click();
        await expect(
          modal.getByRole('region', { name: '文档原文内容', exact: true }).locator('pre'),
        ).toHaveText(editedAnswer);
      }
      if (path === 'long.ts') {
        const problems = modal.getByRole('region', { name: '文件诊断', exact: true });
        await problems.getByRole('button', { name: '检查当前文件', exact: true }).click();
        await expect(problems.getByText(/TS2451/).first()).toBeVisible({ timeout: 25_000 });
        await problems.getByRole('button', { name: '下一页', exact: true }).click();
        await expect(problems.getByRole('button', { name: '上一页', exact: true })).toBeVisible({
          timeout: 25_000,
        });
        await expect(
          page.getByRole('button', { name: '批准此工作副本版本', exact: true }),
        ).toBeDisabled();
        await expect(modal.locator('.document-diff')).toHaveCount(0);
        await expect(sourceToggle).toHaveCount(0);
        await originalControl.click();
        await expect(
          modal.getByRole('region', { name: '文档原文内容', exact: true }),
        ).toContainText('long file pagination');
        await expect(
          page.getByRole('button', { name: '批准此工作副本版本', exact: true }),
        ).toBeDisabled();
        await changes.click();
        await modal.getByRole('button', { name: '读取当前工作副本下一段', exact: true }).click();
        await expect(
          modal.getByRole('region', { name: '当前工作副本', exact: true }),
        ).toContainText('tail = 2');
        await expect(
          page.getByRole('button', { name: '批准此工作副本版本', exact: true }),
        ).toBeDisabled();
        await originalControl.click();
        const headSource = modal.getByRole('region', { name: '文档原文内容', exact: true });
        await expect(headSource).toContainText('tail = 2');
        await expect(headSource).not.toContainText('tail = 1');
        await modal.locator('.document-reader').evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        await expect(modal.getByRole('heading', { name: 'long.ts', exact: true })).toBeInViewport();
        await expect(
          modal.getByRole('button', { name: '关闭文件比较', exact: true }),
        ).toBeInViewport();
        await expect(originalControl).toBeInViewport();
        await expect(
          page.getByRole('button', { name: '批准此工作副本版本', exact: true }),
        ).toBeDisabled();
        await changes.click();
        await modal.getByRole('button', { name: '读取导入快照下一段', exact: true }).click();
        await expect(modal.getByRole('region', { name: '导入快照', exact: true })).toContainText(
          'tail = 1',
        );
        await expect(
          page.getByRole('button', { name: '批准此工作副本版本', exact: true }),
        ).toBeEnabled();
        await expect(modal.locator('.document-diff')).toHaveCount(0);
        await capture('workspace-long-ts-paged-originals');
        await modal.getByRole('button', { name: '读取导入快照上一段', exact: true }).click();
        await expect(modal.getByRole('region', { name: '导入快照', exact: true })).toContainText(
          'long file pagination',
        );
      }
      if (path === 'notes.md') {
        await expect(modal.locator('.document-diff .diff-add')).toHaveCount(2);
        await changes.click();
        await expect(sourceToggle).toHaveAttribute('aria-pressed', 'false');
        await expect(
          modal
            .getByRole('region', { name: '文档预览内容', exact: true })
            .getByRole('heading', { name: 'Local fixture', exact: true }),
        ).toBeVisible();
        expect(await page.locator('iframe').count()).toBe(0);
        await capture('workspace-notes-md-preview');
        await originalControl.click();
        await expect(
          modal.getByRole('region', { name: '文档原文内容', exact: true }).locator('pre'),
        ).toHaveText('# Local fixture\n<iframe src="app://local/index.html"></iframe>\n');
        expect(await page.locator('iframe').count()).toBe(0);
        await capture('workspace-notes-md-source');
      }
      if (path === 'obsolete.txt') {
        await expect(modal).toContainText('当前工作副本：不存在');
        await expect(modal.locator('.document-diff .diff-remove code')).toHaveText(
          'remove from working copy only',
        );
        await expect(modal.locator('.document-diff .diff-add')).toHaveCount(0);
      }
      await page.getByRole('button', { name: '关闭文件比较', exact: true }).click();
      await expect(
        page.getByRole('button', { name: `比较工作副本文件 ${path}`, exact: true }),
      ).toBeFocused();
    }
    await expect(
      page.getByRole('button', { name: '批准此工作副本版本', exact: true }),
    ).toBeEnabled();
    await page.getByRole('button', { name: '退回继续改进', exact: true }).click();
    await expect(page.locator('.working-copy-card')).toContainText('待继续改进');
    await page.getByRole('button', { name: '批准此工作副本版本', exact: true }).click();
    await expect(page.locator('.working-copy-card')).toContainText('当前版本已批准');
    const reviewed = await page.evaluate(
      async (taskId) => (window as unknown as { horae: DesktopApi }).horae.getUserTask({ taskId }),
      created.task.id,
    );
    expect(reviewed?.workspace?.review).toMatchObject({
      decision: 'APPROVE',
      revisionHash: edited.workspace!.revisionHash,
      assurance: 'human-review-not-executed',
    });
    expect(reviewed?.view.task.status).not.toBe('ACCEPTED');
    expect(reviewed?.view.evidence).toHaveLength(0);
    expect(readFileSync(join(source, 'answer.ts'), 'utf8')).toBe(editedAnswer);
    expect(readFileSync(join(source, 'long.ts'), 'utf8')).toBe(editedLong);
    expect(existsSync(join(source, 'obsolete.txt'))).toBe(false);
    expect(readFileSync(join(source, 'notes.md'), 'utf8')).toBe(editedNotes);
    await page.locator('.working-copy-card').evaluate((element) => {
      const scroll = element.closest('.dock-panel-body')!;
      scroll.scrollTop +=
        element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 20;
    });
    await capture('workspace-reviewed');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await openTaskPanel(page, '运行记录');
    await executionCard.locator('.execution-summary').click();
    await executionCard.evaluate((element) => {
      const scroll = element.closest('.dock-panel-body')!;
      scroll.scrollTop +=
        element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 20;
    });
    await capture('execution-environment');
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(760, 840),
    );
    await page.keyboard.press('Control+b');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await executionCard.evaluate((element) => {
      const scroll = element.closest('.dock-panel-body')!;
      scroll.scrollTop +=
        element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 20;
    });
    await capture('execution-narrow');
    await executionCard.locator('.execution-summary').click();
    await capture('execution-summary-narrow');
    await test.step('browse a pinned historical revision after another edit', async () => {
      await application!.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.setContentSize(1707, 1020),
      );
      const dock = page.locator('.dock-panel');
      await dock.getByRole('button', { name: '关闭工作面板', exact: true }).click();
      await page.evaluate(async (id) => {
        const api = (window as unknown as { horae: DesktopApi }).horae;
        const task = (await api.getUserTask({ taskId: id }))!;
        await api.revertChangeSet({
          taskId: id,
          expectedRevision: task.view.task.revision,
          expectedHead: task.workspace!.revisionHash,
          revisionHash: task.workspace!.initialRevisionHash,
        });
      }, created.task.id);
      await page
        .getByRole('region', { name: '本次修改', exact: true })
        .last()
        .getByRole('button', { name: '查看变更', exact: true })
        .click();
      await expect(
        dock.getByRole('article', { name: 'answer.ts', exact: true }).locator('.is-add code'),
      ).toHaveText('export const answer = 42;');
      await dock.getByTitle('打开工作区版本历史').click();
      const selector = dock.getByRole('combobox', { name: '选择修改版本' });
      const answer = dock.getByRole('article', { name: 'answer.ts', exact: true });
      await expect(answer.locator('.is-add code')).toHaveText('export const answer = 40;');
      await selector.focus();
      await selector.selectOption(edited.workspace!.revisionHash);
      await expect(selector).toBeFocused();
      await expect(answer.locator('.is-add code')).toHaveText('export const answer = 42;');
      const more = dock.getByRole('button', { name: '更多变更操作' });
      await more.click();
      await expect(dock.getByRole('button', { name: '撤销此次修改', exact: true })).toBeDisabled();
      await more.press('Escape');
      await answer.getByRole('button', { name: '在标签页打开 answer.ts' }).click();
      await expect(dock.getByRole('textbox', { name: 'answer.ts' })).toContainText('answer = 42');
      await dock.getByRole('navigation', { name: '文件路径' }).getByRole('button').first().click();
      const historical = dock.getByRole('menu', { name: '浏览目录' });
      await expect(historical).toContainText('此版本的更改');
      await expect(historical.getByRole('menuitem', { name: /obsolete\.txt/ })).toContainText('D');
      await expect(historical.getByRole('menuitem', { name: 'docs' })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(
        dock
          .getByRole('region', { name: '更改的文件' })
          .getByRole('button', { name: /obsolete\.txt/ }),
      ).toBeVisible();
      await dock.getByRole('tab', { name: '变更', exact: true }).click();
      await expect(selector).toHaveValue(edited.workspace!.revisionHash);
      await selector.selectOption('');
      await expect(answer.locator('.is-add code')).toHaveText('export const answer = 40;');
    });
    const closed = application.waitForEvent('close');
    await page.evaluate(() => (window as unknown as { horae: DesktopApi }).horae.shutdownAndExit());
    await closed;
    application = undefined;
    await expect.poll(() => existsSync(join(dataDir, 'control-endpoint.json'))).toBe(false);
  } finally {
    await kernel?.close();
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    if (existsSync(join(dataDir, 'control-endpoint.json'))) {
      const controller = await createDesktopController({
        dataDir,
        nodePath: process.execPath,
        daemonPath: resolve('dist/apps/daemon/src/main.js'),
        backend: 'native',
      });
      await controller.shutdown();
    }
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-workspace-e2e-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    await processExited;
    await rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
