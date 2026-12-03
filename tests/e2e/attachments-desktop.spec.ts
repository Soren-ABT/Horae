import { evidenceDirectory } from './helpers/evidence.js';
import { seedResourcePool } from '../helpers/desktop-resources.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import type { AttachmentPreparation } from '../../packages/contracts/src/attachments.js';
import type { UserTaskView } from '../../packages/contracts/src/user-task.js';
import type { KnowledgeSummary } from '../../packages/contracts/src/knowledge.js';
import type { z } from 'zod';
import type { CreateAndStartResourceTaskInputSchema } from '../../packages/contracts/src/user-open.js';
import { makePdf } from '../helpers/pdf-fixtures.js';

const require = createRequire(import.meta.url);
test('native attachment drafts, scoped original reader, atomic first send, lost ACK and attachment-only SAVE preserve authority', async () => {
  test.setTimeout(240000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-attachments-native-'));
  const dataDir = join(directory, 'runtime'),
    key = randomBytes(32);
  const evidence = evidenceDirectory('message-attachments');
  let kernel: KernelClient | undefined,
    service: DesktopService | undefined,
    server: NativePipeServer | undefined,
    application: ElectronApplication | undefined;
  let calls = 0,
    droppedAck = false,
    droppedMessageAck = false,
    holdMessageReceipt = false,
    waitMessageReceipt = false,
    shutdownRequested = false;
  const opens: z.infer<typeof CreateAndStartResourceTaskInputSchema>[] = [];
  const supplementAttempts: unknown[] = [];
  let releaseMessageReceipts!: () => void;
  const messageReceiptGate = new Promise<void>((resolve) => {
    releaseMessageReceipts = resolve;
  });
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
        const value = {
          version: 1,
          kind: 'candidate',
          message: '附件已与根目标关联，候选等待独立审阅。',
          frontier: { summary: '等待审阅', nextSteps: [], unresolved: [] },
        };
        return new Response(
          [
            { type: 'response.output_text.delta', delta: JSON.stringify(value) },
            {
              type: 'response.completed',
              response: {
                status: 'completed',
                model: 'offline-attachments',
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
            .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    const files = join(directory, 'selected-files'),
      library = join(directory, 'library');
    mkdirSync(files);
    mkdirSync(library);
    writeFileSync(join(files, 'private-notes.md'), '# Private notes\nSelected original only.\n');
    writeFileSync(
      join(files, 'private-paper.pdf'),
      makePdf([{ text: 'Private attachment page.' }]),
    );
    writeFileSync(
      join(library, 'selected-library.md'),
      '# Selected library document\nVisible only after send.\n',
    );
    writeFileSync(
      join(library, 'unselected-library.md'),
      '# Unselected library document\nNever granted by selecting its neighbour.\n',
    );
    // Real capture/parser/coordinator; this does not claim to automate the OS file picker.
    const preparedId = 'native-preparation-' + randomUUID();
    await service.handle('desktop.prepareAttachments', {
      requestId: preparedId,
      filePaths: [join(files, 'private-notes.md'), join(files, 'private-paper.pdf')],
    });
    await service.drain();
    const prepared = (await service.handle('desktop.getAttachmentPreparation', {
      requestId: preparedId,
    })) as AttachmentPreparation;
    expect(prepared.state, JSON.stringify(prepared)).toBe('READY');
    const collection = (await service.handle('desktop.importKnowledgeCollection', {
      rootPath: library,
      label: '可选择的资料',
    })) as KnowledgeSummary;
    const libraryBefore = (await service.handle('desktop.queryKnowledgeLibrary', {
      query: '',
      limit: 50,
    })) as { total: number };
    expect(libraryBefore.total).toBe(2);
    await seedResourcePool(service, {
      id: 'attachments',
      model: 'offline-attachments',
      maxSteps: 1,
    });
    const identity = {
      protocolVersion: 1,
      instanceId: randomUUID(),
      dataDirHash: dataDirectoryHash(dataDir),
      ownerEpoch: (await kernel.info()).ownerEpoch,
    };
    const auth = new PipeAuthenticator(
      key,
      identity,
      async (method: string, params: unknown, mutationId: ReturnType<typeof randomUUID>) => {
        if (method === 'ping')
          return { ...identity, eventCursor: await kernel!.request('event.cursor') };
        if (method === 'shutdown') {
          await service!.stopActive();
          shutdownRequested = true;
          return true;
        }
        if (!method.startsWith('desktop.')) throw new Error('UNKNOWN_DESKTOP_METHOD');
        // Both read surfaces expose the durable acknowledgement. Hold both to
        // reproduce a genuinely disconnected client while it prepares the next draft.
        if (
          (method === 'desktop.userSubmission' || method === 'desktop.userInbox') &&
          holdMessageReceipt
        ) {
          if (waitMessageReceipt) await messageReceiptGate;
          else throw new Error('OFFLINE_MESSAGE_RECEIPT_QUERY_UNAVAILABLE');
        }
        if (method === 'desktop.submitUserMessage') {
          supplementAttempts.push(structuredClone(params));
          const saved = await service!.handle(method, params, mutationId);
          if (!droppedMessageAck) {
            droppedMessageAck = true;
            throw new Error('OFFLINE_MESSAGE_ACK_LOST_AFTER_COMMIT');
          }
          return saved;
        }
        if (method === 'desktop.attemptCreateAndStartResourceTask') {
          opens.push(
            structuredClone(params as z.infer<typeof CreateAndStartResourceTaskInputSchema>),
          );
          const opened = await service!.handle(method, params, mutationId);
          if (!droppedAck) {
            droppedAck = true;
            await service!.drain();
            throw new Error('OFFLINE_ACK_LOST_AFTER_COMMIT');
          }
          return opened;
        }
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
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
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
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((s) => s.backend)))
      .toBe('native-pipe');
    await page.evaluate(
      ({ prepared }) => {
        localStorage.setItem(
          'horae.attachment-draft.v1:welcome',
          JSON.stringify({
            version: 1,
            entries: [
              {
                requestId: prepared.requestId,
                manifestHash: prepared.manifestHash,
                selectedItemIds: prepared.items.map((item) => item.id).sort(),
              },
            ],
          }),
        );
      },
      { prepared },
    );
    await page.reload();
    const goal = page.getByLabel('任务目标', { exact: true });
    await goal.fill('在当前对话保存精确附件，后续推理按权限读取。');
    const draft = page.getByLabel('草稿附件', { exact: true });
    await expect(draft).toContainText('private-notes.md');
    await expect(draft).toContainText('private-paper.pdf');
    await draft.getByRole('button', { name: 'private-paper.pdf', exact: true }).click();
    const privateReader = page.getByRole('complementary', {
      name: 'private-paper.pdf',
      exact: true,
    });
    await expect(privateReader.locator('img')).toBeVisible();
    expect(((await kernel.request('list')) as unknown[]).length).toBe(0);
    expect(calls).toBe(0);
    await capture('unsent-private-original');
    await privateReader.getByRole('button', { name: '关闭资料预览', exact: true }).click();
    const choose = async (name: string) => {
      await page.getByRole('button', { name: '添加上下文', exact: true }).click();
      await page.getByRole('menuitem', { name: /从资料空间选择/ }).click();
      const picker = page.getByRole('dialog', { name: '从资料空间选择附件', exact: true });
      await picker.getByRole('checkbox', { name: '选择资料 ' + name, exact: true }).check();
      await picker.getByRole('button', { name: '附加所选资料', exact: true }).click();
      await expect(picker).toHaveCount(0);
    };
    await choose('selected-library.md');
    await expect(draft).toContainText('selected-library.md');
    await expect(draft).not.toContainText('unselected-library.md');
    await page.keyboard.press('Control+,');
    await page.keyboard.press('Escape');
    await expect(goal).toHaveValue('在当前对话保存精确附件，后续推理按权限读取。');
    await page.reload();
    await expect(draft).toContainText('selected-library.md');
    await expect(page.getByRole('button', { name: '发送并开始', exact: true })).toBeEnabled();
    await capture('compact-draft-with-selected-materials');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    const retry = page.getByRole('button', { name: '核对并重试首次发送', exact: true });
    await expect(retry).toBeEnabled();
    await expect(goal).toHaveJSProperty('readOnly', true);
    await expect(page.getByLabel('已冻结附件', { exact: true })).toContainText('private-paper.pdf');
    expect(calls).toBe(1);
    await capture('lost-ack-frozen-first-send');
    await page.reload();
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect.poll(() => opens.length).toBe(2);
    expect(opens[1]).toEqual(opens[0]);
    const taskId = opens[0]!.taskId;
    const state = () => service!.handle('desktop.userTask', { taskId }) as Promise<UserTaskView>;
    await expect.poll(async () => (await state()).rootAttachments?.[0]?.items.length).toBe(3);
    await expect(page.getByLabel('后续补充消息', { exact: true })).toBeVisible();
    const afterOpen = await state();
    expect(afterOpen.knowledgeGrant).toBeNull();
    expect(afterOpen.view.budget.spent).toBe(1);
    expect(afterOpen.rootAttachments![0]!.items.map((i) => i.fileName).sort()).toEqual([
      'private-notes.md',
      'private-paper.pdf',
      'selected-library.md',
    ]);
    expect(afterOpen.totalMessages).toBe(1);
    expect(calls).toBe(1);
    expect(
      (
        (await service.handle('desktop.queryKnowledgeLibrary', { query: '', limit: 50 })) as {
          total: number;
        }
      ).total,
    ).toBe(2);
    await capture('root-materials-associated');
    await page.keyboard.press('Control+Shift+b');
    await page
      .getByRole('region', { name: '新标签页工具' })
      .getByRole('button', { name: /^来源/ })
      .click();
    const attachmentSource = page
      .locator('.side-source-list')
      .getByRole('button', { name: /private-paper\.pdf/ });
    await attachmentSource.click();
    await expect(privateReader.locator('img')).toBeVisible();
    await privateReader.getByRole('button', { name: '关闭资料预览', exact: true }).click();
    await expect(attachmentSource).toBeFocused();
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    const summaryToggle = page.getByRole('button', { name: '切换摘要面板' });
    await summaryToggle.click();
    const summary = page.getByRole('complementary', { name: '侧栏摘要' });
    await summary.getByRole('button', { name: 'private-paper.pdf', exact: true }).click();
    await expect(privateReader.locator('img')).toBeVisible();
    await privateReader.getByRole('button', { name: '关闭资料预览', exact: true }).click();
    await expect(attachmentSource).toBeFocused();
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await summaryToggle.click();
    await choose('unselected-library.md');
    const followup = page.getByLabel('后续补充消息', { exact: true });
    await expect(followup).toHaveValue('');
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: '搜索与命令', exact: true });
    await palette.getByRole('searchbox').fill('运行记录');
    await palette
      .getByRole('group', { name: '搜索分类', exact: true })
      .getByRole('button', { name: '操作', exact: true })
      .click();
    await palette
      .getByRole('region', { name: '快捷操作', exact: true })
      .getByRole('button', { name: /^运行记录/ })
      .click();
    await page.getByLabel('消息投递方式', { exact: true }).selectOption('save');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    const send = page.locator('.chat-composer button[type=submit]');
    await expect(send).toBeEnabled();
    holdMessageReceipt = true;
    await send.click();
    await expect
      .poll(async () =>
        (await state()).messages.some((m) =>
          m.attachments?.some((a) => a.items.some((i) => i.fileName === 'unselected-library.md')),
        ),
      )
      .toBe(true);
    expect(calls).toBe(1);
    const retryMessage = page.getByRole('button', { name: '核对并重试上次提交', exact: true });
    await expect(retryMessage).toBeEnabled();
    await choose('selected-library.md');
    await expect(page.getByLabel('下一条草稿附件', { exact: true })).toContainText(
      'selected-library.md',
    );
    // Equal empty text cannot make an old ACK consume the next draft's different file identity.
    await expect(followup).toHaveValue('');
    waitMessageReceipt = true;
    await page.reload();
    await expect(retryMessage).toBeEnabled();
    await expect(
      page.getByLabel('已冻结附件', { exact: true }).locator('.attachment-chip'),
    ).toHaveCount(1);
    // A real APPLIED receipt reaches the UI between pressing and releasing the retry button.
    await expect(
      page.getByLabel('下一条草稿附件', { exact: true }).locator('.attachment-chip'),
    ).toHaveCount(1);
    const retryBox = (await retryMessage.boundingBox())!;
    await page.mouse.move(retryBox.x + retryBox.width / 2, retryBox.y + retryBox.height / 2);
    await page.mouse.down();
    holdMessageReceipt = false;
    releaseMessageReceipts();
    await expect(retryMessage).toHaveCount(0);
    const currentButton = (await page.locator('.chat-composer button[type=submit]').boundingBox())!;
    await page.mouse.move(
      currentButton.x + currentButton.width / 2,
      currentButton.y + currentButton.height / 2,
    );
    await page.mouse.up();
    const saved = await state();
    expect(saved.messages.find((m) => m.attachments?.length)?.excerpt).toBe('');
    expect(saved.view.budget.spent).toBe(1);
    await expect(page.getByLabel('草稿附件', { exact: true })).toContainText('selected-library.md');
    await expect(page.getByLabel('草稿附件', { exact: true })).not.toContainText(
      'unselected-library.md',
    );
    expect(saved.totalMessages).toBe(afterOpen.totalMessages + 1);
    expect(supplementAttempts).toHaveLength(1);
    await capture('attachment-only-message-saved');
    await page
      .locator('.attachment-history')
      .filter({ hasText: 'unselected-library.md' })
      .locator('summary')
      .click();
    await page
      .locator('.attachment-history')
      .filter({ hasText: 'unselected-library.md' })
      .getByRole('button', { name: '撤销这条消息的附件访问', exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await state()).messages.find((m) => m.attachments?.length)?.attachments?.[0]?.state,
      )
      .toBe('REVOKED');
    expect((await state()).rootAttachments![0]!.state).toBe('ACTIVE');
    expect(calls).toBe(1);
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(760, 840),
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await capture('narrow-history-revoked');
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
    expect(collection.documentCount).toBe(2);
  } catch (error) {
    console.error(
      'Attachment submission diagnostics:',
      JSON.stringify({ calls, opens, supplementAttempts }),
    );
    if (application) await capture('failure').catch(() => {});
    throw error;
  } finally {
    releaseMessageReceipts();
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
      !basename(directory).startsWith('horae-attachments-native-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
