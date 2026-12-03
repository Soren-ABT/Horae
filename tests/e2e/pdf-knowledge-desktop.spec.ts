import { evidenceDirectory } from './helpers/evidence.js';
import { seedHistoricalTask } from '../helpers/desktop-resources.js';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  unlinkSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { UserTaskView } from '../../packages/contracts/src/user-task.js';
import type { KnowledgeSummary } from '../../packages/contracts/src/knowledge.js';
import type { KnowledgeCollectionPage } from '../../packages/contracts/src/user-knowledge.js';
import type { KnowledgePdfImport } from '../../packages/contracts/src/pdf-api.js';
import { KnowledgeToolResultSchema } from '../../packages/contracts/src/knowledge.js';
import { ResearchToolResultSchema } from '../../packages/contracts/src/research-tool.js';
import type { ResearchDraft, UserResearchView } from '../../packages/contracts/src/research.js';
import { makePdf } from '../helpers/pdf-fixtures.js';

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

const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('actual PDF import records, scoped physical-page reader, large text paging and explicit task binding survive separate library authority', async () => {
  test.setTimeout(240000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-pdf-knowledge-')),
    dataDir = join(directory, 'runtime'),
    source = join(directory, 'papers'),
    textSource = join(directory, 'large-text-docs'),
    key = randomBytes(32);
  mkdirSync(source);
  mkdirSync(textSource);
  const pdfBytes = makePdf(
    [{ text: 'First physical page, not printed page one.' }, { unicode: true }, { image: true }],
    { labels: true },
  );
  const selectedPdf = join(source, 'physical-pages.pdf');
  writeFileSync(selectedPdf, pdfBytes);
  const largeText =
    'LARGE_TEXT_BEGIN\n' +
    Array.from(
      { length: 1900 },
      (_, index) => `${String(index).padStart(4, '0')} ${'Z'.repeat(170)}\n`,
    ).join('') +
    'LARGE_TEXT_END\n';
  expect(Buffer.byteLength(largeText)).toBeGreaterThan(256 * 1024);
  writeFileSync(join(textSource, 'large-notes.txt'), largeText);
  const evidence = evidenceDirectory('pdf-knowledge');
  let kernel: KernelClient | undefined,
    service: DesktopService | undefined,
    server: NativePipeServer | undefined,
    application: ElectronApplication | undefined;
  let taskId = '',
    calls = 0,
    shutdownRequested = false;
  let imported: KnowledgePdfImport | undefined;
  const contentReads: Array<{ method: string; input: unknown }> = [];
  const state = () => service!.handle('desktop.userTask', { taskId }) as Promise<UserTaskView>;
  const capture = async (name: string) => {
    const page = await application!.firstWindow();
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
        else animation.pause();
      }
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const shot = await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
      return {
        visible: window.isVisible(),
        png: (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64'),
      };
    });
    expect(shot.visible).toBe(false);
    writeFileSync(join(evidence, name + '.png'), Buffer.from(shot.png, 'base64'));
  };
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelRequestTimeoutMs: 10000,
      modelFetch: async () => {
        calls++;
        throw new Error('PDF_READING_MUST_NOT_CALL_A_PAID_MODEL');
      },
    });
    // Real startup orchestration, not a claim that automation exercised the native file picker.
    const requestId = 'native-pdf-' + randomUUID();
    const started = (await service.handle('desktop.importKnowledgePdfs', {
      requestId,
      filePaths: [selectedPdf],
      label: '真实 PDF 导入验收',
    })) as KnowledgePdfImport;
    expect(['CAPTURING', 'CAPTURED', 'PARSING']).toContain(started.state);
    await service.drain();
    imported = (await service.handle('desktop.getKnowledgePdfImport', {
      requestId,
    })) as KnowledgePdfImport;
    expect(imported.state, JSON.stringify(imported)).toBe('READY');
    expect(imported.collection).not.toBeNull();
    expect(imported.collection!.partial).toBe(true);
    expect(imported.sources[0]).toMatchObject({
      state: 'PARSED',
      originalHash: hash(pdfBytes),
      originalSize: pdfBytes.length,
    });
    const pdfCollection = imported.collection!,
      pdfPage = (await service.handle('desktop.knowledgeCollection', {
        collectionId: pdfCollection.id,
        generationHash: pdfCollection.generationHash,
      })) as KnowledgeCollectionPage;
    const pdfDocument = pdfPage.documents.find((item) => item.mediaType === 'application/pdf')!;
    if (pdfDocument.mediaType !== 'application/pdf')
      throw new Error('ACTUAL_PDF_REGISTRATION_REQUIRED');
    expect(pdfDocument.origin).toMatchObject({
      originalHash: hash(pdfBytes),
      pageCount: 3,
      coverage: { extractedPages: 2, noTextPages: 1, complete: false },
    });
    const textCollection = (await service.handle('desktop.importKnowledgeCollection', {
      rootPath: textSource,
      label: '大文本阅读验收',
    })) as KnowledgeSummary;
    const textPage = (await service.handle('desktop.knowledgeCollection', {
      collectionId: textCollection.id,
      generationHash: textCollection.generationHash,
    })) as KnowledgeCollectionPage;
    const textDocument = textPage.documents.find((item) => item.path.endsWith('large-notes.txt'))!;
    expect(textDocument.size).toBe(Buffer.byteLength(largeText));
    await service.handle('desktop.saveConnection', {
      id: 'pdf-native',
      label: 'PDF offline fixture',
      provider: 'openai',
      model: 'pdf-no-model-call',
      apiKey: 'OFFLINE-NO-PAID-REQUEST',
    });
    const zero = { numerator: 0, denominator: 1 };
    const created = (await seedHistoricalTask(kernel!, {
      mode: 'research',
      title: 'PDF 来源与阅读验收',
      goal: '保留 PDF 原件、物理页与提取覆盖边界；阅读资料本身不验证科研主张。',
      connectionId: 'pdf-native',
      connectionRevision: 1,
      budgetMicroUsd: 1000,
      maxOutputTokens: 2000,
      priceProfile: {
        id: 'pdf-offline-price',
        revision: 1,
        provider: 'openai',
        model: 'pdf-no-model-call',
        usageProfile: 'openai-responses-text-v1',
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: {
          input: zero,
          cachedInput: zero,
          output: zero,
          cacheWriteShort: zero,
          cacheWriteLong: zero,
        },
        fixedRequestMicroUsd: 10,
        inputTokenCeiling: 100000,
        outputTokenCeiling: 2000,
        provenance: {
          kind: 'user-configured',
          reference: 'Native PDF reader fixture; zero model requests',
        },
      },
    })) as TaskView;
    taskId = created.task.id;
    const initial = await state();
    expect(initial.knowledgeGrant).toBeNull();
    expect(initial.state.runId).toBeNull();
    const identity = {
      protocolVersion: 1,
      instanceId: randomUUID(),
      dataDirHash: dataDirectoryHash(dataDir),
      ownerEpoch: (await kernel.info()).ownerEpoch,
    };
    const auth = new PipeAuthenticator(
      key,
      identity,
      async (method: string, params: unknown, mutationId: string) => {
        if (method === 'ping')
          return { ...identity, eventCursor: await kernel!.request('event.cursor') };
        if (method === 'shutdown') {
          await service!.stopActive();
          shutdownRequested = true;
          return true;
        }
        if (!method.startsWith('desktop.')) throw new Error('UNKNOWN_DESKTOP_METHOD');
        if (
          [
            'desktop.getKnowledgeDocument',
            'desktop.getKnowledgeDocumentTextPage',
            'desktop.getKnowledgePdfPage',
          ].includes(method)
        )
          contentReads.push({ method, input: structuredClone(params) });
        return service!.handle(method, params, mutationId);
      },
    );
    const pipeName = `horae-${identity.dataDirHash.slice(0, 24)}-${identity.instanceId}`;
    server = await NativePipeServer.open({
      name: pipeName,
      onRequest: (bytes: Uint8Array) => auth.handle(bytes),
    });
    writeFileSync(
      endpointPath(dataDir),
      JSON.stringify({
        ...identity,
        pipeName,
        encryptedToken: Buffer.from(await protectSecret(key)).toString('base64'),
      }),
    );
    application = await electron.launch({
      executablePath: require('electron') as string,
      args: [resolve('apps/desktop')],
      cwd: resolve('.'),
      env: {
        ...(process.env as Record<string, string>),
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    const launched = application;
    launched.process().once('exit', () => {
      for (const stream of launched.process().stdio) stream?.destroy();
    });
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
    const library = page.getByRole('region', { name: '知识库资料空间', exact: true });
    await expect(library).toBeVisible();
    await expect(page.locator('.topbar')).not.toBeVisible();
    await expect(library.locator('.library-document')).toHaveCount(2);
    const filter = library.getByRole('button', { name: '筛选资料', exact: true });
    const grid = library.getByRole('button', { name: '网格视图', exact: true });
    const list = library.getByRole('button', { name: '列表视图', exact: true });
    expect((await filter.boundingBox())!.x).toBeLessThan((await grid.boundingBox())!.x);
    expect((await grid.boundingBox())!.x).toBeLessThan((await list.boundingBox())!.x);
    await filter.click();
    const filters = library.getByRole('dialog', { name: '筛选与排序资料', exact: true });
    await filters.getByRole('combobox', { name: '资料类型', exact: true }).selectOption('pdf');
    await expect(library.locator('.library-document')).toHaveCount(1);
    await expect(library.locator('.library-document')).toContainText('physical-pages.pdf');
    await capture('library-filter-menu-video2');
    await filters.getByRole('combobox', { name: '资料类型', exact: true }).selectOption('all');
    await filters.getByRole('combobox', { name: '资料排序', exact: true }).selectOption('name');
    await page.keyboard.press('Escape');
    await expect(filters).not.toBeVisible();
    await expect(filter).toBeFocused();
    await expect(library.locator('.library-document')).toHaveCount(2);
    await grid.click();
    await expect(library.locator('.library-results-grid .library-document')).toHaveCount(2);
    await list.click();
    await expect(library.locator('.library-results-list .library-document')).toHaveCount(2);
    const create = library.getByRole('button', { name: '创建资料', exact: true });
    await create.click();
    await expect(library.getByRole('button', { name: '导入 PDF', exact: true })).toBeVisible();
    await capture('library-create-menu-video2');
    await page.keyboard.press('Escape');
    await expect(create).toBeFocused();
    await expect(library.getByRole('button', { name: '导入 PDF', exact: true })).not.toBeVisible();
    expect((await state()).knowledgeGrant).toBeNull();
    expect(calls).toBe(0);
    await library.getByRole('button', { name: '创建资料', exact: true }).click();
    await library.getByRole('button', { name: 'PDF 导入记录', exact: true }).click();
    const record = library
      .getByRole('region', { name: 'PDF 导入记录', exact: true })
      .locator('article')
      .filter({ hasText: '真实 PDF 导入验收' });
    await expect(record).toContainText('导入完成');
    await expect(record).toContainText('文本覆盖不完整');
    expect((await state()).knowledgeGrant).toBeNull();
    expect(calls).toBe(0);
    await capture('import-ready-not-bound');
    await library.getByRole('button', { name: '查看资料 physical-pages.pdf', exact: true }).click();
    const preview = page.getByRole('complementary', { name: 'physical-pages.pdf', exact: true }),
      pdf = preview.getByRole('region', { name: 'PDF 资料阅读器', exact: true });
    await expect(pdf.locator('.pdf-reader-caption')).toContainText('物理第 1 页');
    await expect(pdf.locator('.pdf-reader-caption')).toContainText('文档页码标签：i');
    await expect(pdf.locator('img')).toBeVisible();
    await expect
      .poll(() =>
        pdf
          .locator('img')
          .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
      )
      .toBe(true);
    await pdf.locator('summary').filter({ hasText: 'PDF 来源与提取范围' }).click();
    await expect(pdf).toContainText(pdfDocument.origin.originalHash);
    await expect(pdf).toContainText(pdfDocument.origin.extractionHash);
    await capture('physical-page-and-identity');
    await pdf.getByRole('button', { name: '下一物理页', exact: true }).click();
    await expect(pdf.locator('.pdf-reader-caption')).toContainText('物理第 2 页');
    await expect(pdf.locator('.pdf-reader-caption')).toContainText('文档页码标签：7');
    await pdf.getByRole('tab', { name: '提取文本', exact: true }).click();
    await expect(pdf.locator('.document-reader-source')).toContainText('中文α🚀');
    await pdf.getByRole('button', { name: '下一物理页', exact: true }).click();
    await expect(pdf.locator('.pdf-reader-caption')).toContainText('物理第 3 页');
    await expect(pdf).toContainText('此页没有可用的提取文本');
    await expect(pdf).toContainText('页没有可用文字，可查看原页。');
    await pdf.getByRole('tab', { name: '原页', exact: true }).click();
    await expect(pdf.locator('img')).toBeVisible();
    await capture('image-only-page-not-empty-proof');
    await preview.getByRole('button', { name: '关闭资料预览', exact: true }).click();
    await library.getByRole('button', { name: '查看资料 large-notes.txt', exact: true }).click();
    const large = page.getByRole('complementary', { name: 'large-notes.txt', exact: true }),
      registered = large.getByRole('region', { name: '资料文本分页', exact: true }),
      original = registered.locator('.document-reader-source');
    await expect(original).toContainText('LARGE_TEXT_BEGIN');
    const fragments: string[] = [];
    for (let index = 0; index < 64; index++) {
      const text = await original.textContent();
      expect(text).not.toBeNull();
      fragments.push(text!);
      expect(Buffer.byteLength(text!)).toBeLessThanOrEqual(16384);
      const next = registered.getByRole('button', { name: '下一段文本', exact: true });
      if (await next.isDisabled()) break;
      await next.click();
      await expect(original).toBeVisible();
      await expect(original).not.toHaveText(text!);
    }
    expect(fragments.length).toBeGreaterThan(16);
    expect(fragments.join('')).toBe(largeText);
    await expect(
      registered.getByRole('button', { name: '下一段文本', exact: true }),
    ).toBeDisabled();
    await registered.locator('summary').filter({ hasText: '文件信息与保存版本' }).click();
    await expect(registered).toContainText(textDocument.artifactHash);
    await capture('large-text-paged-to-end');
    await large.getByRole('button', { name: '关闭资料预览', exact: true }).click();
    await page.keyboard.press('Control+n');
    await page.locator('.conversation-name').filter({ hasText: 'PDF 来源与阅读验收' }).click();
    await openTaskPanel(page, '上下文与权限');
    const context = page.getByRole('complementary', { name: '上下文与权限', exact: true }),
      knowledge = context.getByRole('region', { name: '本地资料库', exact: true });
    await knowledge.locator('summary').filter({ hasText: '本地资料库' }).first().click();
    await knowledge.getByRole('button', { name: 'PDF 导入记录', exact: true }).click();
    await knowledge
      .locator('.pdf-import-job')
      .filter({ hasText: '真实 PDF 导入验收' })
      .getByRole('button', { name: '选择此 PDF 资料库', exact: true })
      .click();
    await expect(knowledge).toContainText('待绑定');
    expect((await state()).knowledgeGrant).toBeNull();
    await knowledge.getByRole('button', { name: '绑定此只读资料库', exact: true }).click();
    await expect.poll(async () => (await state()).knowledgeGrant?.state).toBe('ACTIVE');
    const bound = await state();
    expect(bound.knowledgeGrant).toMatchObject({
      collectionId: pdfCollection.id,
      generationHash: pdfCollection.generationHash,
    });
    expect(bound.view.task.inputVersion).toBeGreaterThan(initial.view.task.inputVersion);
    expect(calls).toBe(0);
    await page.keyboard.press('Control+Shift+b');
    await page
      .getByRole('region', { name: '新标签页工具' })
      .getByRole('button', { name: /^来源/ })
      .click();
    const source = page.locator('.side-source-list button[data-source="knowledge"]');
    await source.click();
    const sourceDetail = page.getByRole('region', { name: '来源详情' });
    await sourceDetail
      .getByRole('button', { name: '查看资料 ' + pdfDocument.path, exact: true })
      .click();
    const sourceReader = sourceDetail.getByRole('complementary', {
      name: 'physical-pages.pdf',
      exact: true,
    });
    await expect(sourceReader.locator('img')).toBeVisible();
    await sourceReader.getByRole('button', { name: '关闭资料预览', exact: true }).click();
    await sourceDetail.getByRole('button', { name: '返回来源' }).click();
    await expect(source).toBeFocused();
    await page.getByRole('tab', { name: '上下文与权限', exact: true }).click();
    await knowledge.locator('summary').filter({ hasText: '查看已保存资料' }).click();
    await knowledge
      .getByRole('button', { name: `查看资料 ${pdfDocument.path}`, exact: true })
      .click();
    const taskPreview = page.getByRole('complementary', {
      name: 'physical-pages.pdf',
      exact: true,
    });
    await expect(taskPreview.locator('img')).toBeVisible();
    await capture('explicit-bound-task-reader');
    await page.evaluate(
      async ({ taskId }) => {
        const task = await window.horae.getUserTask({ taskId });
        if (!task) throw new Error('TASK_NOT_FOUND');
        await window.horae.revokeUserKnowledge({
          taskId,
          expectedRevision: task.view.task.revision,
          expectedAuthorizationVersion: task.view.task.authorizationVersion,
        });
      },
      { taskId },
    );
    const revokedAt = contentReads.length;
    await expect.poll(async () => (await state()).knowledgeGrant?.state).toBe('REVOKED');
    await taskPreview.getByRole('button', { name: '下一物理页', exact: true }).click();
    await expect(taskPreview.getByRole('alert')).toBeVisible();
    await expect(taskPreview.locator('img')).toHaveCount(0);
    const current = await state();
    await expect(
      service.handle('desktop.getKnowledgePdfPage', {
        collectionId: pdfCollection.id,
        generationHash: pdfCollection.generationHash,
        documentId: pdfDocument.id,
        scope: {
          kind: 'TASK',
          taskId,
          expectedAuthorizationVersion: current.view.task.authorizationVersion,
        },
        pageIndex: 0,
      }),
    ).rejects.toMatchObject({ code: 'KNOWLEDGE_SCOPE_DENIED' });
    const afterRevoke = contentReads.slice(revokedAt);
    expect(afterRevoke.length).toBeGreaterThan(0);
    expect(
      afterRevoke.every(
        (call) => (call.input as { scope?: { kind: string } }).scope?.kind === 'TASK',
      ),
    ).toBe(true);
    await capture('task-revocation-no-library-fallback');
    await taskPreview.getByRole('button', { name: '关闭资料预览', exact: true }).click();
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
    await expect(palette).toBeVisible();
    await palette
      .getByRole('group', { name: '搜索分类', exact: true })
      .getByRole('button', { name: '资料空间', exact: true })
      .click();
    await palette
      .getByRole('searchbox', { name: '搜索 Horae：聊天、项目、资料与命令', exact: true })
      .fill('physical-pages.pdf');
    await palette.locator('[data-search-result]').filter({ hasText: 'physical-pages.pdf' }).click();
    const searched = page.getByRole('complementary', { name: 'physical-pages.pdf', exact: true });
    await expect(
      searched.getByRole('region', { name: 'PDF 资料阅读器', exact: true }),
    ).toBeVisible();
    await expect(searched.locator('img')).toBeVisible();
    expect((await state()).knowledgeGrant?.state).toBe('REVOKED');
    expect(contentReads.at(-1)?.input).toMatchObject({ scope: { kind: 'LIBRARY' } });
    await capture('search-pdf-unified-reader-explicit-library');
    const final = await state();
    expect(final.view.budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0 });
    expect(final.state.runId).toBeNull();
    expect(final.view.task.status).not.toBe('ACCEPTED');
    expect(final.reviews).toHaveLength(0);
    expect(calls).toBe(0);
    expect(readFileSync(selectedPdf)).toEqual(pdfBytes);
    expect(readFileSync(join(textSource, 'large-notes.txt'), 'utf8')).toBe(largeText);
    writeFileSync(
      join(evidence, 'scope-read-audit.json'),
      JSON.stringify(
        {
          source: 'real native authenticated pipe observations; no picker automation claim',
          requestId,
          collectionId: pdfCollection.id,
          taskId,
          contentReads,
          modelCalls: calls,
          budget: final.view.budget,
        },
        null,
        2,
      ),
    );
    const closed = launched.waitForEvent('close');
    try {
      await page.evaluate(() => window.horae.shutdownAndExit());
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.startsWith('page.evaluate: Target page, context or browser has been closed')
      )
        throw error;
    }
    await closed;
    application = undefined;
    expect(shutdownRequested).toBe(true);
  } catch (error) {
    if (application) {
      await capture('failure').catch(() => {});
      console.error(
        'PDF native UI alerts:',
        await (await application.firstWindow()).locator('[role="alert"]').allTextContents(),
      );
    }
    if (service)
      writeFileSync(
        join(evidence, 'failure-state.json'),
        JSON.stringify(
          {
            imported,
            task: taskId ? await state().catch((failure) => ({ error: String(failure) })) : null,
          },
          null,
          2,
        ),
      );
    throw error;
  } finally {
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    await service?.stopActive().catch(() => {});
    await service?.drain();
    await server?.close();
    await kernel?.close();
    if (existsSync(endpointPath(dataDir))) unlinkSync(endpointPath(dataDir));
    key.fill(0);
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-pdf-knowledge-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('ResearchEvidence opens an actually read and model-registered PDF source at its exact second physical page under TASK authority', async () => {
  test.setTimeout(180000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-metis-pdf-source-')),
    dataDir = join(directory, 'runtime'),
    sourceRoot = join(directory, 'papers'),
    key = randomBytes(32);
  mkdirSync(sourceRoot);
  const original = makePdf(
      [
        { text: 'First physical page' },
        { text: 'evidence-target: frozen second physical page', width: 360 },
        { image: true },
      ],
      { labels: true },
    ),
    selected = join(sourceRoot, 'research-source.pdf');
  writeFileSync(selected, original);
  const evidence = evidenceDirectory('pdf-research-source');
  let kernel: KernelClient | undefined,
    service: DesktopService | undefined,
    server: NativePipeServer | undefined,
    application: ElectronApplication | undefined;
  let taskId = '',
    calls = 0,
    shutdownRequested = false;
  const driverErrors: string[] = [],
    reads: Array<{ method: string; input: unknown }> = [];
  const state = () => service!.handle('desktop.userTask', { taskId }) as Promise<UserTaskView>;
  const research = () =>
    service!.handle('desktop.getUserResearch', { taskId }) as Promise<UserResearchView>;
  const screenshot = async (name: string) => {
    const page = await application!.firstWindow();
    await page.evaluate(async () => {
      for (const animation of document.getAnimations()) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
        else animation.pause();
      }
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done())),
      );
    });
    const result = await application!.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      window.webContents.invalidate();
      await window.capturePage(undefined, { stayHidden: true });
      return {
        visible: window.isVisible(),
        png: (await window.capturePage(undefined, { stayHidden: true })).toPNG().toString('base64'),
      };
    });
    expect(result.visible).toBe(false);
    writeFileSync(join(evidence, name + '.png'), Buffer.from(result.png, 'base64'));
  };
  const reply = (value: unknown) =>
    new Response(
      [
        { type: 'response.output_text.delta', delta: JSON.stringify(value) },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            model: 'pdf-research-native',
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
  const proposal = (kind: 'tool' | 'candidate', message: string, extra: object) => ({
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
    ...extra,
  });
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelRequestTimeoutMs: 10000,
      modelFetch: async (_url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        try {
          calls++;
          expect(calls).toBeLessThanOrEqual(5);
          const prompt = JSON.parse(String(init?.body)).input as string,
            packet = JSON.parse(
              prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
            );
          expect(packet.researchAccess).toMatchObject({ taskId, policyRevision: 1 });
          const observation = (name: string) => {
            const found = packet.projectToolObservations.findLast(
              (item: { name: string }) => item.name === name,
            );
            expect(found).toBeDefined();
            expect(found.currentVersion).toBe(true);
            return found;
          };
          const tool = (name: string, args: object) =>
            reply(
              proposal('tool', `原生科研读取步骤 ${calls}: ${name}`, {
                tool: { name, arguments: args },
              }),
            );
          if (calls === 1) return tool('knowledge.search', { query: 'evidence-target', limit: 1 });
          if (calls === 2) {
            const found = KnowledgeToolResultSchema.parse(
              JSON.parse(observation('knowledge.search').content),
            );
            if (found.payload.kind !== 'search' || !found.payload.hits[0])
              throw new Error('MODEL_VISIBLE_SEARCH_REQUIRED');
            return tool('knowledge.read', {
              documentId: found.payload.hits[0].documentId,
              offsetBytes: 0,
              maxBytes: 4096,
            });
          }
          if (calls === 3) {
            const read = observation('knowledge.read');
            expect(read.receiptArtifactHash).toMatch(/^[a-f0-9]{64}$/);
            const result = KnowledgeToolResultSchema.parse(JSON.parse(read.content));
            if (result.payload.kind !== 'read') throw new Error('MODEL_VISIBLE_READ_REQUIRED');
            const payload = result.payload,
              target = payload.pdfSpans?.find((span) => span.pageIndex === 1);
            if (!target) throw new Error('MODEL_VISIBLE_SECOND_PAGE_REQUIRED');
            const quote = Buffer.from(payload.content).subarray(
              target.startBytes - payload.offsetBytes,
              target.endBytes - payload.offsetBytes,
            );
            expect(quote.toString()).toContain('evidence-target');
            const draft: ResearchDraft = {
              title: '冻结 PDF 第二物理页的有限来源记录',
              claims: [
                {
                  id: 'source-claim',
                  revision: 1,
                  text: '第二物理页包含 evidence-target 这一来源文字。',
                  type: 'LITERATURE',
                  scope: '只声明冻结页内文字，不声称科学蕴含、实验或研究设计已验证。',
                  assumptions: [],
                  dependsOn: [],
                  required: true,
                },
              ],
              sources: [
                {
                  id: 'native-page-two',
                  kind: 'KNOWLEDGE',
                  toolRequestId: read.requestId,
                  toolReceiptArtifactHash: read.receiptArtifactHash,
                  toolResultArtifactHash: read.resultArtifactHash,
                  artifactHash: payload.artifactHash,
                  offsetBytes: target.startBytes,
                  bytesLength: target.endBytes - target.startBytes,
                  quoteHash: hash(quote),
                  knowledge: {
                    collectionId: result.collectionId,
                    generationHash: result.generationHash,
                    documentId: payload.documentId,
                  },
                },
              ],
              analyses: [],
              links: [
                {
                  id: 'declared-relation',
                  claimId: 'source-claim',
                  evidence: { kind: 'SOURCE', sourceId: 'native-page-two' },
                  relation: 'SUPPORTS',
                  rationale: '这是提交者的解释关系，自动检查仅覆盖来源字节与登记。',
                },
              ],
              unresolved: [],
            };
            return tool('research.propose', {
              expectedPolicyRevision: 1,
              dossierId: 'native-pdf-source-dossier',
              expectedDossierRevision: 0,
              draft,
            });
          }
          if (calls === 4) {
            const saved = ResearchToolResultSchema.parse(
              JSON.parse(observation('research.propose').content),
            );
            if (saved.payload.kind !== 'dossier') throw new Error('MODEL_VISIBLE_DOSSIER_REQUIRED');
            return tool('research.check', {
              expectedPolicyRevision: 1,
              dossier: saved.payload.dossier,
            });
          }
          const checked = ResearchToolResultSchema.parse(
            JSON.parse(observation('research.check').content),
          );
          if (checked.payload.kind !== 'check') throw new Error('MODEL_VISIBLE_CHECK_REQUIRED');
          return reply(
            proposal(
              'candidate',
              '冻结 PDF 的来源记录已保存。来源完整性检查不证明科研结论；尚未由人接受。',
              { researchDossierRef: checked.payload.dossier },
            ),
          );
        } catch (error) {
          driverErrors.push(String(error));
          throw error;
        }
      },
    });
    const requestId = 'native-research-pdf-' + randomUUID();
    await service.handle('desktop.importKnowledgePdfs', {
      requestId,
      filePaths: [selected],
      label: 'Metis PDF 真实来源',
    });
    await service.drain();
    const imported = (await service.handle('desktop.getKnowledgePdfImport', {
      requestId,
    })) as KnowledgePdfImport;
    expect(imported.state).toBe('READY');
    const collection = imported.collection!;
    await service.handle('desktop.saveConnection', {
      id: 'pdf-research-native',
      label: 'PDF research offline SDK fixture',
      provider: 'openai',
      model: 'pdf-research-native',
      apiKey: 'OFFLINE-NO-PAID-REQUEST',
    });
    const zero = { numerator: 0, denominator: 1 };
    const created = (await seedHistoricalTask(kernel!, {
      mode: 'research',
      title: '科研证据的 PDF 原页入口',
      goal: '从已冻结 PDF 的第二物理页登记真实来源，并保留所有未验证科研范围。',
      connectionId: 'pdf-research-native',
      connectionRevision: 1,
      budgetMicroUsd: 1000,
      maxOutputTokens: 1500,
      priceProfile: {
        id: 'native-pdf-source-price',
        revision: 1,
        provider: 'openai',
        model: 'pdf-research-native',
        usageProfile: 'openai-responses-text-v1',
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: {
          input: zero,
          cachedInput: zero,
          output: zero,
          cacheWriteShort: zero,
          cacheWriteLong: zero,
        },
        fixedRequestMicroUsd: 10,
        inputTokenCeiling: 100000,
        outputTokenCeiling: 1500,
        provenance: {
          kind: 'user-configured',
          reference:
            'Actual official SDK with offline injected HTTP; no paid API or scientific effect evidence',
        },
      },
    })) as TaskView;
    taskId = created.task.id;
    await service.handle('desktop.bindUserKnowledge', {
      taskId,
      expectedRevision: (await state()).view.task.revision,
      collectionId: collection.id,
      generationHash: collection.generationHash,
    });
    await service.handle('desktop.enableUserResearch', {
      taskId,
      expectedRevision: (await state()).view.task.revision,
      reason: 'Explicit evidence contract for actual frozen PDF source reading.',
    });
    await service.handle('desktop.startUserTask', {
      taskId,
      expectedRevision: (await state()).view.task.revision,
      maxSteps: 8,
    });
    await service.drain();
    expect(driverErrors).toEqual([]);
    expect(calls).toBe(5);
    const delivered = await state();
    expect(delivered.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    const retained = delivered.candidatePortfolio!.candidates.find(
      (item) => item.candidate.scopeId === null,
    )!.candidate;
    await service.handle('desktop.selectCandidate', {
      taskId,
      expectedRevision: delivered.view.task.revision,
      candidateId: retained.id,
      artifactHash: retained.artifactHash,
      reason: 'Explicit offline fixture selection for independent research source inspection.',
    });
    const before = await state(),
      evidenceView = await research();
    expect(before.state.candidate).not.toBeNull();
    expect(before.view.budget).toMatchObject({ spent: 50, reserved: 0, unknown: 0 });
    const sourceCheck = evidenceView.check!.items.find((item) => item.targetKind === 'SOURCE')!;
    expect(sourceCheck).toMatchObject({
      status: 'PASS',
      coverage: 'SOURCE_BYTES_AND_REGISTRATION',
      observed: { pdf: { originalHash: hash(original), spans: [{ pageIndex: 1 }] } },
    });
    expect(evidenceView.check!.unknownCoverage).toContain('SEMANTIC_ENTAILMENT');
    const identity = {
      protocolVersion: 1,
      instanceId: randomUUID(),
      dataDirHash: dataDirectoryHash(dataDir),
      ownerEpoch: (await kernel.info()).ownerEpoch,
    };
    const auth = new PipeAuthenticator(
      key,
      identity,
      async (method: string, params: unknown, mutationId: string) => {
        if (method === 'ping')
          return { ...identity, eventCursor: await kernel!.request('event.cursor') };
        if (method === 'shutdown') {
          await service!.stopActive();
          shutdownRequested = true;
          return true;
        }
        if (!method.startsWith('desktop.')) throw new Error('UNKNOWN_DESKTOP_METHOD');
        if (
          [
            'desktop.getKnowledgeDocument',
            'desktop.getKnowledgeDocumentTextPage',
            'desktop.getKnowledgePdfPage',
            'desktop.getArtifact',
          ].includes(method)
        )
          reads.push({ method, input: structuredClone(params) });
        return service!.handle(method, params, mutationId);
      },
    );
    const pipeName = `horae-${identity.dataDirHash.slice(0, 24)}-${identity.instanceId}`;
    server = await NativePipeServer.open({
      name: pipeName,
      onRequest: (bytes: Uint8Array) => auth.handle(bytes),
    });
    writeFileSync(
      endpointPath(dataDir),
      JSON.stringify({
        ...identity,
        pipeName,
        encryptedToken: Buffer.from(await protectSecret(key)).toString('base64'),
      }),
    );
    application = await electron.launch({
      executablePath: require('electron') as string,
      args: [resolve('apps/desktop')],
      cwd: resolve('.'),
      env: {
        ...(process.env as Record<string, string>),
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    const launched = application;
    launched.process().once('exit', () => {
      for (const stream of launched.process().stdio) stream?.destroy();
    });
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    await page.locator('.conversation-name').filter({ hasText: '科研证据的 PDF 原页入口' }).click();
    await openTaskPanel(page, '证据与验收');
    const evidencePanel = page.getByRole('complementary', { name: '证据与验收', exact: true }),
      researchUi = evidencePanel.getByRole('region', { name: '科研证据', exact: true });
    await expect(researchUi).toContainText('SOURCE_INTEGRITY');
    await researchUi
      .locator('summary')
      .filter({ hasText: /^编辑与提交草稿$/ })
      .click();
    await expect(researchUi.getByRole('textbox', { name: '证据包标题', exact: true })).toHaveValue(
      '冻结 PDF 第二物理页的有限来源记录',
    );
    await researchUi
      .locator('summary')
      .filter({ hasText: /^已选择来源与证据关系$/ })
      .click();
    const sourceRow = researchUi
      .locator('.research-source-list > li')
      .filter({ hasText: 'native-page-two' });
    await sourceRow.getByRole('button', { name: '查看来源原件', exact: true }).click();
    const reader = page.getByRole('complementary', { name: 'research-source.pdf', exact: true }),
      pdf = reader.getByRole('region', { name: 'PDF 资料阅读器', exact: true });
    await expect(pdf.locator('.pdf-reader-caption')).toContainText('物理第 2 页');
    await expect(pdf.locator('.pdf-reader-caption')).toContainText('文档页码标签：7');
    await expect(pdf.locator('img')).toBeVisible();
    const sourceRequests = reads.filter((item) => item.method !== 'desktop.getArtifact');
    expect(sourceRequests.map((item) => item.method)).toEqual(
      expect.arrayContaining([
        'desktop.getKnowledgeDocument',
        'desktop.getKnowledgeDocumentTextPage',
        'desktop.getKnowledgePdfPage',
      ]),
    );
    for (const item of sourceRequests)
      expect(item.input).toMatchObject({
        scope: {
          kind: 'TASK',
          taskId,
          expectedAuthorizationVersion: before.view.task.authorizationVersion,
        },
      });
    expect(reads.filter((item) => item.method === 'desktop.getArtifact')).toHaveLength(0);
    expect(
      sourceRequests.find((item) => item.method === 'desktop.getKnowledgePdfPage')!.input,
    ).toMatchObject({ pageIndex: 1 });
    await screenshot('research-source-task-physical-page-two');
    await pdf.getByRole('tab', { name: '提取文本', exact: true }).click();
    await expect(pdf.locator('.document-reader-source')).toContainText('evidence-target');
    await screenshot('research-source-task-derived-text');
    const after = await state();
    expect(after.view.budget).toEqual(before.view.budget);
    expect(after.toolBudget).toEqual(before.toolBudget);
    expect(after.reviews).toHaveLength(0);
    expect(after.view.task.status).not.toBe('ACCEPTED');
    expect(calls).toBe(5);
    expect(readFileSync(selected)).toEqual(original);
    writeFileSync(
      join(evidence, 'research-source-task-read-audit.json'),
      JSON.stringify(
        {
          taskId,
          sdkCalls: calls,
          source:
            'Actual knowledge search/read→model dossier→independent source-byte check→candidate; no fake receipts and no human acceptance.',
          calls: reads,
          budget: after.view.budget,
          checkId: evidenceView.check!.id,
          dossier: evidenceView.dossier,
        },
        null,
        2,
      ),
    );
    const closed = launched.waitForEvent('close');
    try {
      await page.evaluate(() => window.horae.shutdownAndExit());
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.startsWith('page.evaluate: Target page, context or browser has been closed')
      )
        throw error;
    }
    await closed;
    application = undefined;
    expect(shutdownRequested).toBe(true);
  } catch (error) {
    if (application) {
      await screenshot('failure').catch(() => {});
      console.error(
        'Metis PDF source UI alerts:',
        await (await application.firstWindow()).locator('[role="alert"]').allTextContents(),
      );
    }
    if (service && taskId)
      writeFileSync(
        join(evidence, 'failure-state.json'),
        JSON.stringify(
          {
            task: await state().catch((failure) => ({ error: String(failure) })),
            research: await research().catch((failure) => ({ error: String(failure) })),
          },
          null,
          2,
        ),
      );
    throw error;
  } finally {
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    await service?.stopActive().catch(() => {});
    await service?.drain();
    await server?.close();
    await kernel?.close();
    if (existsSync(endpointPath(dataDir))) unlinkSync(endpointPath(dataDir));
    key.fill(0);
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-metis-pdf-source-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
