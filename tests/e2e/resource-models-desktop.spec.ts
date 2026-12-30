import { electronProcessExit } from './helpers/electron-process.js';
import { replayRouting, replaySpeech, replayUse } from '../helpers/discussion-replay.js';
import {
  openTaskPanel,
  selectDeliveredCandidate,
  startFixtureReasoning,
} from './helpers/model-lifecycle.js';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { PipeAuthenticator } from '../../dist/packages/control/src/pipe-auth.js';
import { dataDirectoryHash, endpointPath } from '../../dist/packages/control/src/pipe-server.js';
import { NativePipeServer, protectSecret } from '../../dist/packages/host/src/index.js';

const require = createRequire(import.meta.url);
// Resource setup has no manual pricing fields; runtime cost disclosure is intentional.
const forbidden = /费率|计价|金额|microUSD|美元|USD/;

/** Only timing, stage names and status codes. Never record payloads, URLs or credentials. */
function replayTimeline() {
  const start = performance.now();
  let tick = start;
  const events: Array<[number, string]> = [];
  const record = (stage: string) => {
    events.push([Math.round(performance.now() - start), stage]);
    if (events.length > 100) events.shift();
  };
  const heartbeat = setInterval(() => {
    const now = performance.now();
    if (now - tick > 500) record('event loop gap ms ' + Math.round(now - tick));
    tick = now;
  }, 100).unref();
  const failure = (error: unknown) => {
    if (!(error instanceof Error)) return 'unknown';
    const code = (error.cause as { code?: string } | null)?.code ?? error.message;
    return /^[A-Z_0-9]{2,50}$/.test(code) ? code : error.name;
  };
  return {
    record,
    failure,
    report: () => console.error('Resource replay ms', JSON.stringify(events)),
    stop: () => clearInterval(heartbeat),
  };
}

function delayedProbe() {
  return { release: Promise.withResolvers<void>(), received: false, cancelled: false };
}

async function checkProbeLifecycle(page: Page, delay: () => ReturnType<typeof delayedProbe>) {
  const rows = page.locator('.resource-member');
  const flash = rows.filter({ has: page.getByText('持续执行', { exact: true }) });
  const trigger = flash.getByRole('button', { name: '测试 持续执行', exact: true });
  const cancelled = delay();
  try {
    await trigger.click();
    await expect.poll(() => cancelled.received).toBe(true);
    await flash.getByRole('button', { name: '取消测试 持续执行', exact: true }).click();
    await expect(flash.getByRole('status')).toHaveText('已取消');
    await expect.poll(() => cancelled.cancelled).toBe(true);
    // Retry while the old mock response is still pending on the server.
    await trigger.click();
    await expect(flash.getByRole('status')).toHaveText('已连通');
  } finally {
    cancelled.release.resolve();
  }
  const edited = delay();
  try {
    await trigger.click();
    await expect.poll(() => edited.received).toBe(true);
    await flash.getByRole('button', { name: /^编辑模型 / }).click();
    const form = page.getByRole('form', { name: '模型配置' });
    await expect(form).toBeVisible();
    await expect.poll(() => edited.cancelled).toBe(true);
    await form.getByLabel('显示名称', { exact: true }).fill('持续执行（更新）');
    await form.getByRole('button', { name: '保存模型', exact: true }).click();
    const other = rows.filter({ has: page.getByText('任务指挥', { exact: true }) });
    await other.getByRole('button', { name: '测试 任务指挥', exact: true }).click();
    await expect(other.getByRole('status')).toHaveText('已连通');
  } finally {
    edited.release.resolve();
  }
  const updated = rows.filter({ has: page.getByText('持续执行（更新）', { exact: true }) });
  await expect(
    updated.getByRole('button', { name: '测试 持续执行（更新）', exact: true }),
  ).toBeVisible();
  await expect(updated.getByRole('status')).toHaveCount(0);
}

function response(model: string, value: unknown) {
  const content = typeof value === 'string' ? value : JSON.stringify(value);
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'offline-' + randomUUID(),
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 12,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: content } },
    { type: 'content_block_stop', index: 0 },
    // DeepSeek's Anthropic endpoint reports cumulative usage, without Anthropic's speed tier.
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: {
        input_tokens: 12,
        output_tokens: 8,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
function otherResponse(provider: 'openai' | 'google', model: string, value: unknown) {
  const text = JSON.stringify(value);
  const events =
    provider === 'openai'
      ? [
          { type: 'response.output_text.delta', delta: text },
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              model,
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
      : [
          {
            modelVersion: model,
            candidates: [{ index: 0, content: { parts: [{ text }] }, finishReason: 'STOP' }],
            usageMetadata: {
              promptTokenCount: 4,
              candidatesTokenCount: 2,
              totalTokenCount: 6,
              cachedContentTokenCount: 0,
              thoughtsTokenCount: 0,
              toolUsePromptTokenCount: 0,
              serviceTier: 'standard',
              trafficType: 'ON_DEMAND',
            },
          },
        ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('role pools reuse one API across models and launch Single and Ultra through the native bridge', async () => {
  test.setTimeout(420000);
  const directory = mkdtempSync(join(tmpdir(), 'horae-resource-setup-'));
  const dataDir = join(directory, 'runtime');
  const key = randomBytes(32);
  let modelServer: Server | undefined;
  let processExited: Promise<void> | undefined;
  let application: ElectronApplication | undefined;
  let kernel: KernelClient | undefined;
  let server: NativePipeServer | undefined;
  let service: DesktopService | undefined;
  const requests: Array<{ url: string; body: Record<string, any>; apiKey: string | null }> = [];
  let workerMayFinish = false;
  const seats: string[] = [];
  const reportOffers: Array<{ scope: string; workUnitId: string }> = [];
  let inspectedWorker = false;
  const timeline = replayTimeline();
  let heldProbe: ReturnType<typeof delayedProbe> | undefined;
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
    writeFileSync(
      test.info().outputPath(`horae-resource-setup-${name}.png`),
      Buffer.from(shot.png, 'base64'),
    );
  };
  try {
    kernel = await KernelClient.open(dataDir);
    const fixtureFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body));
      const provider = String(url).includes('generativelanguage')
        ? 'google'
        : String(url).includes('api.openai')
          ? 'openai'
          : 'anthropic';
      const model =
        body.model ?? decodeURIComponent(String(url).match(/models\/([^/:?]+)/)?.[1] ?? '');
      const reply = (value: unknown) =>
        provider === 'anthropic' ? response(model, value) : otherResponse(provider, model, value);
      requests.push({
        url: String(url),
        body,
        apiKey:
          new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ??
          new Headers(init?.headers).get('x-goog-api-key') ??
          null,
      });
      const prompt =
        body.input ??
        body.contents
          ?.flatMap((item: any) => item.parts?.map((part: any) => part.text ?? '') ?? [])
          .join('\n') ??
        (typeof body.messages?.[0]?.content === 'string'
          ? body.messages[0].content
          : JSON.stringify(body.messages?.[0]?.content));
      const marker = prompt.includes('BEGIN_SCOPED_REASONING_PACKET')
        ? 'SCOPED_REASONING'
        : prompt.includes('BEGIN_CLUSTER_PACKET')
          ? 'CLUSTER'
          : prompt.includes('BEGIN_TASK_PACKET')
            ? 'TASK'
            : null;
      if (!marker) {
        const raw = prompt.startsWith('{') ? prompt : prompt.slice(prompt.lastIndexOf('\n\n') + 2);
        if (!raw.startsWith('{')) return reply('OK');
        const dialogue = JSON.parse(raw);
        if ('userMessage' in dialogue) return reply(replayRouting('DIAGNOSE'));
        if (!dialogue.seat) return reply('OK');
        seats.push(provider + ':' + dialogue.seat);
        return reply(
          replaySpeech(
            dialogue,
            dialogue.seat === 'A' ? '独占设备上的验证请求应串行。' : '分区独立时可以并行验证。',
          ),
        );
      }
      const packet = JSON.parse(
        prompt.split(`\nBEGIN_${marker}_PACKET\n`)[1].split(`\nEND_${marker}_PACKET`)[0],
      );
      if (marker === 'SCOPED_REASONING') {
        expect(packet.consumer.scopeId).toBe('resource-worker');
        expect(packet.readOnly).toBe(true);
        expect(packet.task.goal).toBe('独立检查实数平方非负');
        expect(packet.rootAuthority).toBeUndefined();
        expect(packet.cluster).toBeUndefined();
      }
      const handoff = packet.dialogueReports?.[0];
      const dialogueUse = handoff ? { dialogueUse: replayUse(handoff) } : {};
      if (handoff)
        reportOffers.push({ scope: packet.scopeId ?? 'root', workUnitId: handoff.workUnitId });
      if (packet.scopeId === 'resource-worker' && !packet.reasoning && !workerMayFinish)
        return reply({
          version: 1,
          kind: 'needs_input',
          message: '需要先核对实数域前提，再继续本工作包。',
          frontier: { summary: '等待前提核对', nextSteps: [], unresolved: ['核对实数域前提'] },
        });
      if (packet.cluster && !packet.scopeId) {
        const scope = packet.cluster.scopes.find((item: any) => item.id === 'resource-worker');
        let action: Record<string, unknown> | null = null;
        if (!scope)
          action = {
            kind: 'spawn',
            scopeId: 'resource-worker',
            roleId: 'large-executor',
            packet: {
              goal: '独立检查实数平方非负',
              criterionIds: packet.rootAuthority.acceptanceCriteria.map((item: any) => item.id),
              acceptance: ['给出可检查结论'],
              facts: [],
              obligations: [],
              artifactHashes: [],
            },
            dependencies: [],
          };
        else if (!scope.candidateArtifactHash)
          action = {
            kind: 'wait',
            scopeIds: ['resource-worker'],
            mode: 'all',
            afterSequence: packet.cluster.mailbox.throughSequence,
          };
        else if (!inspectedWorker) {
          inspectedWorker = true;
          action = {
            kind: 'status',
            scopeIds: ['resource-worker'],
            offsetBytes: 0,
            maxBytes: 8192,
          };
        } else if (!scope.resolution)
          action = {
            kind: 'merge',
            scopeId: 'resource-worker',
            candidateArtifactHash: scope.candidateArtifactHash,
            disposition: 'INCLUDE',
            reason: '检查结论与任务一致',
          };
        if (action)
          return reply({
            version: 1,
            kind: 'cluster',
            message: '按资源池调度',
            frontier: { summary: '调度检查', nextSteps: [], unresolved: [] },
            cluster: action,
          });
      }
      if (packet.collaboration?.phase === 'REVIEW')
        return reply({
          version: 1,
          kind: 'review',
          message: '审阅：需明确实数前提。',
          frontier: { summary: '审阅完成', nextSteps: [], unresolved: [] },
          review: {
            candidateTurnId: packet.collaboration.candidate.turnId,
            candidateArtifactHash: packet.collaboration.candidate.artifactHash,
            findings: [{ id: 'domain', kind: 'QUESTION', message: '请说明实数前提。' }],
          },
        });
      const message = handoff
        ? '两席已核对验证资源。独占设备顺序执行，独立分区可以并行。'
        : '主任务候选：需独立核对实数平方的非负性。';
      return reply({
        version: 1,
        kind: 'candidate',
        message,
        frontier: { summary: message, nextSteps: [], unresolved: [] },
        ...dialogueUse,
        ...(packet.collaboration?.phase === 'REVISE'
          ? {
              reviewResponse: {
                reviewArtifactHash: packet.collaboration.review.artifactHash,
                responses: [{ id: 'domain', disposition: 'ACCEPT', reason: '结论限定于实数域。' }],
              },
            }
          : {}),
      });
    };
    modelServer = createServer((request, reply) => {
      timeline.record('mock received');
      reply.once('finish', () => timeline.record('mock sent ' + reply.statusCode));
      reply.once('close', () => {
        if (!reply.writableFinished) timeline.record('mock stream closed early');
      });
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const headers = new Headers();
        for (const [name, value] of Object.entries(request.headers))
          if (value !== undefined)
            headers.set(name, Array.isArray(value) ? value.join(',') : value);
        const target = headers.get('x-horae-test-target');
        if (!target) throw new Error('MISSING_MOCK_TARGET');
        const source = new URL(target);
        expect(request.url).toBe(source.pathname + source.search);
        headers.delete('x-horae-test-target');
        const response = await fixtureFetch(target, {
          method: 'POST',
          headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const held = heldProbe;
        if (held && !held.received) {
          held.received = true;
          reply.once('close', () => {
            held.cancelled = !reply.writableFinished;
          });
          await held.release.promise;
          if (reply.destroyed) return;
        }
        reply.writeHead(response.status, Object.fromEntries(response.headers));
        reply.end(await response.text());
      })().catch((error) => {
        timeline.record('mock exception ' + timeline.failure(error));
        reply.statusCode = 500;
        reply.end(String(error));
      });
    });
    await new Promise<void>((done) => modelServer!.listen(0, '127.0.0.1', done));
    const modelPort = (modelServer.address() as { port: number }).port;
    service = new DesktopService(kernel, dataDir, () => {}, undefined, true, {
      modelRequestTimeoutMs: 30000,
      modelFetch: async (url, init) => {
        const target = new URL(String(url));
        const headers = new Headers(init?.headers);
        headers.set('x-horae-test-target', target.href);
        const seq = requests.length + 1;
        timeline.record('fetch ' + seq);
        try {
          const result = await fetch(
            `http://127.0.0.1:${modelPort}${target.pathname}${target.search}`,
            {
              ...init,
              headers,
            },
          );
          timeline.record('headers ' + seq + ' ' + result.status);
          return result;
        } catch (error) {
          timeline.record('fetch failed ' + seq + ' ' + timeline.failure(error));
          throw error;
        }
      },
    });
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
        return true;
      }
      if (!method.startsWith('desktop.')) throw new Error('UNKNOWN_DESKTOP_METHOD');
      const now = performance.now();
      const watch = /testModelEntry|startUserReasoning/.test(method);
      if (watch) timeline.record('pipe ' + method);
      try {
        return await service!.handle(method, params, mutationId);
      } catch (error) {
        timeline.record('pipe failed ' + method + ' ' + timeline.failure(error));
        throw error;
      } finally {
        const elapsed = Math.round(performance.now() - now);
        if (watch || elapsed > 500) timeline.record('pipe done ' + method + ' ' + elapsed);
      }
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
    processExited = electronProcessExit(launched);
    const page = await launched.firstWindow();
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false),
    );
    await expect
      .poll(() => page.evaluate(() => window.horae.getSnapshot().then((value) => value.backend)))
      .toBe('native-pipe');
    await page.keyboard.press('Control+,');
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '模型角色池', exact: true })
      .click();
    await expect(page.locator('[data-resource-role]')).toHaveCount(7);
    const originalSize = await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.getSize(),
    );
    await launched.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.setSize(800, 800),
    );
    const largeCard = page.locator('[data-resource-role="LARGE_EXECUTOR"]');
    const smallCard = page.locator('[data-resource-role="SMALL_EXECUTOR"]');
    await largeCard.focus();
    await page.keyboard.press('Tab');
    await expect(smallCard).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(smallCard).toHaveAttribute('aria-pressed', 'true');
    for (const role of ['COMMANDER', 'REASONING', 'CONTEXT', 'EMBEDDING', 'VISION']) {
      await page.keyboard.press('Tab');
      await expect(page.locator(`[data-resource-role="${role}"]`)).toBeFocused();
    }
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: '关闭角色配置', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.resource-editor')).toHaveCount(0);
    await largeCard.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: '添加 API', exact: true }).click();
    const narrowEndpoint = page.getByLabel('API 地址', { exact: true });
    await narrowEndpoint.focus();
    await expect(narrowEndpoint).toBeFocused();
    await expect
      .poll(() =>
        page.evaluate(() => ({
          page: document.documentElement.scrollWidth <= window.innerWidth + 1,
          panel:
            document.querySelector('.model-resource-settings')!.scrollWidth <=
            document.querySelector('.model-resource-settings')!.clientWidth + 1,
        })),
      )
      .toEqual({ page: true, panel: true });
    const endpointBounds = await narrowEndpoint.boundingBox();
    expect(endpointBounds!.width).toBeGreaterThan(140);
    expect(endpointBounds!.x + endpointBounds!.width).toBeLessThanOrEqual(
      await page.evaluate(() => window.innerWidth),
    );
    await capture('narrow-keyboard');
    await page
      .getByRole('form', { name: 'API 连接配置' })
      .getByRole('button', { name: '取消', exact: true })
      .click();
    await page.getByRole('button', { name: '关闭角色配置', exact: true }).click();
    await launched.evaluate(
      ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setSize(size[0]!, size[1]!),
      originalSize,
    );
    await expect(page.locator('[data-resource-role="CONTEXT"]')).toBeEnabled();
    await expect(page.locator('[data-resource-role="EMBEDDING"]')).toBeEnabled();
    await expect(page.locator('.settings-page')).not.toContainText(forbidden);
    await page.locator('[data-resource-role="LARGE_EXECUTOR"]').click();
    await page.getByRole('button', { name: '添加 API', exact: true }).click();
    const apiForm = page.getByRole('form', { name: 'API 连接配置' });
    await apiForm.getByLabel('名称', { exact: true }).press('Escape');
    const addApi = page.getByRole('button', { name: '添加 API', exact: true });
    await expect(addApi).toBeFocused();
    await addApi.click();
    await apiForm.getByRole('button', { name: 'DeepSeek', exact: true }).click();
    await apiForm.getByLabel('API Key', { exact: true }).fill('OFFLINE-SHARED-KEY');
    await apiForm.getByRole('button', { name: '保存连接', exact: true }).click();
    const modelForm = page.getByRole('form', { name: '模型配置' });
    // This replay serves BEGIN_TASK_PACKET text proposals and structured candidates.
    // Explicitly select that transport for both models, keeping the native desktop bridge.
    const nativeTools = modelForm.getByLabel('此模型支持原生工具调用与会话续接', { exact: true });
    await modelForm.getByLabel('模型 ID', { exact: true }).fill('deepseek-flash');
    await modelForm.getByLabel('显示名称', { exact: true }).fill('持续执行');
    await modelForm.locator('summary').click();
    await expect(nativeTools).toBeChecked();
    await nativeTools.uncheck();
    await modelForm.getByLabel('Temperature', { exact: true }).fill('0.4');
    await modelForm.getByLabel('Top-K', { exact: true }).fill('20');
    await modelForm.getByLabel('思考模式', { exact: true }).selectOption('disabled');
    await expect(modelForm.getByLabel('API Key', { exact: true })).toHaveCount(0);
    await modelForm.getByRole('button', { name: '保存模型', exact: true }).click();
    await expect(page.locator('.resource-member')).toContainText('持续执行');
    expect(requests).toHaveLength(0);
    let resources = await page.evaluate(() => window.horae.listModelResources());
    expect(resources.connections).toHaveLength(1);
    expect(resources.models).toHaveLength(1);
    const flashId = resources.models[0]!.id;
    const apiId = resources.connections[0]!.id;
    await page.locator('[data-resource-role="COMMANDER"]').click();
    await page.getByLabel('新模型使用的 API').selectOption(apiId);
    await page.getByRole('button', { name: '新建模型', exact: true }).click();
    await modelForm.getByLabel('模型 ID', { exact: true }).fill('deepseek-v4-pro');
    await modelForm.getByLabel('显示名称', { exact: true }).fill('任务指挥');
    await modelForm.locator('summary').click();
    await expect(nativeTools).toBeChecked();
    await nativeTools.uncheck();
    await modelForm.getByLabel('思考模式', { exact: true }).selectOption('disabled');
    await modelForm.getByRole('button', { name: '保存模型', exact: true }).click();
    await expect(page.locator('.resource-member')).toContainText('任务指挥');
    resources = await page.evaluate(() => window.horae.listModelResources());
    const proId = resources.models.find((item) => item.model === 'deepseek-v4-pro')!.id;
    for (const [role, id] of [
      ['SMALL_EXECUTOR', flashId],
      ['REASONING', proId],
    ]) {
      await page.locator(`[data-resource-role="${role}"]`).click();
      await page.getByLabel('选择已有模型', { exact: true }).selectOption(id!);
      await page.getByRole('button', { name: '加入', exact: true }).click();
      await expect(page.locator('.resource-member')).toHaveCount(1);
    }
    expect(requests).toHaveLength(0);
    await capture('role-pools');
    resources = await page.evaluate(() => window.horae.listModelResources());
    expect(resources.connections).toHaveLength(1);
    expect(resources.models).toHaveLength(2);
    expect(JSON.stringify(resources)).not.toContain('OFFLINE-SHARED-KEY');
    expect(JSON.stringify(resources)).not.toContain('credentialRef');
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: 'API 与模型', exact: true })
      .click();
    await expect(page.locator('.resource-api-card')).toHaveCount(1);
    await expect(page.locator('.resource-member')).toHaveCount(2);
    await page.getByRole('button', { name: '编辑 API DeepSeek', exact: true }).click();
    await expect(apiForm.getByLabel('API 地址', { exact: true })).toHaveAttribute('readonly', '');
    await expect(apiForm.getByLabel('API Key', { exact: true })).toHaveValue('');
    await apiForm.getByRole('button', { name: '取消', exact: true }).click();
    const flashRow = page
      .locator('.resource-member')
      .filter({ has: page.getByText('持续执行', { exact: true }) });
    timeline.record('click probe');
    await flashRow.getByRole('button', { name: '测试 持续执行', exact: true }).click();
    await expect(flashRow.getByRole('status')).toHaveText('已连通');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: 'https://api.deepseek.com/anthropic/v1/messages',
      apiKey: 'OFFLINE-SHARED-KEY',
      body: {
        model: 'deepseek-flash',
        top_k: 20,
        temperature: 0.4,
        thinking: { type: 'disabled' },
      },
    });
    await capture('shared-api-models');
    await checkProbeLifecycle(page, () => (heldProbe = delayedProbe()));
    expect(requests.map(({ body }) => body.model)).toEqual([
      'deepseek-flash',
      'deepseek-flash',
      'deepseek-flash',
      'deepseek-flash',
      'deepseek-v4-pro',
    ]);
    const stageModels = await page.evaluate(
      async ({ proId }) => {
        let resources = await window.horae.listModelResources();
        for (const item of [
          {
            id: 'resource-openai',
            provider: 'openai',
            label: 'OpenAI',
            endpoint: 'https://api.openai.com/v1',
            model: 'offline-solver',
            key: 'OFFLINE-OPENAI-KEY',
          },
          {
            id: 'resource-google',
            provider: 'google',
            label: 'Google',
            endpoint: 'https://generativelanguage.googleapis.com',
            model: 'offline-synthesis',
            key: 'OFFLINE-GOOGLE-KEY',
          },
        ] as const) {
          resources = await window.horae.saveApiConnection({
            id: item.id,
            label: item.label,
            provider: item.provider,
            endpoint: item.endpoint,
            apiKey: item.key,
          });
          resources = await window.horae.saveModelEntry({
            id: item.id + '-model',
            apiConnectionId: item.id,
            model: item.model,
            label: item.label + ' 推理',
          });
        }
        const pool = resources.pools.find((p) => p.role === 'REASONING')!;
        await window.horae.saveRolePool({
          role: 'REASONING',
          expectedRevision: pool.revision,
          members: [
            { modelEntryId: proId },
            { modelEntryId: 'resource-openai-model' },
            { modelEntryId: 'resource-google-model' },
          ],
          defaultModelEntryId: proId,
          strategy: 'FIXED',
        });
        return { solver: 'resource-openai-model', synthesis: 'resource-google-model' };
      },
      { proId },
    );
    await expect(page.locator('.resource-api-card')).toHaveCount(3);
    await page
      .getByRole('navigation', { name: '设置分类' })
      .getByRole('button', { name: '模型角色池', exact: true })
      .click();
    await page.locator('[data-resource-role="REASONING"]').click();
    await expect(page.locator('.resource-member')).toHaveCount(3);
    await page
      .getByRole('navigation', { name: '主要导航' })
      .getByRole('button', { name: '新任务首页', exact: true })
      .click();
    await page.getByLabel('任务目标', { exact: true }).fill('核对实数平方的非负性。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect
      .poll(
        async () => (await page.evaluate(() => window.horae.getSnapshot())).tasks[0]?.task.status,
      )
      .toBe('READY');
    let snapshot = await page.evaluate(() => window.horae.getSnapshot());
    const singleTaskId = snapshot.tasks[0]!.task.id;
    await selectDeliveredCandidate(service, singleTaskId);
    snapshot = await page.evaluate(() => window.horae.getSnapshot());
    expect(snapshot.tasks[0]!.task.modelBinding.model).toBe('deepseek-flash');
    expect(snapshot.tasks[0]!.budget).toMatchObject({ spent: 1, reserved: 0, unknown: 0 });
    await expect(page.locator('body')).not.toContainText('冻结的连接已移除');
    await openTaskPanel(page, '经验与策略');
    const learning = page.getByRole('complementary', { name: '经验与策略', exact: true });
    await expect(learning.getByRole('heading', { name: '运行策略', exact: true })).toBeVisible();
    const frozen = await page.evaluate(
      (id) => window.horae.getRuntimeLearning({ taskId: id }),
      singleTaskId,
    );
    expect(frozen.currentPolicyHash).toBeTruthy();
    await expect(
      learning.getByRole('heading', { name: '本轮记忆使用', exact: true }),
    ).toBeVisible();
    await expect(learning.getByRole('heading', { name: '过程经验', exact: true })).toBeVisible();
    await learning.getByRole('button', { name: '创建 v4 记忆学习实验策略', exact: true }).click();
    await expect
      .poll(async () =>
        page.evaluate((id) => window.horae.getRuntimeLearning({ taskId: id }), singleTaskId),
      )
      .toMatchObject({
        currentPolicyHash: frozen.currentPolicyHash,
        policies: expect.arrayContaining([
          expect.objectContaining({
            state: 'EXPERIMENTAL',
            manifest: expect.objectContaining({ version: 4 }),
          }),
        ]),
      });
    await learning.getByText('创建实验策略', { exact: true }).click();
    const manifest = frozen.policies.find((p) => p.hash === frozen.currentPolicyHash)!.manifest;
    await learning.getByLabel('策略配置', { exact: true }).fill(
      JSON.stringify({
        ...manifest,
        name: 'Desktop experimental selector',
        scheduler: 'CONDITIONAL',
      }),
    );
    await learning.getByRole('button', { name: '保存实验版本', exact: true }).click();
    await expect(learning.getByLabel('策略版本', { exact: false })).toContainText(
      'Desktop experimental selector',
    );
    await learning.getByLabel('允许本任务使用实验策略', { exact: true }).check();
    await learning.getByRole('button', { name: '用于下次新运行', exact: true }).click();
    await expect
      .poll(async () =>
        page.evaluate((id) => window.horae.getRuntimeLearning({ taskId: id }), singleTaskId),
      )
      .toMatchObject({ currentPolicyHash: frozen.currentPolicyHash });
    const selected = await page.evaluate(
      (id) => window.horae.getRuntimeLearning({ taskId: id }),
      singleTaskId,
    );
    expect(selected.nextPolicyHash).not.toBe(frozen.currentPolicyHash);
    // Restore the next-run baseline so the remaining protocol fixtures exercise their original policy.
    await page.evaluate(
      (v) =>
        window.horae.selectHarnessPolicy({
          taskId: v.taskId,
          expectedRevision: v.revision,
          policyHash: v.currentPolicyHash!,
          allowExperimental: false,
        }),
      selected,
    );
    await capture('runtime-learning');
    await page.reload();
    await expect(page.locator('body')).not.toContainText('冻结的连接已移除');
    expect(
      (await page.evaluate(
        (taskId) => window.horae.getTaskModelResources({ taskId }),
        singleTaskId,
      ))!.pools.find((pool) => pool.role === 'REASONING')!.members[0]!.modelEntryId,
    ).toBe(proId);
    const beforeSwitch = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      singleTaskId,
    );
    await page.getByRole('button', { name: '模型与协作模式', exact: true }).click();
    await page.getByRole('menuitem', { name: /协作设置/ }).click();
    const switching = page.getByLabel('切换执行方式', { exact: true });
    await switching.getByLabel('切换后的模型', { exact: true }).selectOption(proId);
    await switching.getByRole('button', { name: '切换为 Ultra', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), singleTaskId))!
            .runtime!.binding.architecture,
      )
      .toBe('ULTRA');
    await switching.getByLabel('切换后的模型', { exact: true }).selectOption(flashId);
    await switching.getByRole('button', { name: '切换为单执行者', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), singleTaskId))!
            .runtime!.binding.architecture,
      )
      .toBe('SINGLE');
    await page.reload();
    const afterSwitch = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      singleTaskId,
    );
    expect(afterSwitch!.runtime!.binding.generation).toBe(
      beforeSwitch!.runtime!.binding.generation + 2,
    );
    expect(afterSwitch!.view.budget).toEqual(beforeSwitch!.view.budget);
    expect(afterSwitch!.view.task.inputVersion).toBe(beforeSwitch!.view.task.inputVersion);
    expect(afterSwitch!.view.task.contractVersion).toBe(beforeSwitch!.view.task.contractVersion);
    expect(afterSwitch!.state.candidate).toEqual(beforeSwitch!.state.candidate);
    expect(afterSwitch!.run!.state).toBe(beforeSwitch!.run!.state);
    // Selecting a delivered result for review does not itself start a review.
    expect(beforeSwitch!.run!.reason).toBe('DELIVERED');
    expect(afterSwitch!.run!.reason).toBe(beforeSwitch!.run!.reason);
    expect(afterSwitch!.reviews).toEqual(beforeSwitch!.reviews);
    expect(afterSwitch!.run!.maxSteps - afterSwitch!.run!.stepsAllocated).toBe(
      beforeSwitch!.run!.maxSteps - beforeSwitch!.run!.stepsAllocated,
    );
    const beforeReasoning = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      singleTaskId,
    );
    await page.getByRole('button', { name: '添加上下文', exact: true }).click();
    await page.getByRole('menuitem', { name: /深入推理/ }).click();
    const dock = page.getByRole('complementary', { name: '深入推理', exact: true });
    await page.getByRole('button', { name: '改为普通消息', exact: true }).click();
    const beforeCalls = requests.length;
    for (const legacy of [
      { modelEntryId: proId, maxCalls: 1 },
      {
        maxCalls: 5,
        execution: {
          kind: 'SEQUENTIAL_REVIEW' as const,
          solver: { modelEntryId: stageModels.solver },
          critic: { modelEntryId: proId },
          synthesis: { modelEntryId: stageModels.synthesis },
          rounds: 2,
          reason: '旧协议只用于已有记录',
        },
      },
    ]) {
      await expect(
        startFixtureReasoning(page, {
          taskId: singleTaskId,
          question: '复核当前条件。',
          runPolicy: { maxSteps: 8 },
          ...legacy,
        }),
      ).rejects.toThrow(
        /REASONING_DIALOGUE_REQUIRED|Choose an explicit single pass or a bilateral discussion/,
      );
    }
    expect(requests).toHaveLength(beforeCalls);
    const execution = {
      kind: 'BILATERAL_DIALOGUE' as const,
      maxDiscussionRounds: 1,
      a: { modelEntryId: stageModels.solver },
      b: { modelEntryId: stageModels.synthesis },
    };
    const rootUnit = await startFixtureReasoning(page, {
      taskId: singleTaskId,
      question: '共享设备执行两个独立验证时，何时必须串行，何时可以并行？',
      maxCalls: 5,
      runPolicy: { maxSteps: 8 },
      execution,
    });
    timeline.record('root reasoning started');
    await service.drain();
    timeline.record('root reasoning drained');
    const rootReport = await page.evaluate((key) => window.horae.getUserReasoning(key), {
      taskId: singleTaskId,
      workUnitId: rootUnit.unit.workUnitId,
    });
    expect(rootReport.unit.state, rootReport.unit.reason ?? '').toBe('RETURNED');
    expect(rootReport.unit.callsAllocated).toBe(5);
    expect(rootReport.unit.dialogue?.outcome?.kind).toBe('CONVERGED');
    expect(rootReport.unit.dialogue?.slots.A.modelBinding.model).toBe('offline-solver');
    expect(rootReport.unit.dialogue?.slots.B.modelBinding.model).toBe('offline-synthesis');
    expect(rootReport.unit.dialogue?.deliveredTurnId).toBeTruthy();
    expect(rootReport.unit.rootModelBinding).toEqual(beforeReasoning!.root.modelBinding);
    expect(seats).toEqual(['openai:A', 'google:B', 'openai:A', 'google:B']);
    expect(reportOffers).toEqual([{ scope: 'root', workUnitId: rootUnit.unit.workUnitId }]);
    const afterReasoning = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      singleTaskId,
    );
    expect(afterReasoning!.root).toEqual(beforeReasoning!.root);
    expect(afterReasoning!.view.task.status).not.toBe('ACCEPTED');
    expect(afterReasoning!.view.budget).toMatchObject({
      spent: beforeReasoning!.view.budget.spent + 6,
      reserved: 0,
      unknown: 0,
    });
    await expect(page.getByRole('region', { name: '工作对话', exact: true })).toContainText(
      '独占设备顺序执行',
    );
    await capture('reasoning-result');
    await page.keyboard.press('Control+n');
    await expect(page.locator('#root-goal')).toBeVisible();
    await page.getByRole('button', { name: '协作方式', exact: true }).click();
    await expect(page.getByRole('menu')).not.toContainText('多 Agent');
    await expect(page.getByRole('menu')).not.toContainText('双模型');
    const ultra = page.getByRole('menuitemradio', { name: 'Ultra', exact: true });
    await ultra.click();
    await expect(ultra).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await page.locator('#root-goal').fill('用 Ultra 派发独立检查，汇合实数平方非负的结论。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect
      .poll(
        async () => {
          const all = (await page.evaluate(() => window.horae.getSnapshot())).tasks;
          const current = all.find((item) => item.task.id !== singleTaskId);
          if (!current) return null;
          return (
            await page.evaluate(
              (taskId) => window.horae.getUserCluster({ taskId }),
              current.task.id,
            )
          ).scopes[0]?.reason;
        },
        { timeout: 45000 },
      )
      .toBe('NEEDS_INPUT');
    snapshot = await page.evaluate(() => window.horae.getSnapshot());
    const ultraTask = snapshot.tasks.find((item) => item.task.id !== singleTaskId)!;
    const cluster = await page.evaluate(
      (taskId) => window.horae.getUserCluster({ taskId }),
      ultraTask.task.id,
    );
    expect(cluster.plan?.strategy).toBe('ULTRA');
    expect(cluster.scopes).toHaveLength(1);
    expect(cluster.scopes[0]!.slot.modelBinding.model).toBe('deepseek-flash');
    expect(ultraTask.task.modelBinding.model).toBe('deepseek-v4-pro');
    expect(ultraTask.task.status).not.toBe('ACCEPTED');
    expect(
      requests
        .filter((request) => request.url.includes('api.deepseek'))
        .every((request) => request.apiKey === 'OFFLINE-SHARED-KEY'),
    ).toBe(true);
    expect(
      requests.some(
        (request) => request.url.includes('api.openai') && request.apiKey === 'OFFLINE-OPENAI-KEY',
      ),
    ).toBe(true);
    expect(
      requests.some(
        (request) =>
          request.url.includes('generativelanguage') && request.apiKey === 'OFFLINE-GOOGLE-KEY',
      ),
    ).toBe(true);
    await page.getByRole('button', { name: '模型与协作模式', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /Ultra/ }).click();
    await expect(page.getByLabel('Ultra 工作依赖图')).toBeVisible();
    await expect(page.locator('.ultra-node-status')).toHaveText('等待依赖');
    await expect(page.locator('.agent-plan-summary')).toContainText('0 个调用进行中');
    await page.locator('.ultra-work-node').click();
    await expect(page.locator('.agent-scope')).toContainText('deepseek-flash');
    await expect(page.locator('.agent-scope .model-reason')).toHaveText('等待补充输入');
    await expect(page.locator('body')).not.toContainText(forbidden);
    await capture('ultra-worker-waiting');
    const beforeWorkerReasoning = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      ultraTask.task.id,
    );
    const originalConsumer = cluster.scopes[0]!.reasoningConsumer;
    expect(originalConsumer?.scopeId).toBe('resource-worker');
    await page.getByRole('button', { name: '推理此工作包', exact: true }).click();
    await expect(dock).toContainText('resource-worker · 结果仅返回此工作包');
    await expect(dock.getByLabel('推理关联范围', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '改为普通消息', exact: true }).click();
    const workerUnit = await startFixtureReasoning(page, {
      taskId: ultraTask.task.id,
      question: '仅核对本工作包的验证资源，独占设备上两个作业能否并行？',
      consumer: originalConsumer!,
      maxCalls: 5,
      runPolicy: { maxSteps: 12 },
      execution,
    });
    await service.drain();
    const workerKey = { taskId: ultraTask.task.id, workUnitId: workerUnit.unit.workUnitId };
    const workerReport = await page.evaluate(
      (key) => window.horae.getUserReasoning(key),
      workerKey,
    );
    expect(workerReport.unit.state, workerReport.unit.reason ?? '').toBe('RETURNED');
    expect(workerReport.unit.consumer).toEqual(originalConsumer);
    expect(workerReport.unit.dialogue?.deliveredTurnId).toBeFalsy();
    expect(workerReport.unit.dialogue?.outcome?.kind).toBe('CONVERGED');
    expect(seats.slice(4)).toEqual(['openai:A', 'google:B', 'openai:A', 'google:B']);
    const afterWorkerReasoning = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      ultraTask.task.id,
    );
    expect(afterWorkerReasoning!.root).toEqual(beforeWorkerReasoning!.root);
    expect(afterWorkerReasoning!.state.candidate).toEqual(beforeWorkerReasoning!.state.candidate);
    expect(afterWorkerReasoning!.view.task.status).not.toBe('ACCEPTED');
    await capture('worker-reasoning-return');
    workerMayFinish = true;
    await page.getByRole('button', { name: '模型与协作模式', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /Ultra/ }).click();
    await page.locator('.ultra-work-node').click();
    await page.locator('.agent-scope').getByRole('button', { name: '消息', exact: true }).click();
    await page
      .getByLabel('Agent 消息', { exact: true })
      .fill('按已检查并纳入的实数域结论继续此工作包。');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    const resumeWorker = await page.evaluate(
      (taskId) => window.horae.getUserTask({ taskId }),
      ultraTask.task.id,
    );
    if (resumeWorker!.run?.state === 'STOPPED')
      await page.getByRole('button', { name: '继续任务', exact: true }).click();
    else if (resumeWorker!.run?.state === 'PAUSED')
      await page.getByRole('button', { name: '恢复任务', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await page.evaluate((taskId) => window.horae.getUserTask({ taskId }), ultraTask.task.id))
            ?.run?.reason,
        { timeout: 45000 },
      )
      .toBe('DELIVERED');
    await selectDeliveredCandidate(service, ultraTask.task.id);
    const deliveredWorker = await page.evaluate(
      (key) => window.horae.getUserReasoning(key),
      workerKey,
    );
    expect(deliveredWorker.unit.dialogue?.deliveredTurnId).toBeTruthy();
    expect(deliveredWorker.unit.dialogue?.directed?.use?.workUnitId).toBe(workerKey.workUnitId);
    // The waiting turn can ask for input. Only the subsequent candidate records consumption.
    expect(
      reportOffers
        .filter((item) => item.workUnitId === workerKey.workUnitId)
        .map((item) => item.scope),
    ).toEqual(['resource-worker', 'resource-worker']);
    await expect(page.locator('.ultra-node-status')).toHaveText('已纳入汇合');
    await expect(page.locator('.agent-plan-summary')).toContainText('0 个调用进行中');
    await expect(page.locator('.agent-scope .model-reason')).toHaveCount(0);
    await capture('ultra-work-graph');

    await page.keyboard.press('Control+n');
    await expect(page.locator('#root-goal')).toBeVisible();
    await page.getByRole('button', { name: '协作方式', exact: true }).click();
    const single = page.getByRole('menuitemradio', { name: '单执行者', exact: true });
    await single.click();
    await expect(single).toHaveAttribute('aria-checked', 'true');
    // New resource tasks expose only Single and Ultra. Selecting Single must
    // not silently introduce an extra model call after leaving an Ultra task.
    await expect(page.getByRole('menu')).not.toContainText('额外审阅');
    await page.keyboard.press('Escape');
    const beforeSingle = requests.length;
    await page.locator('#root-goal').fill('用单执行者核对实数平方非负的适用条件。');
    await page.getByRole('button', { name: '发送并开始', exact: true }).click();
    await expect
      .poll(async () => (await page.evaluate(() => window.horae.getSnapshot())).tasks.length)
      .toBe(3);
    const last = (await page.evaluate(() => window.horae.getSnapshot())).tasks.find(
      (item) => item.task.id !== singleTaskId && item.task.id !== ultraTask.task.id,
    )!;
    const current = () =>
      page.evaluate((taskId) => window.horae.getUserTask({ taskId }), last.task.id);
    await expect
      .poll(async () => (await current())?.run?.reason, { timeout: 45000 })
      .toBe('DELIVERED');
    const result = await current();
    expect(result!.runtime!.binding.architecture).toBe('SINGLE');
    expect(result!.view.budget).toMatchObject({ spent: 1, reserved: 0, unknown: 0 });
    expect(result!.view.task.status).toBe('READY');
    expect(result!.reviews).toHaveLength(0);
    expect(requests).toHaveLength(beforeSingle + 1);
    const saved = await page.evaluate(
      (taskId) => window.horae.getTaskModelResources({ taskId }),
      last.task.id,
    );
    expect(saved!.preferences).toMatchObject({ strategy: 'SINGLE', extraReview: false });
    await expect(page.locator('body')).not.toContainText(forbidden);
    await capture('single-again');
  } catch (error) {
    timeline.record('test failure');
    timeline.report();
    if (application) {
      await capture('failure').catch(() => {});
      console.error(
        'Resource setup alerts:',
        await (await application.firstWindow()).locator('[role="alert"]').allTextContents(),
      );
    }
    throw error;
  } finally {
    timeline.stop();
    if (application) {
      const closed = application.waitForEvent('close');
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      await closed;
    }
    await service?.stopActive().catch(() => {});
    await service?.drain();
    await server?.close();
    await kernel?.close();
    if (modelServer) {
      modelServer.closeAllConnections();
      await new Promise<void>((done) => modelServer!.close(() => done()));
    }
    if (existsSync(endpointPath(dataDir))) unlinkSync(endpointPath(dataDir));
    key.fill(0);
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-resource-setup-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    await processExited;
    rmSync(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
