import { electronProcessExit } from './helpers/electron-process.js';
import { openTaskPanel, selectDeliveredCandidate } from './helpers/model-lifecycle.js';
import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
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
import type { ClusterAction } from '../../packages/contracts/src/cluster.js';
import type { NavigationProject } from '../../packages/contracts/src/navigation.js';
import type { ModelResourceCatalog } from '../../packages/contracts/src/model-resources.js';

const require = createRequire(import.meta.url);
const proposal = (kind: string, message: string, extra: Record<string, unknown> = {}) => ({
  version: 1,
  kind,
  message,
  frontier: { summary: message, nextSteps: [], unresolved: [] },
  ...extra,
});
function response(provider: 'openai' | 'anthropic', model: string, value: unknown) {
  const text = JSON.stringify(value);
  const frames =
    provider === 'openai'
      ? [
          { type: 'response.output_text.delta', delta: text },
          {
            type: 'response.completed',
            response: {
              id: randomUUID(),
              status: 'completed',
              model,
              service_tier: 'default',
              output: [],
              usage: {
                input_tokens: 4,
                output_tokens: 2,
                total_tokens: 6,
                input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                output_tokens_details: { reasoning_tokens: 0 },
              },
            },
          },
        ]
      : [
          {
            type: 'message_start',
            message: {
              id: randomUUID(),
              model,
              role: 'assistant',
              type: 'message',
              content: [],
              usage: {
                input_tokens: 4,
                output_tokens: 1,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                service_tier: 'standard',
                speed: 'standard',
                inference_geo: null,
              },
            },
          },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 2 },
          },
          { type: 'message_stop' },
        ];
  return new Response(
    frames
      .map(
        (frame) =>
          (provider === 'anthropic' ? `event: ${frame.type}\n` : '') +
          `data: ${JSON.stringify(frame)}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

test('production Ultra first-send overlaps heterogeneous workers, delivers a message, gates a write and keeps final acceptance independent', async () => {
  test.setTimeout(180000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-ultra-desktop-')),
    dataDir = join(directory, 'runtime'),
    source = join(directory, 'source');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'base.ts'), 'export const base = 1;\n');
  const key = randomBytes(32);
  let processExited: Promise<void> | undefined;
  let application: ElectronApplication | undefined,
    kernel: KernelClient | undefined,
    service: DesktopService | undefined,
    server: NativePipeServer | undefined;
  let releaseInitial!: () => void;
  const initialGate = new Promise<void>((done) => {
    releaseInitial = done;
  });
  let releaseMerge!: () => void;
  const mergeGate = new Promise<void>((done) => {
    releaseMerge = done;
  });
  let rootMergeHeld = false;
  let rootCalls = 0,
    writerCalls = 0,
    criticCalls = 0,
    activeWorkers = 0,
    maxWorkers = 0,
    messageApplied = false,
    shutdownRequested = false;
  const httpErrors: string[] = [];
  const inspectedScopes = new Set<string>();
  const goal = '使用受控 Ultra 集群检查并实现一个局部改动，保留条件 C 与原始项目。';
  try {
    kernel = await KernelClient.open(dataDir);
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelFetch: async (_url, init) => {
        try {
          const body = JSON.parse(String(init?.body)),
            prompt = body.input ?? body.messages[0].content,
            marker = prompt.includes('\nBEGIN_CLUSTER_PACKET\n') ? 'CLUSTER' : 'TASK';
          const packet = JSON.parse(
            prompt.split(`\nBEGIN_${marker}_PACKET\n`)[1].split(`\nEND_${marker}_PACKET`)[0],
          );
          expect(JSON.stringify(packet.rootAuthority)).toContain('保留条件 C');
          if (packet.scopeId) {
            activeWorkers++;
            maxWorkers = Math.max(maxWorkers, activeWorkers);
            try {
              if (packet.scopeId === 'writer') {
                writerCalls++;
                expect(body.model).toBe('offline-writer');
                expect(packet.allowedTools).toContain('workspace.edit');
                expect(packet.allowedTools).not.toContain('workspace.run');
                if (writerCalls === 1) {
                  await initialGate;
                  return response(
                    'openai',
                    body.model,
                    proposal('tool', '请求在独立工作副本创建一个局部文件。', {
                      tool: {
                        name: 'workspace.edit',
                        arguments: {
                          expectedRevisionHash: packet.workspaceRevisionHash,
                          edits: [
                            {
                              op: 'create',
                              path: 'src/approved.ts',
                              expectedHash: null,
                              content: 'export const approved = true;\n',
                            },
                          ],
                        },
                      },
                    }),
                  );
                }
                return response(
                  'openai',
                  body.model,
                  proposal('candidate', '受控写入已完成，候选仍待集成审查。'),
                );
              }
              criticCalls++;
              expect(body.model).toBe('offline-critic');
              expect(packet.allowedTools).not.toContain('workspace.edit');
              if (criticCalls === 1) {
                await initialGate;
                return response(
                  'anthropic',
                  body.model,
                  proposal('progress', '已完成第一轮反例检查，等待新消息。'),
                );
              }
              messageApplied = JSON.stringify(packet.messages).includes('继续检查边界条件 C');
              expect(messageApplied).toBe(true);
              return response(
                'anthropic',
                body.model,
                proposal('candidate', '条件 C 必须保留；这是一份未独立验证的审阅贡献。'),
              );
            } finally {
              activeWorkers--;
            }
          }
          rootCalls++;
          expect(body.model).toBe('offline-primary');
          let action: ClusterAction | undefined;
          const scopes = packet.cluster.scopes as Array<{
            id: string;
            candidateArtifactHash: string | null;
            resolution: unknown;
          }>;
          const writer = scopes.find((scope) => scope.id === 'writer'),
            critic = scopes.find((scope) => scope.id === 'critic');
          if (!writer || !critic) {
            const id = !writer ? 'writer' : 'critic';
            action = {
              kind: 'spawn',
              scopeId: id,
              roleId: id === 'writer' ? 'large-executor' : 'small-executor',
              allowedTools: id === 'writer' ? ['workspace.read', 'workspace.edit'] : [],
              writePaths: id === 'writer' ? ['src'] : [],
              packet: {
                goal: id === 'writer' ? '在src中实现一个最小局部改动。' : '检查条件C与边界反例。',
                criterionIds: packet.rootAuthority.acceptanceCriteria.map(
                  (item: { id: string }) => item.id,
                ),
                acceptance: ['保留条件 C，提交明确且可检查的贡献。'],
                facts: [],
                obligations: [],
                artifactHashes: [],
              },
              dependencies: [],
            };
          } else if (!writer.candidateArtifactHash || !critic.candidateArtifactHash)
            action = {
              kind: 'wait',
              scopeIds: ['writer', 'critic'],
              mode: 'all',
              afterSequence: packet.cluster.mailbox.throughSequence,
            };
          else if (!inspectedScopes.has('writer') || !inspectedScopes.has('critic')) {
            const scopeId = !inspectedScopes.has('writer') ? 'writer' : 'critic';
            inspectedScopes.add(scopeId);
            action = {
              kind: 'status',
              scopeIds: [scopeId],
              offsetBytes: 0,
              maxBytes: 8192,
            };
          } else if (!writer.resolution || !critic.resolution) {
            const scopeId = !writer.resolution ? 'writer' : 'critic';
            const scope = packet.cluster.scopes.find((item: { id: string }) => item.id === scopeId);
            action = {
              kind: 'merge',
              scopeId,
              candidateArtifactHash: scope.candidateArtifactHash,
              disposition: 'INCLUDE',
              reason: '阅读贡献后明确纳入集成；最终验证与人工审查仍独立。',
            };
            if (scopeId === 'writer') {
              rootMergeHeld = true;
              await mergeGate;
            }
          }
          return response(
            'openai',
            body.model,
            action
              ? proposal('cluster', '按冻结范围推进并等待受控工作包。', { cluster: action })
              : proposal(
                  'candidate',
                  '## 集成结论\n\n条件 C 保留，两个贡献已纳入。\n\n|角色|结果|\n|---|---|\n|实现|工作副本已修改|\n|审阅|条件 C 已保留|\n\n$$x^2 \\ge 0$$\n\n<script>window.__ultraInjected=true</script>\n\n本结果仍需独立修改审查与用户验收。',
                ),
          );
        } catch (error) {
          httpErrors.push(error instanceof Error ? error.message : String(error));
          throw error;
        }
      },
      modelRequestTimeoutMs: 60000,
    });
    let resources = (await service.handle(
      'desktop.listModelResources',
      {},
    )) as ModelResourceCatalog;
    for (const [id, provider, model, role] of [
      ['primary', 'openai', 'offline-primary', 'COMMANDER'],
      ['writer', 'openai', 'offline-writer', 'LARGE_EXECUTOR'],
      ['critic', 'anthropic', 'offline-critic', 'SMALL_EXECUTOR'],
    ] as const) {
      await service.handle('desktop.saveApiConnection', {
        id,
        label: id,
        provider,
        endpoint: provider === 'openai' ? 'https://api.openai.com/v1' : 'https://api.anthropic.com',
        apiKey: 'OFFLINE-FAKE-' + id,
      });
      await service.handle('desktop.saveModelEntry', {
        id: id + '-model',
        apiConnectionId: id,
        model,
        label: id,
        maxOutputTokens: 1000,
      });
      resources = (await service.handle('desktop.saveRolePool', {
        role,
        expectedRevision: resources.pools.find((pool) => pool.role === role)!.revision,
        members: [{ modelEntryId: id + '-model' }],
        defaultModelEntryId: id + '-model',
      })) as ModelResourceCatalog;
    }
    await service.handle('desktop.saveResourcePreferences', {
      expectedRevision: resources.preferences.revision,
      strategy: 'ULTRA',
      autoReasoning: false,
      workspaceEdits: true,
      approvalMode: 'ASK',
      limits: { maxCalls: 100, maxSteps: 20, maxActive: 3, maxScopes: 8, maxTurnsPerScope: 4 },
    });
    const snapshot = (await service.handle('desktop.importProjectSnapshot', {
      rootPath: source,
    })) as { id: string };
    const project = (await service.handle('desktop.createNavigationProject', {
      id: 'ultra-project',
      name: 'Ultra集群验收',
      roots: [
        { id: 'primary', path: source, label: '主要源码', snapshotId: snapshot.id },
        { id: 'external', path: join(directory, 'unimported-reference'), label: '仅组织引用' },
      ],
      primaryRootId: 'primary',
    })) as NavigationProject;
    const identity = {
      protocolVersion: 1 as const,
      instanceId: randomUUID(),
      dataDirHash: dataDirectoryHash(dataDir),
      ownerEpoch: (await kernel.info()).ownerEpoch,
    };
    const auth = new PipeAuthenticator(key, identity, async (method, params, mutationId) => {
      if (method === 'ping')
        return { ...identity, eventCursor: await kernel!.request('event.cursor') };
      if (method === 'shutdown') {
        await service!.stopActive();
        shutdownRequested = true;
        return true;
      }
      if (!method.startsWith('desktop.')) throw new Error('UNKNOWN_DESKTOP_METHOD');
      return service!.handle(method, params, mutationId);
    });
    const pipeName = `horae-${identity.dataDirHash.slice(0, 24)}-${identity.instanceId}`;
    server = await NativePipeServer.open({
      name: pipeName,
      onRequest: (bytes) => auth.handle(bytes),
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
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        ),
        HORAE_E2E: '1',
        HORAE_DATA_DIR: dataDir,
        HORAE_ELECTRON_USER_DATA: join(directory, 'chromium'),
        HORAE_NODE_PATH: process.execPath,
      },
    });
    const launched = application;
    processExited = electronProcessExit(launched);
    const page = await application.firstWindow();
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    const capture = async (name: string, archive = false) => {
      await application!.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        window.webContents.invalidate();
        await window.capturePage(undefined, { stayHidden: true });
      });
      await page.evaluate(async () => {
        for (const animation of document.getAnimations()) {
          if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
          else animation.pause();
        }
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      });
      const png = await application!.evaluate(async ({ BrowserWindow }) =>
        (await BrowserWindow.getAllWindows()[0]!.capturePage(undefined, { stayHidden: true }))
          .toPNG()
          .toString('base64'),
      );
      const evidence = resolve(
        process.env.HORAE_E2E_EVIDENCE_ROOT ?? test.info().outputPath('evidence'),
        'ultra',
      );
      mkdirSync(evidence, { recursive: true });
      writeFileSync(
        join(evidence, name + (archive ? '' : '-runtime') + '.png'),
        Buffer.from(png, 'base64'),
      );
    };
    await page.getByRole('button', { name: project.name, exact: true }).click();
    await page.getByLabel('任务目标', { exact: true }).fill(goal);
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /目标与硬约束/ }).click();
    await page
      .getByLabel('硬约束（每行一条）', { exact: true })
      .fill('保留条件 C；原目录不能被修改。');
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect
      .poll(() => ({ workers: writerCalls + criticCalls, providerErrors: httpErrors }), {
        timeout: 90000,
      })
      .toEqual({ workers: 2, providerErrors: [] })
      .catch(async (error: unknown) => {
        const backend = await page.evaluate(async () => {
          const nav = await window.horae.listNavigation({ includeArchived: true });
          const taskId = nav.conversations[0]?.taskId;
          if (!taskId) return { taskId: null };
          const [task, cluster] = await Promise.all([
            window.horae.getUserTask({ taskId }),
            window.horae.getUserCluster({ taskId }),
          ]);
          return {
            taskId,
            run: task?.run,
            scopes: cluster.scopes.map(({ id, state, resolution }) => ({ id, state, resolution })),
          };
        });
        throw new Error(JSON.stringify({ rootCalls, writerCalls, criticCalls, backend }), {
          cause: error,
        });
      });
    expect(maxWorkers).toBe(2);
    await expect.poll(() => rootCalls).toBe(3);
    const nav = await page.evaluate(() => window.horae.listNavigation({ includeArchived: true }));
    expect(nav.conversations).toHaveLength(1);
    expect(nav.conversations[0]).toMatchObject({
      projectId: project.id,
      presetId: null,
      presetRevision: null,
    });
    const taskId = nav.conversations[0]!.taskId;
    const state = () => page.evaluate((id) => window.horae.getUserTask({ taskId: id }), taskId);
    const agents = () => page.evaluate((id) => window.horae.getUserCluster({ taskId: id }), taskId);
    const proposals = page.locator('details').filter({
      has: page.locator('summary').getByText('按冻结范围推进并等待受控工作包。', { exact: true }),
    });
    await expect(proposals).toHaveCount(3);
    for (const [index, detail] of [
      '在src中实现一个最小局部改动。',
      '检查条件C与边界反例。',
      'writer、critic',
    ].entries()) {
      const proposal = proposals.nth(index);
      await proposal.locator('summary').click();
      await expect(proposal.getByText(detail, { exact: true })).toBeVisible();
    }
    const followup = page.getByLabel('后续补充消息', { exact: true });
    await followup.fill('输入法正在组合的后续补充');
    const composing = await followup.evaluate((element) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(composing).toBe(false);
    expect(
      (await page.evaluate((id) => window.horae.getUserInbox({ taskId: id }), taskId)).total,
    ).toBe(0);
    expect(
      await page.evaluate(
        (id) => localStorage.getItem('horae.pending-submission.v1:' + id),
        taskId,
      ),
    ).toBeNull();
    await expect(followup).toHaveValue('输入法正在组合的后续补充');
    await followup.fill('');
    await page.getByRole('button', { name: '模型与协作模式', exact: true }).click();
    await expect(page.getByRole('menuitemradio', { name: /单执行者/ })).toHaveCount(0);
    await page.getByRole('menuitemradio', { name: /Ultra/ }).click();
    const frozenModePanel = page.getByRole('complementary', { name: 'Agent 集群', exact: true });
    await expect(frozenModePanel).toBeVisible();
    expect((await agents()).activeCalls).toBe(2);
    expect(rootCalls).toBe(3);
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await page.getByRole('button', { name: '切换摘要面板', exact: true }).click();
    const taskOverview = page.getByRole('complementary', { name: '侧栏摘要', exact: true });
    const agentSummary = taskOverview.getByRole('button', { name: '打开子智能体', exact: true });
    await expect(agentSummary).toHaveText('2 已开启');
    await agentSummary.click();
    const openAgents = page.getByRole('region', { name: '已开启', exact: true });
    await expect(openAgents.getByRole('heading', { name: '已开启 · 2' })).toBeVisible();
    await expect(openAgents.getByRole('button')).toHaveCount(2);
    await openTaskPanel(page, 'Agent 集群');
    const panel = page.getByRole('complementary', { name: 'Agent 集群', exact: true });
    await expect(panel.locator('.ultra-work-node')).toHaveCount(2);
    await panel.locator('.ultra-work-node').filter({ hasText: '在src中实现' }).click();
    await expect(panel).toContainText('offline-writer');
    await panel.locator('.ultra-work-node').filter({ hasText: '检查条件C' }).click();
    await expect(panel).toContainText('offline-critic');
    expect((await agents()).activeCalls).toBe(2);
    await capture('ultra-agents-running');
    await panel.getByRole('button', { name: '展开工作面板', exact: true }).click();
    await expect(followup).toBeVisible();
    await expect(page.getByRole('button', { name: '停止当前执行', exact: true })).toBeVisible();
    await capture('ultra-expanded-with-stop-video2');
    await page.keyboard.press('Escape');
    await expect(panel.getByRole('button', { name: '展开工作面板', exact: true })).toBeVisible();
    const scope = panel.locator('.agent-scope').filter({ hasText: '小模型执行者' });
    await scope.getByRole('button', { name: '消息', exact: true }).click();
    await panel.getByLabel('Agent 消息', { exact: true }).fill('继续检查边界条件 C');
    await panel.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect
      .poll(async () => JSON.stringify((await agents()).messages))
      .toContain('继续检查边界条件 C');
    /*
     * This scenario exercises approval for a retained read-only permission pair.
     * The current asking mode permits in-boundary edits, so seed the supported
     * legacy pair through its public API before releasing the held worker.
     */
    await page.evaluate(async (id) => {
      const permission = await window.horae.getPermissionState({ taskId: id });
      await window.horae.setPermission({
        taskId: id,
        expectedRevision: permission.revision,
        sandbox: 'read-only',
        approval: 'ask',
      });
    }, taskId);
    await page.getByRole('button', { name: '请求批准', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /^请求批准/ }).click();
    await expect(page.getByRole('button', { name: '请求批准', exact: true })).toBeVisible();
    releaseInitial();
    const pending = page.getByRole('region', { name: '待批准操作', exact: true });
    await expect(pending).toContainText('src/approved.ts');
    await pending.locator('summary').filter({ hasText: 'src/approved.ts' }).click();
    const proposed = pending.getByRole('region', { name: '待写入差异', exact: true });
    await expect(proposed.locator('.diff-add code')).toContainText('export const approved = true;');
    await pending.locator('summary').filter({ hasText: '拒绝理由' }).click();
    await expect(pending.getByRole('textbox', { name: '拒绝理由' })).toBeEditable();
    await expect.poll(() => criticCalls, { timeout: 30000 }).toBe(2);
    expect(messageApplied).toBe(true);
    expect(writerCalls).toBe(1);
    const before = await state();
    expect(before!.workspace!.sequence).toBe(0);
    expect(existsSync(join(source, 'src', 'approved.ts'))).toBe(false);
    const rootRunId = before!.run!.id;
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    await capture('ultra-write-approval');
    await page.getByRole('button', { name: '请求批准', exact: true }).click();
    await expect(page.getByRole('menuitemradio', { name: /^请求批准/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await capture('ultra-approval-menu');
    await page.keyboard.press('Escape');
    await pending.getByRole('button', { name: '允许这次操作', exact: true }).click();
    await expect.poll(() => writerCalls, { timeout: 30000 }).toBe(2);
    await expect
      .poll(
        () => ({
          held: rootMergeHeld,
          inspected: [...inspectedScopes].sort(),
          providerErrors: httpErrors,
        }),
        { timeout: 30000 },
      )
      .toEqual({ held: true, inspected: ['critic', 'writer'], providerErrors: [] });
    // A private scope edit must stay private until the root explicitly includes it.
    expect(existsSync(join(source, 'src', 'approved.ts'))).toBe(false);
    expect((await state())!.workspace!.sequence).toBe(0);
    releaseMerge();
    await expect
      .poll(async () => ({ reason: (await state())?.run?.reason, providerErrors: httpErrors }), {
        timeout: 30000,
      })
      .toEqual({ reason: 'DELIVERED', providerErrors: [] });
    const selected = await selectDeliveredCandidate(service, taskId);
    const result = (await state())!;
    expect(result.state.candidate).toEqual(selected.state.candidate);
    expect(result.reviews).toHaveLength(0);
    expect(result.run!.id).toBe(rootRunId);
    expect(result.view.budget.limit).toBe(100);
    expect(result.runtime?.binding.architecture).toBe('ULTRA');
    expect(result.view.budget.unknown).toBe(0);
    expect(result.view.budget.spent).toBeGreaterThan(0);
    expect(result.view.evidence).toHaveLength(0);
    expect(readFileSync(join(source, 'src', 'approved.ts'), 'utf8')).toBe(
      'export const approved = true;\n',
    );
    expect(readFileSync(join(source, 'src', 'base.ts'), 'utf8')).toBe('export const base = 1;\n');
    const importedFiles = await page.evaluate(
      (scope) => window.horae.queryProjectFileNames({ scope, limit: 50 }),
      {
        kind: 'task' as const,
        taskId,
        snapshotId: result.projectSnapshot!.id,
        manifestHash: result.projectSnapshot!.manifestHash,
      },
    );
    expect(importedFiles.items.map((item) => item.path)).toEqual(['src/base.ts']);
    expect(importedFiles.total).toBe(1);
    expect(httpErrors).toEqual([]);
    expect(
      (await agents()).scopes.every((item) => item.resolution?.disposition === 'INCLUDE'),
    ).toBe(true);
    await expect(page.locator('.chat-content table')).toHaveCount(1);
    await expect(page.locator('.chat-content math')).toHaveCount(1);
    expect(
      await page.evaluate(
        () => (window as unknown as { __ultraInjected?: boolean }).__ultraInjected,
      ),
    ).toBeUndefined();
    await page.getByRole('button', { name: '请求批准', exact: true }).click();
    const permissionMenu = page.getByRole('menu', { name: '权限与审批', exact: true });
    await expect(permissionMenu.getByRole('menuitemradio', { name: /^请求批准/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(
      permissionMenu.getByRole('menuitemradio', { name: /^完全访问权限/ }),
    ).toBeEnabled();
    expect(
      await page.evaluate((id) => window.horae.getPermissionState({ taskId: id }), taskId),
    ).toMatchObject({
      preset: 'ask',
      enforcement: 'partial',
      sandbox: 'read-only',
      approval: 'ask',
    });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '确认完成此版本', exact: true })).toHaveCount(0);
    await openTaskPanel(page, '证据与验收');
    const evidence = page.getByRole('complementary', { name: '证据与验收', exact: true });
    await evidence.getByRole('button', { name: '查看当前答复 ↗', exact: true }).click();
    const candidateReader = page.getByRole('complementary', {
      name: '保存的公开内容',
      exact: true,
    });
    await expect(candidateReader).toContainText('条件 C 保留');
    await capture('ultra-candidate', true);
    await candidateReader
      .getByRole('button', { name: '关闭标签 保存的公开内容', exact: true })
      .click();
    await expect(candidateReader).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '证据与验收', exact: true })).toBeFocused();
    await expect(followup).toBeEditable();
    await openTaskPanel(page, '文件与修改');
    await page.getByRole('button', { name: /查看修改与原件/ }).click();
    const approveWorkspace = page.getByRole('button', { name: '批准此工作副本版本', exact: true });
    await expect(approveWorkspace).toBeDisabled();
    await page
      .getByRole('button', { name: '比较工作副本文件 src/approved.ts', exact: true })
      .click();
    const comparison = page.getByRole('complementary', { name: 'src/approved.ts', exact: true });
    const showChanges = comparison.getByRole('button', { name: '显示更改', exact: true });
    await expect(showChanges).toHaveAttribute('aria-pressed', 'true');
    await expect(comparison.getByRole('button', { name: '切换文档源码', exact: true })).toHaveCount(
      0,
    );
    await expect(comparison.locator('.document-diff .diff-add code')).toHaveText(
      'export const approved = true;',
    );
    await expect(comparison.locator('.document-diff .diff-add .diff-line-marker')).toHaveText('+');
    await expect(comparison.locator('.document-diff .diff-remove')).toHaveCount(0);
    await capture('ultra-approved-ts-changes', true);
    await showChanges.click();
    await expect(showChanges).toHaveAttribute('aria-pressed', 'false');
    await expect(
      comparison.getByRole('region', { name: '文档原文内容', exact: true }).locator('pre'),
    ).toHaveText('export const approved = true;\n');
    await capture('ultra-approved-ts-source', true);
    await page.keyboard.press('Escape');
    await expect(comparison).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '比较工作副本文件 src/approved.ts', exact: true }),
    ).toBeFocused();
    await expect(approveWorkspace).toBeEnabled();
    expect((await state())!.workspace!.review).toBeNull();
    expect((await state())!.view.task.status).not.toBe('ACCEPTED');
    await expect(page.getByRole('button', { name: '退回继续改进', exact: true })).toBeEnabled();
    await approveWorkspace.click();
    await expect(page.getByText('当前版本已批准', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    const reviewed = (await state())!;
    expect(reviewed.workspace!.review).toMatchObject({
      taskId,
      workspaceId: result.workspace!.id,
      revisionHash: result.workspace!.revisionHash,
      decision: 'APPROVE',
      inputVersion: result.view.task.inputVersion,
      contractVersion: result.view.task.contractVersion,
      authorizationVersion: result.view.task.authorizationVersion,
      assurance: 'human-review-not-executed',
    });
    // Reviewing a working copy does not authorize the retired task-acceptance operation.
    await expect(
      service.handle('desktop.reviewUserTask', {
        taskId,
        expectedRevision: reviewed.view.task.revision,
        turnId: result.state.candidate!.turnId,
        artifactHash: result.state.candidate!.artifactHash,
        decision: 'APPROVE',
      }),
    ).rejects.toThrow('UNKNOWN_DESKTOP_METHOD');
    const final = await state();
    expect(final!.view.task).toMatchObject({
      status: 'READY',
      revision: reviewed.view.task.revision,
      stopReason: null,
    });
    expect(final!.view.evidence).toHaveLength(0);
    expect(final!.reviews).toHaveLength(0);
    expect(final!.state.candidate).toEqual(result.state.candidate);
    expect(final!.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED', id: rootRunId });
    expect(final!.workspace!.review).toEqual(reviewed.workspace!.review);
    const approvalHistory = await page.evaluate(
      (id) => window.horae.getUserApprovals({ taskId: id }),
      taskId,
    );
    expect(approvalHistory.requests[0]?.status).toBe('RELEASED');
    const finalCluster = await agents();
    expect(finalCluster.hasMore).toBe(false);
    const rootOperations = final!.view.operations;
    expect(rootOperations).toHaveLength(rootCalls);
    const rootSpent = rootOperations.reduce(
      (sum, operation) => sum + (operation.actualCost ?? 0),
      0,
    );
    const workerLedger = finalCluster.scopes.map((scope) => {
      const admitted = finalCluster.messages
        .filter((message) => message.type === 'TURN_ADMITTED' && message.to === scope.id)
        .map((message) => JSON.parse(message.message) as { operationId: string });
      return {
        scopeId: scope.id,
        operationIds: admitted.map((item) => item.operationId),
        spent: scope.usage!.spent,
      };
    });
    expect(workerLedger.find((scope) => scope.scopeId === 'writer')?.spent).toBe(writerCalls);
    expect(workerLedger.find((scope) => scope.scopeId === 'critic')?.spent).toBe(criticCalls);
    expect(workerLedger.every((scope) => scope.operationIds.length === 2)).toBe(true);
    const allOperationIds = [
      ...rootOperations.map((operation) => operation.id),
      ...workerLedger.flatMap((scope) => scope.operationIds),
    ];
    expect(new Set(allOperationIds).size).toBe(allOperationIds.length);
    const workerSpent = workerLedger.reduce((sum, scope) => sum + scope.spent, 0);
    expect(workerSpent).toBe(4);
    expect(final!.view.budget.spent).toBe(rootSpent + workerSpent);
    writeFileSync(
      test.info().outputPath('runtime-part1-ultra-budget-reconciliation.json'),
      JSON.stringify(
        {
          taskId,
          assurance: 'offline-sdk-fixture-call-counts',
          budget: final!.view.budget,
          rootOperations: rootOperations.map((operation) => ({
            id: operation.id,
            cost: operation.actualCost,
          })),
          rootSpent,
          workerLedger,
          workerSpent,
          total: rootSpent + workerSpent,
        },
        null,
        2,
      ),
    );
    expect(rootCalls).toBeGreaterThanOrEqual(8);
    expect(writerCalls).toBe(2);
    expect(criticCalls).toBe(2);
    await expect(page.getByRole('region', { name: '候选结果决定', exact: true })).toHaveCount(0);
    await expect(followup).toBeVisible();
    await capture('ultra-workspace-approved');
    const closed = application.waitForEvent('close');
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
  } finally {
    releaseInitial?.();
    releaseMerge?.();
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
      !basename(directory).startsWith('horae-ultra-desktop-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    await processExited;
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
