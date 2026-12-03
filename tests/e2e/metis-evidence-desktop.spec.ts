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
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';
import type { TaskView } from '../../packages/kernel/src/index.js';
import type { UserTaskView } from '../../packages/contracts/src/user-task.js';
import type { ProjectSnapshotSummary } from '../../packages/contracts/src/project.js';
import {
  RESEARCH_UNKNOWN_COVERAGE,
  type ResearchDraft,
  type UserResearchView,
} from '../../packages/contracts/src/research.js';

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

function proposal(kind: 'tool' | 'candidate', message: string, extra: object) {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
    ...extra,
  };
}
function reply(value: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'metis-offline',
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
}
const ref = (view: UserResearchView) => ({
  id: view.dossier!.id,
  revision: view.dossier!.revision,
  artifactHash: view.dossier!.artifactHash,
});

test('Metis persists real read evidence, shows limited check coverage and requires a current explicit human acknowledgment', async () => {
  test.setTimeout(240000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-metis-evidence-')),
    dataDir = join(directory, 'runtime'),
    sourceRoot = join(directory, 'observations'),
    key = randomBytes(32);
  mkdirSync(sourceRoot);
  writeFileSync(
    join(sourceRoot, 'observations.json'),
    JSON.stringify({
      version: 1,
      kind: 'paired-observations',
      rows: [
        { id: 'a', baseline: 3, candidate: 2 },
        { id: 'b', baseline: 5, candidate: 2 },
      ],
    }),
  );
  const evidence = evidenceDirectory('metis-evidence');
  let kernel: KernelClient | undefined,
    service: DesktopService | undefined,
    server: NativePipeServer | undefined,
    application: ElectronApplication | undefined;
  let taskId = '',
    calls = 0,
    shutdownRequested = false;
  let snapshot: ProjectSnapshotSummary;
  const state = () => service!.handle('desktop.userTask', { taskId }) as Promise<UserTaskView>;
  const research = () =>
    service!.handle('desktop.getUserResearch', { taskId }) as Promise<UserResearchView>;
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
      modelFetch: async (_url, init) => {
        calls++;
        expect(calls).toBeLessThanOrEqual(6);
        const prompt = JSON.parse(String(init?.body)).input as string;
        const packet = JSON.parse(
          prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
        );
        expect(packet.researchAccess).toMatchObject({ taskId, policyRevision: 1 });
        const tool = (name: string, args: object) =>
          reply(
            proposal('tool', `科研记录步骤 ${calls}：${name}`, { tool: { name, arguments: args } }),
          );
        if (calls === 1)
          return tool('project.read', {
            path: 'observations.json',
            offsetBytes: 0,
            maxBytes: 16384,
          });
        if (calls === 2) {
          const current = await state(),
            read = current.toolRequests.find((item) => item.call.name === 'project.read')!;
          expect(read.state).toBe('SUCCEEDED');
          const manifest = JSON.parse(
            (await kernel!.request<{ content: string }>('artifact.read', snapshot.manifestHash))
              .content,
          );
          const entry = manifest.entries.find(
            (item: { path: string }) => item.path === 'observations.json',
          );
          const draft: ResearchDraft = {
            title: '配对样本的有限证据',
            claims: [
              {
                id: 'sample',
                revision: 1,
                text: '冻结样本中的平均配对差为 −2。',
                type: 'DATA_OBSERVATION',
                scope: '仅限用户提供的两条观察，不作总体外推。',
                assumptions: ['数据真实性与采集过程尚未验证。'],
                dependsOn: [],
                required: true,
              },
            ],
            sources: [
              {
                id: 'sample-data',
                kind: 'PROJECT',
                toolRequestId: read.id,
                toolReceiptArtifactHash: read.receiptArtifactHash!,
                toolResultArtifactHash: read.resultArtifactHash!,
                artifactHash: entry.artifactHash,
                offsetBytes: 0,
                bytesLength: entry.size,
                project: {
                  snapshotId: snapshot.id,
                  manifestHash: snapshot.manifestHash,
                  path: entry.path,
                },
              },
            ],
            analyses: [
              {
                id: 'paired',
                kind: 'paired-metrics-v1',
                dataSourceId: 'sample-data',
                protocol: { metric: 'MEAN_PAIRED_DIFFERENCE', missing: 'REJECT' },
                reported: { n: 2, baselineMean: 4, candidateMean: 2, meanDifference: -2 },
              },
            ],
            links: [
              {
                id: 'sample-metric',
                claimId: 'sample',
                evidence: { kind: 'ANALYSIS', analysisId: 'paired' },
                relation: 'SUPPORTS',
                rationale: '这只登记冻结数据与样本计算之间的解释关系。',
              },
            ],
            unresolved: [
              {
                id: 'external-data',
                text: '数据真实性、研究设计与推广条件需要独立调查。',
                required: false,
              },
            ],
          };
          return tool('research.propose', {
            expectedPolicyRevision: 1,
            dossierId: 'native-dossier',
            expectedDossierRevision: 0,
            draft,
          });
        }
        if (calls === 3)
          return tool('research.patch', {
            expectedPolicyRevision: 1,
            dossierId: 'native-dossier',
            expectedDossierRevision: 1,
            patch: { title: '配对样本分析 · 明确保留研究边界' },
          });
        if (calls === 4) return tool('research.read', { section: 'claims', limit: 8, offset: 0 });
        if (calls === 5)
          return tool('research.check', {
            expectedPolicyRevision: 1,
            dossier: ref(await research()),
          });
        return reply(
          proposal(
            'candidate',
            '## 样本分析\n\n两条冻结观察的平均配对差为 **−2**。来源完整性与数值重算只提供有限检查；数据真实性、研究设计、外推、证明及根目标覆盖仍需人工判断。',
            { researchDossierRef: ref(await research()) },
          ),
        );
      },
    });
    await service.handle('desktop.saveConnection', {
      id: 'metis',
      label: 'Metis offline SDK fixture',
      provider: 'openai',
      model: 'metis-offline',
      apiKey: 'OFFLINE-NO-PAID-REQUEST',
    });
    snapshot = (await service.handle('desktop.importProjectSnapshot', {
      rootPath: sourceRoot,
    })) as ProjectSnapshotSummary;
    const zero = { numerator: 0, denominator: 1 };
    const created = (await seedHistoricalTask(kernel!, {
      mode: 'research',
      title: 'Metis 科研证据链验收',
      goal: '读取冻结配对数据，保存可追溯的有限计算证据并保留未验证研究范围。',
      connectionId: 'metis',
      connectionRevision: 1,
      projectSnapshotId: snapshot.id,
      budgetMicroUsd: 10000,
      maxOutputTokens: 2000,
      priceProfile: {
        id: 'offline-price',
        revision: 1,
        provider: 'openai',
        model: 'metis-offline',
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
          reference: 'Offline official SDK fixture; no paid model call',
        },
      },
    })) as TaskView;
    taskId = created.task.id;
    const identity = {
      protocolVersion: 1,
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
        ...process.env,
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
    await page.locator('.conversation-name').filter({ hasText: 'Metis 科研证据链验收' }).click();
    const openEvidence = async () => {
      await openTaskPanel(page, '证据与验收');
    };
    const closePanel = () =>
      page.getByRole('button', { name: '关闭工作面板', exact: true }).click();
    const panel = page.getByRole('complementary', { name: '证据与验收', exact: true });
    const researchUi = panel.getByRole('region', { name: '科研证据', exact: true });
    await openEvidence();
    expect((await research()).policy).toBeNull();
    expect(calls).toBe(0);
    await researchUi
      .getByRole('checkbox', { name: '我选择为当前任务启用科研证据契约。', exact: true })
      .check();
    await researchUi.getByRole('button', { name: '启用科研证据契约', exact: true }).click();
    await expect(researchUi).toContainText('契约 v1');
    expect(calls).toBe(0);
    await closePanel();
    await page.getByRole('button', { name: '继续任务', exact: true }).click();
    await expect
      .poll(async () => (await state()).run?.reason, { timeout: 30000 })
      .toBe('DELIVERED');
    await service.drain();
    expect(calls).toBe(6);
    const delivered = await state();
    const retained = delivered.candidatePortfolio!.candidates.find(
      (item) => item.candidate.scopeId === null,
    )!.candidate;
    // Human-review coverage is opt-in: select the actual delivered version through its authority.
    await service.handle('desktop.selectCandidate', {
      taskId,
      expectedRevision: delivered.view.task.revision,
      candidateId: retained.id,
      artifactHash: retained.artifactHash,
      reason:
        'Explicit offline human-review fixture selection of the delivered research candidate.',
    });
    const afterModel = await state();
    expect(afterModel.state.candidate).toMatchObject({
      turnId: retained.turnId,
      artifactHash: retained.artifactHash,
    });
    expect(afterModel.view.budget).toMatchObject({ spent: 60, reserved: 0, unknown: 0 });
    expect(afterModel.toolBudget.callsAllocated).toBe(5);
    const initialResearch = await research();
    expect(
      initialResearch.check?.deliveryEligible,
      JSON.stringify(initialResearch.check, null, 2),
    ).toBe(true);
    const accept = page.getByRole('button', { name: '确认完成此版本', exact: true });
    await expect(accept).toBeDisabled();
    await page
      .getByRole('region', { name: '候选结果决定', exact: true })
      .getByRole('button', { name: '查看候选', exact: true })
      .click();
    const reader = page.getByRole('complementary', { name: '保存的公开内容', exact: true });
    await expect(reader).toContainText('平均配对差');
    await closePanel();
    await expect(accept).toBeDisabled();
    await openEvidence();
    await expect(researchUi).toContainText('SOURCE_INTEGRITY');
    await expect(researchUi).toContainText('指标重算');
    await expect(researchUi.locator('.research-unchecked li')).toHaveCount(6);
    await researchUi.getByRole('button', { name: '查看证据包原件', exact: true }).click();
    await expect(reader).toContainText('native-dossier');
    await page.getByRole('button', { name: '关闭标签 保存的公开内容', exact: true }).click();
    await expect(researchUi).toBeVisible();
    const acknowledgement = researchUi.getByRole('checkbox', {
      name: /我已阅读当前证据包与检查回执/,
    });
    await acknowledgement.check();
    await expect(accept).toBeEnabled();
    await closePanel();
    await openEvidence();
    await expect(acknowledgement).toBeChecked();
    await capture('limited-coverage');
    const geometry = await page.evaluate(() => ({
      composer: document.querySelector('.chat-composer')!.getBoundingClientRect().height,
      researchInComposer: !!document.querySelector('.chat-composer .research-evidence'),
      dock: document.querySelector('.dock-panel')?.getBoundingClientRect().width,
    }));
    expect(geometry.researchInComposer).toBe(false);
    expect(geometry.composer).toBeLessThan(220);

    await researchUi
      .locator('summary')
      .filter({ hasText: /^编辑与提交草稿$/ })
      .click();
    const title = researchUi.getByLabel('证据包标题', { exact: true });
    await title.fill('本机未提交的研究说明');
    await closePanel();
    await openEvidence();
    await expect(title).toBeVisible();
    await expect(title).toHaveValue('本机未提交的研究说明');
    await researchUi
      .locator('summary')
      .filter({ hasText: /^从真实读取记录选择来源$/ })
      .click();
    await expect(researchUi).toContainText('完整文件已读取');
    await expect(researchUi).toContainText('observations.json');
    await researchUi
      .locator('summary')
      .filter({ hasText: /^高级 JSON/ })
      .click();
    await researchUi.getByRole('button', { name: '载入当前草稿到 JSON', exact: true }).click();
    const json = researchUi.getByLabel('科研证据草稿 JSON', { exact: true });
    await expect(
      researchUi.getByRole('textbox', { name: '科研证据草稿 JSON', exact: true }),
    ).toHaveCount(1);
    await expect(json).toHaveCount(1);
    const wrong = JSON.parse(await json.inputValue()) as ResearchDraft;
    wrong.analyses[0]!.reported.meanDifference = 999;
    await json.fill(JSON.stringify(wrong, null, 2));
    await researchUi
      .getByRole('button', { name: '校验并应用 JSON 到本机草稿', exact: true })
      .click();
    await researchUi.getByRole('button', { name: '提交为新证据包版本', exact: true }).click();
    await expect.poll(async () => (await research()).dossier?.revision).toBe(3);
    await expect(acknowledgement).not.toBeChecked();
    await expect(accept).toBeDisabled();
    await researchUi.getByRole('button', { name: '检查当前证据包', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await research()).check?.items.find((item) => item.kind === 'NUMERIC_RECOMPUTATION')
            ?.status,
      )
      .toBe('FAIL');
    await expect(acknowledgement).toBeDisabled();
    await expect(accept).toBeDisabled();
    await capture('failed-metric-no-waiver');
    const failed = await research(),
      candidate = (await state()).state.candidate!;
    await expect(
      service.handle('desktop.reviewUserTask', {
        taskId,
        expectedRevision: (await state()).view.task.revision,
        turnId: candidate.turnId,
        artifactHash: candidate.artifactHash,
        decision: 'APPROVE',
        researchAcknowledgment: {
          policyRevision: failed.policy!.revision,
          dossier: ref(failed),
          checkId: failed.check!.id,
          acknowledgedUnknownCoverage: [...RESEARCH_UNKNOWN_COVERAGE],
          acknowledgedUnresolvedIds: ['external-data'],
          acknowledgedHypothesisIds: [],
        },
      }),
    ).rejects.toMatchObject({ code: 'RESEARCH_EVIDENCE_REQUIRED' });

    await researchUi
      .locator('summary')
      .filter({ hasText: /^编辑与提交草稿$/ })
      .click();
    const advanced = researchUi.locator('summary').filter({ hasText: /^高级 JSON/ });
    if ((await advanced.locator('..').getAttribute('open')) === null) await advanced.click();
    await researchUi.getByRole('button', { name: '载入当前草稿到 JSON', exact: true }).click();
    const corrected = JSON.parse(await json.inputValue()) as ResearchDraft;
    corrected.analyses[0]!.reported.meanDifference = -2;
    corrected.title = '配对样本分析 · 修正计算记录并保留未知范围';
    await json.fill(JSON.stringify(corrected, null, 2));
    await researchUi
      .getByRole('button', { name: '校验并应用 JSON 到本机草稿', exact: true })
      .click();
    await researchUi.getByRole('button', { name: '提交为新证据包版本', exact: true }).click();
    await expect.poll(async () => (await research()).dossier?.revision).toBe(4);
    await researchUi.getByRole('button', { name: '检查当前证据包', exact: true }).click();
    await expect(acknowledgement).toBeEnabled();
    await acknowledgement.check();
    await expect(accept).toBeEnabled();
    await capture('ready-for-human-review');
    await accept.click();
    await expect.poll(async () => (await state()).view.task.status).toBe('ACCEPTED');
    const final = await state();
    expect(final.reviews.at(-1)?.researchDelivery).toMatchObject({
      dossier: ref(await research()),
      unknownCoverage: RESEARCH_UNKNOWN_COVERAGE,
      assurance: 'human-reviewed-delivery-with-limited-check-coverage',
    });
    expect(final.view.budget).toEqual(afterModel.view.budget);
    expect(final.toolBudget).toEqual(afterModel.toolBudget);
    expect(calls).toBe(6);
    await expect(researchUi).toContainText('已由你接受 v4 · 检查范围有限');
    await expect(acknowledgement).toHaveCount(0);
    await expect(researchUi).not.toContainText('当前包、检查与候选尚未满足交付绑定条件');
    await researchUi
      .locator('summary')
      .filter({ hasText: /^人工接收回执与核验用量$/ })
      .click();
    const acceptedReceipt = final.reviews.at(-1)!;
    expect(acceptedReceipt.researchDelivery!.verificationUsage.scannedBytes).toBeGreaterThan(0);
    expect(acceptedReceipt.researchDelivery!.verificationUsage.scannedBytes).toBeLessThanOrEqual(
      8 * 1024 * 1024,
    );
    expect(acceptedReceipt.researchDelivery!.verificationUsage.physicalReads).toBeLessThanOrEqual(
      128,
    );
    await expect(researchUi).toContainText(acceptedReceipt.id);
    await expect(researchUi).toContainText(
      `${acceptedReceipt.researchDelivery!.verificationUsage.scannedBytes.toLocaleString()} 字节`,
    );
    await capture('accepted-with-limits');
    await test.step('reopen the saved read after the source changes, then revoke access', async () => {
      await closePanel();
      const read = final.toolRequests.find((item) => item.call.name === 'project.read')!;
      const expected = (JSON.parse(read.excerpt!) as { payload: { text: string } }).payload.text;
      writeFileSync(join(sourceRoot, 'observations.json'), '{"version":2,"rows":[]}');
      const activity = page.locator(
        '.chat-main [data-activity-turn-id="' + read.sourceTurnId + '"]',
      );
      await activity.locator(':scope > summary').click();
      const trigger = activity.getByRole('button', {
        name: '查看当时读取的内容 · observations.json',
      });
      await trigger.press('Enter');
      const body = activity.locator('.activity-read-content pre');
      await expect(body).toHaveText(expected);
      expect(await body.textContent()).toBe(expected);
      await page.evaluate(
        (task) =>
          window.horae.revokeUserProject({
            taskId: task.id,
            expectedRevision: task.revision,
            expectedAuthorizationVersion: task.authorizationVersion,
          }),
        final.view.task,
      );
      await expect(trigger).toHaveCount(0);
      await expect(body).toHaveCount(0);
      expect(calls).toBe(6);
    });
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
    if (taskId && service) {
      writeFileSync(
        join(evidence, 'failure-research.json'),
        JSON.stringify(await research().catch((failure) => ({ error: String(failure) })), null, 2),
      );
      writeFileSync(
        join(evidence, 'failure-task.json'),
        JSON.stringify(await state().catch((failure) => ({ error: String(failure) })), null, 2),
      );
    }
    if (application) {
      await capture('failure').catch(() => {});
      console.error(
        'Metis UI alerts:',
        await (await application.firstWindow()).locator('[role="alert"]').allTextContents(),
      );
    }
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
      !basename(directory).startsWith('horae-metis-evidence-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
