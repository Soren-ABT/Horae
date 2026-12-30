import { test, expect, _electron as electron } from '@playwright/test';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DomainMode } from '../../packages/contracts/src/modes.js';
import { addBranchProject, branchFixture } from '../helpers/backend-branches.js';
import { makePdf } from '../helpers/pdf-fixtures.js';
import { evidenceDirectory } from './helpers/evidence.js';
import { electronProcessExit } from './helpers/electron-process.js';
const require = createRequire(import.meta.url);
test('native document previews and live LaTeX in the chat side panel', () =>
  runWorkbench('research'));
for (const mode of ['general', 'coding'] as const) {
  test(`manual LaTeX in ${mode} mode without research controls`, () => runWorkbench(mode));
}

async function runWorkbench(mode: DomainMode) {
  test.setTimeout(360000);
  const e = branchFixture(500, false, mode),
    root = mkdtempSync(join(tmpdir(), 'horae-document-ui-')),
    screens = evidenceDirectory('documents');
  const now = new Date().toISOString();
  addBranchProject(e, {
    'manuscript.tex':
      '\\documentclass{article}\n\\begin{document}\n\\input{sections/method}\n\\end{document}',
    'sections/method.tex': 'Method from the immutable project revision.',
  });
  e.engine.userEnableWorkspace({
    taskId: e.taskId,
    expectedRevision: e.engine.view(e.taskId).task.revision,
  });
  e.store.putRecord('navigation-conversation', e.taskId, {
    taskId: e.taskId,
    revision: 1,
    title: '文档验收',
    pinned: false,
    archived: false,
    projectId: null,
    presetId: null,
    presetRevision: null,
    createdAt: now,
    updatedAt: now,
  });
  e.store.releaseOwner(e.owner.id, e.owner.epoch);
  e.store.close();
  const packaged = process.env.HORAE_E2E_WORKBENCH_APP;
  const application = await electron.launch({
    executablePath: packaged || require('electron'),
    args: [
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      ...(packaged ? [] : [resolve('apps/desktop')]),
    ],
    cwd: resolve('.'),
    env: {
      ...process.env,
      HORAE_E2E: '1',
      // Chromium's offscreen compositor does not forward real pointer events
      // to the cross-origin PDF frame. Exercise the ordinary hidden window.
      HORAE_E2E_OFFSCREEN: '0',
      HORAE_ELECTRON_USER_DATA: join(root, 'profile'),
      HORAE_DATA_DIR: e.directory,
      ...(!packaged && { HORAE_NODE_PATH: process.execPath }),
    },
  });
  const stopped = electronProcessExit(application);
  const page = await application.firstWindow();
  try {
    page.setDefaultTimeout(15000);
    await application.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]!;
      w.webContents.setBackgroundThrottling(false);
      w.setContentSize(1640, 940);
    });
    const capture = async (name: string) => {
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        );
      });
      await application.evaluate(async ({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows()[0]!;
        w.webContents.invalidate();
        await w.capturePage(undefined, { stayHidden: true });
      });
      writeFileSync(
        join(screens, name + '.png'),
        Buffer.from(
          await application.evaluate(async ({ BrowserWindow }) =>
            (await BrowserWindow.getAllWindows()[0]!.capturePage(undefined, { stayHidden: true }))
              .toPNG()
              .toString('base64'),
          ),
          'base64',
        ),
      );
    };
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log('preview:', msg.text().slice(0, 340));
    });
    page.on('pageerror', (error) => console.log('renderer:', error.message));
    const choose = async (path: string) => {
      await application.evaluate(({ dialog }, file) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [file],
        })) as typeof dialog.showOpenDialog;
      }, path);
    };
    await page.locator('.conversation-name').filter({ hasText: '文档验收' }).click();
    await page.getByRole('button', { name: '打开工作面板', exact: true }).click();
    await expect(page.locator('.side-tool-grid:visible .side-tool').first()).toContainText(
      mode === 'research' ? '文档预览' : '文件',
    );
    await expect(page.locator('.side-task-tools:visible').getByText('证据与验收')).toHaveCount(
      mode === 'research' ? 1 : 0,
    );
    const openLatex = async () => {
      await page.getByRole('button', { name: 'LaTeX 工作台', exact: true }).click();
      await page.getByRole('separator', { name: '调整工作面板宽度' }).press('End');
      const tex = page.getByRole('region', { name: 'LaTeX 工作台' });
      await expect(tex).toHaveAttribute('data-work-mode', mode);
      return tex;
    };
    if (mode !== 'research') {
      const tex = await openLatex();
      const auto = tex.getByRole('switch', { name: '自动编译' });
      await expect(auto).not.toBeChecked();
      const source = tex.getByRole('textbox', { name: 'LaTeX 源代码' });
      await source.fill(
        '\\documentclass{article}\n\\begin{document}\n\\section{Study notes}\nManual draft.\n\\end{document}',
      );
      await expect(tex.getByRole('status')).toHaveText('待编译');
      await expect(tex.locator('iframe')).toHaveCount(0);
      await tex.getByRole('button', { name: '重新编译' }).click();
      await expect(tex.getByRole('status')).toHaveText('已编译', { timeout: 190000 });
      const preview = tex.frameLocator('iframe');
      await expect(preview.locator('.textLayer')).toContainText('Manual draft');
      await expect(preview.locator('#body-fit')).toBeHidden();
      await expect(tex.getByRole('combobox', { name: '文档大纲' })).toHaveCount(0);
      await expect(tex.getByRole('button', { name: '定位到 PDF' })).toHaveCount(0);
      await expect(auto).not.toBeChecked();
      await capture('latex-' + mode);
      if (mode === 'general') {
        const handoff = (to: DomainMode) =>
          page.evaluate(
            async ({ taskId, to }) => {
              const task = await window.horae.getUserTask({ taskId });
              if (!task) throw Error('Missing workbench fixture');
              const { connectionId, connectionRevision } = task.root.modelBinding;
              await window.horae.migrateUserTask({
                taskId,
                expectedRevision: task.view.task.revision,
                mode: to,
                connectionId,
                connectionRevision,
                priceProfile: task.root.priceProfile,
                maxOutputTokens: 100,
                reason: '检查科研模式与手动编译之间的切换',
              });
            },
            { taskId: e.taskId, to },
          );
        await handoff('research');
        await expect(tex).toHaveAttribute('data-work-mode', 'research');
        await expect(auto).toBeChecked();
        await expect(source).toHaveValue(/Manual draft/);
        await expect(tex.getByRole('button', { name: '定位到 PDF' })).toBeVisible({
          timeout: 30000,
        });
        await handoff('general');
        await expect(tex).toHaveAttribute('data-work-mode', 'general');
        await expect(auto).not.toBeChecked();
        await expect(tex.locator('iframe')).toHaveCount(0);
        await expect(source).toHaveValue(/Manual draft/);
      }
      return;
    }
    await page.getByRole('button', { name: '文档预览', exact: true }).click();
    const view = page.getByRole('region', { name: '文档预览', exact: true });
    const pdf = join(root, 'reading.pdf');
    writeFileSync(
      pdf,
      makePdf([{ text: 'First page of the study' }, { text: 'Second page of the study' }]),
    );
    const fixture = resolve('tests/fixtures/document-workbench');
    const formats = [
      pdf,
      join(fixture, 'notes.docx'),
      join(fixture, 'study.pptx'),
      join(fixture, 'measurements.xlsx'),
    ];
    if (process.env.HORAE_LEGACY_FIXTURES)
      for (const ext of ['doc', 'ppt', 'xls'])
        formats.push(join(process.env.HORAE_LEGACY_FIXTURES, 'preview.' + ext));
    for (const [i, file] of formats.entries()) {
      await choose(file);
      await view.getByRole('button', { name: i ? '打开其他文档' : '打开本地文档' }).click();
      const frame = view.frameLocator('iframe');
      await expect(frame.locator('canvas, .legacy-content').first(), file).toBeVisible({
        timeout: 30000,
      });
      await expect(frame.locator('#status'), file).not.toHaveText('正在打开文档…', {
        timeout: 30000,
      });
      await expect(frame.locator('#status'), file).toHaveText('');
      if (i >= 4 && (await frame.locator('.legacy-content').count()))
        await expect(frame.locator('.legacy-content'), file).toContainText(
          'Office preview 中文文档',
        );
      if (i < 3) {
        await expect(frame.locator('#pages')).toHaveText('1 / 2');
        await frame.getByRole('button', { name: '下一页' }).press('Enter');
        await expect(frame.locator('#pages')).toHaveText('2 / 2');
      }
      if (i === 0) await expect(frame.locator('.textLayer')).toContainText('Second page');
      if (i === 3) {
        await frame.getByText('Summary', { exact: true }).click();
        await expect(frame.getByText('Summary', { exact: true })).toBeVisible();
      }
      await capture(
        ['pdf', 'word', 'slides', 'excel', 'legacy-word', 'legacy-slides', 'legacy-excel'][i]!,
      );
    }
    await page.getByRole('button', { name: '新建工作区标签', exact: true }).click();
    const tex = await openLatex(),
      source = tex.getByRole('textbox', { name: 'LaTeX 源代码' });
    const auto = tex.getByRole('switch', { name: '自动编译' });
    await expect(auto).toBeChecked();
    const selectedLine = () =>
      source.evaluate((node: HTMLTextAreaElement) =>
        node.value.slice(node.selectionStart, node.selectionEnd),
      );
    const path = join(root, 'main.tex'),
      part = join(root, 'section.tex'),
      exported = join(root, 'export.pdf');
    writeFileSync(part, 'Linked material from the accompanying source file.');
    writeFileSync(
      path,
      String.raw`\documentclass[11pt]{article}
\usepackage{amsmath}
\title{Residual Learning Notes}
\author{Horae}
\date{}
\begin{document}
\maketitle
\section{A residual update}
Initial text. \input{section}
\begin{equation}
  h_{t+1}=h_t+f_{\theta}(h_t).
\end{equation}
\newpage
\section{Conclusion}
Second page conclusion.
\end{document}`,
    );
    await choose(path);
    await tex.getByRole('button', { name: '打开', exact: true }).click();
    await expect(source).toHaveValue(/Initial text/);
    await source.fill((await source.inputValue()).replace('Initial text', 'Revised manuscript'));
    await expect(tex.getByRole('status')).toHaveText('已编译', { timeout: 190000 });
    const pageText = tex.frameLocator('iframe').locator('.textLayer');
    await expect(pageText).toContainText('Revised manuscript');
    await expect(pageText).toContainText('Linked material');
    await tex.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => readFileSync(path, 'utf8')).toContain('Revised manuscript');
    await application.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath: file,
      })) as typeof dialog.showSaveDialog;
    }, exported);
    await tex.getByRole('button', { name: '导出 PDF' }).click();
    await expect
      .poll(() => existsSync(exported) && readFileSync(exported).subarray(0, 5).toString())
      .toBe('%PDF-');
    await capture('latex');
    const preview = tex.frameLocator('iframe');
    await pageText.getByText('Revised manuscript').click({
      modifiers: ['Control'],
      position: { x: 4, y: 6 },
    });
    await expect.poll(selectedLine).toContain('Revised manuscript');
    await expect(tex.locator('.tex-location')).toContainText('行 9，列 1');
    await expect(tex.locator('.tex-current-line')).toContainText('Revised manuscript');
    await tex.getByRole('button', { name: '定位到 PDF', exact: true }).click();
    await expect(preview.locator('.tex-marker')).toBeVisible();
    await capture('latex-sync');
    await expect(preview.locator('.tex-marker')).toBeHidden();
    await tex.getByRole('combobox', { name: '文档大纲' }).selectOption({ label: 'Conclusion' });
    await tex.getByRole('button', { name: '定位到 PDF', exact: true }).click();
    await expect(preview.locator('#pages')).toHaveText('2 / 2');
    await expect(preview.locator('.tex-marker')).toBeVisible();
    await expect(pageText).toContainText('Second page conclusion');
    await pageText.getByText('Second page conclusion').click({ modifiers: ['Control'] });
    await expect.poll(selectedLine).toContain('Second page conclusion');
    await preview.getByRole('button', { name: '上一页' }).click();
    await expect(pageText).toContainText('Revised manuscript');
    const fitBody = preview.getByRole('button', { name: '适合正文宽度' });
    await expect(fitBody).toHaveAttribute('aria-pressed', 'true');
    const sheet = preview.locator('.pdf-sheet');
    const measuredWidth = () => sheet.evaluate((node) => node.getBoundingClientRect().width);
    const readingWidth = await measuredWidth();
    await preview.getByRole('button', { name: '适合宽度', exact: true }).click();
    await expect(fitBody).toBeEnabled();
    expect(await measuredWidth()).toBeLessThan(readingWidth);
    const fullWidth = await measuredWidth();
    await fitBody.click();
    await expect(fitBody).toBeEnabled();
    expect(await measuredWidth()).toBeGreaterThan(fullWidth);
    const panelWidth = page.getByRole('separator', { name: '调整工作面板宽度' });
    await panelWidth.press('Home');
    await expect
      .poll(() =>
        tex.evaluate(
          (node) =>
            node.querySelector('textarea')!.getBoundingClientRect().bottom <=
            node.querySelector('iframe')!.getBoundingClientRect().top + 1,
        ),
      )
      .toBe(true);
    await expect(tex.evaluate((node) => node.scrollWidth <= node.clientWidth)).resolves.toBe(true);
    await capture('latex-narrow');
    await panelWidth.press('End');
    const divider = tex.getByRole('separator', { name: '调整源码宽度' });
    const width = Number(await divider.getAttribute('aria-valuenow'));
    await divider.press('ArrowRight');
    await expect
      .poll(async () => Number(await divider.getAttribute('aria-valuenow')))
      .toBeGreaterThan(width);
    await divider.dblclick();
    await tex
      .getByRole('combobox', { name: '文档大纲' })
      .selectOption({ label: 'A residual update' });
    expect(await selectedLine()).toContain('A residual update');
    await auto.click();
    await expect(auto).not.toBeChecked();
    await tex.getByRole('button', { name: '源码', exact: true }).click();
    const manuscript = await source.inputValue();
    await source.fill(
      (
        '中文段落 Mixed text with a very long line for testing soft wraps. '.repeat(3) + '\n'
      ).repeat(110),
    );
    await expect
      .poll(() =>
        tex.evaluate((node) =>
          Math.abs(
            node.querySelector('textarea')!.scrollHeight -
              node.querySelector('.tex-mirror')!.scrollHeight,
          ),
        ),
      )
      .toBeLessThanOrEqual(2);
    await source.fill(manuscript);
    await expect(sheet).toHaveCount(0, { timeout: 16000 });
    await tex.getByRole('button', { name: '分屏', exact: true }).click();
    await expect(pageText).toContainText('Revised manuscript');
    await source.fill(
      (await source.inputValue()).replace('Revised manuscript', 'Manually compiled'),
    );
    await expect(tex.getByRole('button', { name: '导出 PDF' })).toBeDisabled();
    await expect(tex.getByRole('status')).toContainText('待编译');
    await expect(tex.getByRole('button', { name: '定位到 PDF' })).toHaveCount(0);
    await expect(pageText).toContainText('Revised manuscript');
    await source.press('Control+Enter');
    await expect(pageText).toContainText('Manually compiled', { timeout: 30000 });
    writeFileSync(part, 'Updated material from another editor.');
    await tex.getByRole('button', { name: '重新编译' }).click();
    await expect(pageText).toContainText('Updated material', { timeout: 30000 });
    await auto.click();
    await source.fill(
      (await source.inputValue()).replace('Manually compiled', String.raw`\HoraeUndefinedCommand`),
    );
    await expect(tex.getByRole('status')).toContainText('编译失败', { timeout: 30000 });
    await expect(tex.getByRole('button', { name: '定位到 PDF' })).toHaveCount(0);
    await expect(pageText).toContainText('Manually compiled');
    await expect(tex.getByRole('button', { name: '导出 PDF' })).toBeDisabled();
    await capture('latex-error');
    await tex.getByRole('button', { name: '第 9 行' }).click();
    expect(await selectedLine()).toContain('HoraeUndefinedCommand');
    await page.getByRole('button', { name: '新建工作区标签', exact: true }).click();
    await page.getByRole('button', { name: /^文件\s*(?:Ctrl\+P)?$/i }).click();
    const project = page.getByRole('region', { name: '项目文件', exact: true });
    await project.getByRole('button', { name: /manuscript\.tex/ }).click();
    const revision = page.getByRole('region', { name: 'LaTeX 工作台' });
    await expect(revision).toHaveAttribute('data-work-mode', 'research');
    await expect(revision.getByRole('textbox', { name: 'LaTeX 源代码' })).toHaveValue(
      /sections\/method/,
    );
    await expect(revision.frameLocator('iframe').locator('.textLayer')).toContainText(
      'Method from the immutable project revision.',
      { timeout: 150000 },
    );
    await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
    const library = page.getByRole('region', { name: '知识库资料空间' });
    await choose(join(fixture, 'notes.docx'));
    await library.getByRole('button', { name: '打开本地文档' }).click();
    await expect(library.frameLocator('iframe').locator('#pages')).toHaveText('1 / 2', {
      timeout: 30000,
    });
  } finally {
    const closed = application.waitForEvent('close', { timeout: 20000 });
    await page.evaluate(() => window.horae.shutdownAndExit());
    await closed;
    await stopped;
    await expect
      .poll(() => existsSync(join(e.directory, 'control-endpoint.json')), { timeout: 20000 })
      .toBe(false);
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}
