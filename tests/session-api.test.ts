import { execFile, spawn } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer as createProbePort, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import type { GoalContext } from '../packages/contracts/src/session-goal.js';
import type { ModelResourceCatalog } from '../packages/contracts/src/model-resources.js';
import { promisify } from 'node:util';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { expect, test } from 'vitest';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { openSessionServer } from '../dist/packages/control/src/session-server.js';
import { openCompanionServer } from '../dist/packages/control/src/companion-server.js';
import type { CompanionView } from '../packages/contracts/src/companion.js';
import type { LocationCommand } from '../packages/contracts/src/execution-location.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import type { SecretProtector } from '../packages/control/src/vault.js';
import { HoraeClient } from '../packages/sdk/src/index.js';
import { seedResourcePool } from './helpers/desktop-resources.js';
import { mcpOAuthFixture } from './helpers/mcp-oauth-fixture.js';
import { PipeDaemonClient } from '../dist/packages/control/src/pipe-client.js';
import { endpointPath } from '../dist/packages/control/src/pipe-server.js';
import { nativeToolWireName } from '../packages/providers/src/native-conversation.js';
import { hostCapabilities } from '../packages/host/src/index.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  SESSION_BUNDLE_MAGIC,
  SessionBundleManifestSchema,
} from '../packages/contracts/src/session-bundle.js';
import {
  PluginPackageSchema,
  type PluginInstallRecord,
} from '../packages/contracts/src/extensions.js';
import type {
  SkillCandidate,
  SkillCandidateDetail,
  SkillReply,
} from '../packages/contracts/src/skills.js';
import { McpToolReceiptSchema, McpToolResultSchema } from '../packages/contracts/src/mcp-tool.js';
import {
  WEB_SEARCH_HOST,
  WebSearchReceiptSchema,
  WebSearchToolResultSchema,
} from '../packages/contracts/src/web-search.js';

const exec = promisify(execFile);

test('imports compressed Codex and Claude Code histories with retained assets and partial provenance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-external-history-'));
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  let calls = 0;
  try {
    main = await harness(root, async (_url, init) => {
      calls++;
      const body = String(init?.body);
      expect(body).toContain('selected-claude-message');
      expect(body).not.toContain('superseded-claude-branch');
      expect(body).not.toContain('private-thinking-block');
      return reply('Continued the imported conversation.');
    });
    const api = main.client;
    const lines = (rows: unknown[]) =>
      Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const inputText = (text: string) => [{ type: 'input_text', text }];
    const codex = Buffer.concat([
      lines([
        { type: 'session_meta', payload: { meta: { id: 'codex-source-id' } } },
        {
          type: 'response_item',
          payload: {
            item: {
              type: 'message',
              role: 'user',
              content: inputText('archived-before-compaction'),
            },
          },
        },
        {
          type: 'compacted',
          payload: {
            replacement_history: [
              { type: 'message', role: 'user', content: inputText('restored-codex-context') },
            ],
          },
        },
        { type: 'event_msg', payload: { type: 'user_message', message: 'restored-codex-context' } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'restored-codex-result' }],
          },
        },
      ]),
      Buffer.from('{truncated\n'),
    ]);
    const archive = zstdCompressSync(codex);
    const codexPath = join(root, 'codex-fixture.jsonl.zst');
    await writeFile(codexPath, archive);
    const invocation = await exec(
      process.execPath,
      [
        resolve('dist/apps/cli/src/main.js'),
        'history',
        'import',
        codexPath,
        '--request-id',
        'codex-import',
        '--server',
        main.url,
      ],
      { env: { ...process.env, HORAE_SERVER_TOKEN: main.token } },
    );
    expect(JSON.parse(invocation.stdout)).toMatchObject({
      sourceFormat: 'codex',
      compression: 'zstd',
      sourceId: 'codex-source-id',
      state: 'PARTIAL',
      importedMessages: 2,
      invalidCount: 1,
    });
    expect(JSON.stringify(await api.archive('codex-import'))).toContain('restored-codex-result');
    expect(JSON.stringify(await api.archive('codex-import'))).not.toContain(
      'archived-before-compaction',
    );

    const embedded = randomBytes(550_000);
    const transcript = lines([
      {
        type: 'user',
        uuid: 'root',
        parentUuid: null,
        sessionId: 'claude-source-id',
        message: { content: 'Restored starting prompt' },
      },
      {
        type: 'assistant',
        uuid: 'discard',
        parentUuid: 'root',
        message: { content: 'superseded-claude-branch' },
      },
      {
        type: 'assistant',
        uuid: 'selected',
        parentUuid: 'root',
        message: {
          content: [
            { type: 'text', text: 'selected-claude-message' },
            { type: 'thinking', thinking: 'private-thinking-block' },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'assets',
        parentUuid: 'selected',
        message: {
          content: [
            { type: 'text', text: 'Include my two attachments.' },
            {
              type: 'document',
              source: {
                type: 'base64',
                data: embedded.toString('base64'),
                media_type: 'application/octet-stream',
              },
            },
            { type: 'image', source: { type: 'url', url: 'https://example.invalid/original.png' } },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'side',
        parentUuid: 'assets',
        isSidechain: true,
        message: { content: 'unrelated-sidechain' },
      },
    ]);
    const input = { requestId: 'claude-import', data: gzipSync(transcript).toString('base64') };
    const copied = await api.importHistory(input);
    expect(copied).toMatchObject({
      sourceFormat: 'claude-code',
      compression: 'gzip',
      sourceId: 'claude-source-id',
      importedMessages: 3,
      state: 'PARTIAL',
      omittedPrivateBlocks: 1,
      offBranch: 2,
    });
    expect(copied.attachments.map((asset) => asset.state)).toEqual(['RETAINED', 'MISSING']);
    expect(await api.historyAttachment(copied.sessionId, copied.attachments[0]!.id)).toMatchObject({
      dataBase64: embedded.toString('base64'),
    });
    expect(await api.historyAttachment(copied.sessionId, copied.attachments[1]!.id)).toMatchObject({
      dataBase64: null,
    });
    expect(await api.historyReport(copied.sessionId)).toEqual(copied);
    expect(await api.importHistory(input)).toEqual(copied);
    await expect(
      api.importHistory({ ...input, data: archive.toString('base64') }),
    ).rejects.toMatchObject({ code: 'HISTORY_IMPORT_CONFLICT' });
    expect(calls).toBe(0);
    expect((await api.session(copied.sessionId)).run).toBeNull();
    const followup = await api.submit(copied.sessionId, {
      requestId: 'history-followup',
      prompt: 'Continue the selection.',
      fence: (await api.session(copied.sessionId)).fence,
    });
    const ref = { sessionId: copied.sessionId, runId: followup.runId! };
    await Array.fromAsync(api.events(ref));
    expect(await api.result(ref)).toMatchObject({ run: { outcome: 'DELIVERED' } });
    expect(calls).toBe(1);
  } finally {
    await main?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 40_000);

test('locks plugin releases and grants reviewed skills explicitly in a live session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-plugin-skills-'));
  const prompts: string[] = [];
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  const pluginId = 'review-plugin';
  const projectId = null;
  const skill = (content: string) =>
    '---\nname: review\ndescription: Fixture review\n---\n' + content + '\n';
  const bundle = (version: string, content: string) =>
    PluginPackageSchema.parse({
      format: 1,
      id: pluginId,
      version,
      name: 'Review fixture',
      description: 'Plugin fixture',
      permissions: ['skills'],
      skills: ['skills/review/SKILL.md'],
      files: { 'skills/review/SKILL.md': skill(content) },
    });
  try {
    main = await harness(root, async (_url, init) => {
      prompts.push(String(init?.body));
      return reply('completed');
    });
    const api = main.client;
    const first = bundle('1.0.0', 'PLUGIN_SKILL_PRIVATE');
    const file = join(root, 'package.json');
    await writeFile(file, canonicalJson(first));
    const invocation = await exec(
      process.execPath,
      [
        resolve('dist/apps/cli/src/main.js'),
        'plugins',
        'install',
        file,
        '--permission',
        'skills',
        '--server',
        main.url,
      ],
      { env: { ...process.env, HORAE_SERVER_TOKEN: main.token } },
    );
    const installed = JSON.parse(invocation.stdout) as PluginInstallRecord;
    expect(installed).toMatchObject({
      pluginId,
      enabled: true,
      revision: 1,
      active: { version: '1.0.0' },
    });
    const run = await api.start({
      requestId: 'plugin-skill-first',
      prompt: 'Inspect skills.',
      mode: 'general',
    });
    await Array.fromAsync(api.events(run));
    expect(prompts[0]).not.toContain('PLUGIN_SKILL_PRIVATE');
    const catalog = async () =>
      (await api.manageSkills({ action: 'catalog', taskId: run.sessionId })) as Extract<
        SkillReply,
        { catalog: unknown }
      >;
    const builtinNames = (await catalog()).catalog
      .filter((card) => card.owner === 'BUILTIN')
      .map((card) => card.name)
      .sort();
    expect(builtinNames).toContain('research-evidence-check');
    expect(builtinNames).toContain('software-fault-verification');
    const activate = async () => {
      const { catalog: cards, activation } = await catalog();
      return api.manageSkills({
        action: 'activate',
        taskId: run.sessionId,
        expectedRevision: activation?.revision ?? null,
        name: 'review',
        contentHash: cards[0]!.contentHash,
      });
    };
    const continueRun = async (requestId: string) => {
      const pending = await api.submit(run.sessionId, {
        requestId,
        prompt: 'Review again.',
        fence: (await api.session(run.sessionId)).fence,
      });
      await Array.fromAsync(api.events({ sessionId: run.sessionId, runId: pending.runId! }));
    };
    await activate();
    await continueRun('plugin-skill-active');
    expect(prompts[1]).toContain('PLUGIN_SKILL_PRIVATE');
    const second = bundle('1.1.0', 'PLUGIN_SKILL_NEW');
    const { createHash } = await import('node:crypto');
    const upgrade = {
      action: 'install' as const,
      expectedRevision: 1,
      pluginId,
      projectId,
      permissions: ['skills' as const],
      package: second,
      packageHash: createHash('sha256').update(canonicalJson(second)).digest('hex'),
    };
    await expect(
      api.manageExtensions({ ...upgrade, expectedRevision: null }),
    ).rejects.toMatchObject({ code: 'PLUGIN_LOCK_CONFLICT' });
    await expect(api.manageExtensions(upgrade)).resolves.toMatchObject({
      revision: 2,
      history: [{ version: '1.0.0' }],
    });
    await continueRun('plugin-skill-stale');
    expect(prompts[2]).not.toContain('PLUGIN_SKILL_PRIVATE');
    expect(prompts[2]).not.toContain('PLUGIN_SKILL_NEW');
    expect(
      await api.manageExtensions({ action: 'rollback', pluginId, projectId, expectedRevision: 2 }),
    ).toMatchObject({ active: { version: '1.0.0' } });
    expect(
      await api.manageExtensions({ action: 'disable', pluginId, projectId, expectedRevision: 3 }),
    ).toMatchObject({ enabled: false });
    const afterDisabling = (await catalog()).catalog;
    expect(afterDisabling.filter((card) => card.owner !== 'BUILTIN')).toEqual([]);
    expect(afterDisabling.map((card) => card.name).sort()).toEqual(builtinNames);
    const propose = async (text: string, expectedBaseHash: string | null) =>
      api.manageSkills({
        action: 'propose',
        content: skill(text),
        expectedBaseHash,
        source: { kind: 'FILE', label: 'SKILL.md' },
      }) as Promise<SkillCandidate>;
    const candidate = await propose('USER_SKILL_APPROVED', null);
    expect(await api.review({ action: 'list', taskId: run.sessionId })).toMatchObject({
      skills: [{ id: candidate.id }],
      experience: [],
    });
    const ref = { kind: 'skill' as const, candidateId: candidate.id };
    const detail = (await api.review({ action: 'inspect', ref })) as SkillCandidateDetail;
    const reviewCli = async (...args: string[]) => {
      const { stdout } = await exec(
        process.execPath,
        [resolve('dist/apps/cli/src/main.js'), 'review', ...args],
        {
          cwd: root,
          env: { ...process.env, HORAE_SERVER_TOKEN: main!.token, HORAE_SERVER_URL: main!.url },
        },
      );
      return JSON.parse(stdout);
    };
    expect(await reviewCli('--session', run.sessionId, 'list')).toMatchObject({
      skills: [{ id: candidate.id }],
    });
    expect(await reviewCli('show', 'skill', candidate.id)).toEqual(detail);
    expect(detail).toMatchObject({
      proposed: skill('USER_SKILL_APPROVED'),
      previous: '',
      diff: expect.stringContaining('+USER_SKILL_APPROVED'),
      source: { content: skill('USER_SKILL_APPROVED') },
    });
    expect(
      await api.review({
        action: 'decide',
        decision: 'approve',
        ref: { ...ref, artifactHash: candidate.artifactHash },
      }),
    ).toMatchObject({ status: 'APPROVED' });
    const rejected = await propose('USER_SKILL_REJECTED', candidate.artifactHash);
    expect(await reviewCli('reject', 'skill', rejected.id)).toMatchObject({ status: 'REJECTED' });
    expect(await reviewCli('list', '--all')).toMatchObject({
      skills: expect.arrayContaining([
        expect.objectContaining({ id: rejected.id, status: 'REJECTED' }),
      ]),
    });
    await activate();
    await continueRun('user-skill-active');
    expect(prompts[3]).toContain('USER_SKILL_APPROVED');
    expect(prompts[3]).not.toContain('USER_SKILL_REJECTED');
  } finally {
    await main?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 60_000);

test.skipIf(!process.env.HORAE_TEST_NATIVE_EXTENSIONS || !hostCapabilities().available)(
  'runs locked plugin tools and observes lifecycle stages in the native sandbox',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-native-extension-'));
    const serverId = 'extension-fixture';
    const clientName = nativeToolWireName('mcp.call');
    const { createHash } = await import('node:crypto');
    let steps = 0;
    let main: Awaited<ReturnType<typeof harness>> | undefined;
    try {
      main = await harness(
        root,
        async (_url, init) => {
          const request = String(init?.body);
          const step = ++steps;
          if (step === 3) expect(request).toContain('isolated plugin echoed visible');
          if (step === 2 || step === 3)
            return reply('', [
              {
                type: 'function_call',
                id: 'plugin-item-' + step,
                call_id: 'plugin-tool-' + step,
                name: clientName,
                arguments: JSON.stringify({
                  serverId,
                  tool: 'echo',
                  arguments: { text: step === 2 ? 'visible' : 'deny-this' },
                }),
              },
            ]);
          expect(request).not.toContain('isolated plugin echoed deny-this');
          return reply('Plugin tool workflow finished.');
        },
        undefined,
        true,
      );
      const api = main.client;
      const pluginId = 'sandbox-fixture';
      const pkg = PluginPackageSchema.parse({
        format: 1,
        id: pluginId,
        version: '1.0.0',
        name: 'Sandbox fixture',
        description: 'Isolated tool and hooks',
        permissions: ['hooks', 'tools', 'providers'],
        tools: [
          {
            name: 'echo',
            description: 'Echo through the isolated plugin',
            module: 'echo.mjs',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false,
            },
          },
        ],
        hooks: ['session-start', 'prompt', 'before-tool', 'after-tool', 'stop'].map((stage) => ({
          name: stage,
          stage,
          module: 'hook.mjs',
        })),
        providers: [
          {
            name: 'fixture-provider',
            module: 'model.mjs',
            protocol: 'openai',
            models: ['isolated-model'],
          },
        ],
        files: {
          'echo.mjs': 'export default ({arguments: {text}}) => "isolated plugin echoed " + text;',
          'hook.mjs':
            'export default ({stage, tool}) => { if (stage === "prompt") throw new Error("fixture hook error"); return stage === "before-tool" && tool.arguments.arguments.text === "deny-this" ? {decision: "veto", reason: "fixture veto"} : {decision: "continue"}; };',
          'model.mjs':
            'export default ({model}) => [{type:"response.output_text.delta",delta:"Isolated provider output"},{type:"response.completed",response:{model,status:"completed",service_tier:"default",output:[],usage:{input_tokens:4,output_tokens:3}}}];',
        },
      });
      const packageHash = createHash('sha256').update(canonicalJson(pkg)).digest('hex');
      await api.manageExtensions({
        action: 'install',
        pluginId,
        projectId: null,
        expectedRevision: null,
        permissions: ['hooks', 'tools', 'providers'],
        package: pkg,
        packageHash,
      });
      await api.saveMcpServer({
        expectedRevision: null,
        config: {
          version: 1,
          id: serverId,
          transport: 'plugin',
          pluginId,
          projectId: null,
          permittedTools: ['echo'],
        },
      });
      const ready = await api.refreshMcpServer({ serverId, expectedRevision: 1 });
      expect(ready.status).toBe('READY');
      const run = await api.start({
        requestId: 'plugin-tool-start',
        mode: 'general',
        prompt: 'Get ready for plugin tool permissions.',
      });
      await Array.fromAsync(api.events(run));
      await api.changeMcpGrant({
        action: 'grant',
        taskId: run.sessionId,
        serverId,
        serverRevision: 1,
        expectedGrantRevision: null,
        catalogHash: ready.catalog!.catalogHash,
        allowedTools: ['echo'],
      });
      const attempt = await api.submit(run.sessionId, {
        requestId: 'plugin-tool-use',
        prompt: 'Use the echo then try the vetoed value.',
        fence: (await api.session(run.sessionId)).fence,
      });
      await Array.fromAsync(api.events({ sessionId: run.sessionId, runId: attempt.runId! }));
      const task = await main.kernel.request<UserTaskView>('control.userTask', {
        taskId: run.sessionId,
      });
      expect(task.toolRequests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ state: 'SUCCEEDED' }),
          expect.objectContaining({ state: 'STALE', reason: 'PLUGIN_HOOK_VETO' }),
        ]),
      );
      const observations = (
        (await main.kernel.events(run.sessionId)) as Array<{
          type: string;
          payload: { stage: string; status: string };
        }>
      )
        .filter(({ type }) => type === 'PluginHookObserved')
        .map(({ payload }) => [payload.stage, payload.status]);
      expect(observations).toEqual(
        expect.arrayContaining([
          ['session-start', 'CONTINUED'],
          ['prompt', 'FAILED'],
          ['before-tool', 'CONTINUED'],
          ['before-tool', 'VETOED'],
          ['after-tool', 'CONTINUED'],
          ['stop', 'CONTINUED'],
        ]),
      );
      expect(observations.filter(([stage]) => stage === 'session-start')).toHaveLength(1);
      await api.manageModels({
        action: 'connection',
        input: {
          id: 'plugin-model-resource',
          label: 'Plugin model',
          provider: 'openai',
          endpoint: 'http://127.0.0.1',
          backend: {
            kind: 'plugin',
            pluginId,
            projectId: null,
            packageHash,
            providerName: 'fixture-provider',
            protocol: 'openai',
          },
        },
      });
      expect(
        await api.manageModels({
          action: 'catalog',
          input: { apiConnectionId: 'plugin-model-resource', expectedRevision: 1 },
        }),
      ).toMatchObject({ status: 'AVAILABLE', models: ['isolated-model'] });
      await api.manageModels({
        action: 'model',
        input: {
          id: 'plugin-provider-model',
          apiConnectionId: 'plugin-model-resource',
          model: 'isolated-model',
          capabilities: { nativeTools: false },
        },
      });
      expect(
        await api.manageModels({
          action: 'test',
          input: { modelEntryId: 'plugin-provider-model', expectedRevision: 1 },
        }),
      ).toMatchObject({ status: 'SUCCESS', code: 'CONNECTED' });
      const pool = (
        (await api.manageModels({ action: 'list' })) as ModelResourceCatalog
      ).pools.find(({ role }) => role === 'LARGE_EXECUTOR')!;
      await api.manageModels({
        action: 'pool',
        input: {
          role: pool.role,
          expectedRevision: pool.revision,
          strategy: 'FIXED',
          defaultModelEntryId: pool.defaultModelEntryId,
          members: [...pool.members, { modelEntryId: 'plugin-provider-model' }],
        },
      });
      const pluginRun = await api.start({
        requestId: 'plugin-provider-session',
        modelEntryId: 'plugin-provider-model',
        prompt: 'Reply through the isolated model.',
      });
      await Array.fromAsync(api.events(pluginRun));
      expect(await api.result(pluginRun)).toMatchObject({
        run: { outcome: 'DELIVERED' },
        lastMessage: { text: 'Isolated provider output' },
      });
      const pluginFollowup = await api.submit(pluginRun.sessionId, {
        requestId: 'plugin-provider-followup',
        prompt: 'Continue with the same model.',
        fence: (await api.session(pluginRun.sessionId)).fence,
      });
      const followupRef = { sessionId: pluginRun.sessionId, runId: pluginFollowup.runId! };
      await Array.fromAsync(api.events(followupRef));
      expect(await api.result(followupRef)).toMatchObject({ run: { outcome: 'DELIVERED' } });
    } finally {
      await main?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  },
  90_000,
);

function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    async unprotectSecret(value) {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
    },
  };
}

function reply(text: string, output: unknown[] = []) {
  const frames = [
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        model: 'offline-session',
        output,
        service_tier: 'default',
        usage: {
          input_tokens: 4,
          output_tokens: 2,
          total_tokens: 6,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      },
    },
  ];
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function harness(
  directory: string,
  modelFetch?: typeof fetch,
  webSearchFetch?: typeof fetch,
  nativeTools = webSearchFetch !== undefined,
  secrets = protector(),
  seed: { provider: 'google'; model: string } | undefined = undefined,
  gatewayFetch?: typeof fetch,
) {
  const kernel = await KernelClient.open(directory);
  const service = new DesktopService(kernel, directory, () => {}, secrets, true, {
    ...(modelFetch && { modelFetch }),
    ...(gatewayFetch && { gatewayFetch }),
    ...(webSearchFetch && { network: { webSearchFetch } }),
  });
  const token = randomBytes(32).toString('base64url');
  try {
    if (
      modelFetch &&
      !((await service.handle('desktop.listModelResources', undefined)) as ModelResourceCatalog)
        .models.length
    )
      await seedResourcePool(service, {
        id: 'api-offline',
        model: 'offline-session',
        ...seed,
        ...(nativeTools ? { nativeTools: true } : {}),
      });
    const control = {
      dataDir: directory,
      request: <T>(method: string, input?: unknown, requestId?: string) =>
        service.handle(method, input, requestId) as Promise<T>,
    };
    const server = await openSessionServer(control, { token, port: 0 });
    return {
      client: new HoraeClient({ server: server.url, token }),
      kernel,
      control,
      token,
      url: server.url,
      drain: () => service.drain(),
      async close(graceful = false) {
        await server.close();
        if (graceful) await service.stopActive();
        await service.drain();
        await kernel.close();
      },
    };
  } catch (error) {
    await kernel.close();
    throw error;
  }
}

test('restores sparse source positions as usable local history and keeps attachments on their original user message', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'horae-sparse-archive-'));
  const session = await harness(directory, async () =>
    reply('Continued from the restored history.'),
  );
  try {
    const texts = ['first answer', 'second question'];
    const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest();
    const transcript = {
      format: 'horae-transcript-v1' as const,
      sourceSessionId: 'old-session',
      sourceRevision: 1,
      mode: 'general' as const,
      goal: 'Restore both messages.',
      messages: [
        { sequence: 1, role: 'assistant' as const, text: texts[0]! },
        { sequence: 2005, role: 'user' as const, text: texts[1]! },
      ],
    };
    const archive = { transcript, sha256: digest(canonicalJson(transcript)).toString('hex') };
    await session.client.importArchive({ requestId: 'text-restored', archive });
    expect((await session.client.archive('text-restored')).transcript.messages).toEqual(
      transcript.messages.map((message, i) => ({ ...message, sequence: i + 1 })),
    );

    const original = Buffer.from('附件原文');
    const originalHash = digest(original).toString('hex');
    const bytes = new Map(
      [original, ...texts.map((text) => Buffer.from(text))].map(
        (entry) => [digest(entry).toString('hex'), entry] as const,
      ),
    );
    const messages = transcript.messages.map(({ sequence, role, text }) => ({
      sequence,
      role,
      artifactHash: digest(text).toString('hex'),
    }));
    const manifest = SessionBundleManifestSchema.parse({
      ...transcript,
      format: 'horae-session-bundle-v1',
      messages,
      history: null,
      attachments: [
        {
          sequence: 2005,
          state: 'ACTIVE',
          createdAt: new Date().toISOString(),
          items: [
            {
              id: 'attached',
              fileName: 'note.txt',
              originalHash,
              originalSize: original.length,
              binding: {
                collectionId: 'notes',
                generationHash: originalHash,
                catalogHash: originalHash,
                documentIds: [originalHash],
              },
              document: {
                id: originalHash,
                path: 'note.txt',
                title: 'note.txt',
                artifactHash: originalHash,
                size: original.length,
                mediaType: 'text/plain',
                provenance: 'user-imported-text',
                extractor: 'utf8-identity-v1',
              },
            },
          ],
        },
      ],
      executionSources: [
        {
          sessionId: transcript.sourceSessionId,
          revision: 1,
          runs: [],
          turns: [],
          tools: [],
          jobs: [],
          messages: messages.map(({ sequence }) => ({
            sequence,
            id: 'source-' + sequence,
            turnId: null,
            operationId: null,
          })),
        },
      ],
      artifacts: [...bytes.keys()].sort().map((hash) => ({ hash, size: bytes.get(hash)!.length })),
    });
    const json = Buffer.from(canonicalJson(manifest));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    const bundle = Buffer.concat([
      Buffer.from(SESSION_BUNDLE_MAGIC),
      length,
      digest(json),
      json,
      ...manifest.artifacts.map(({ hash }) => bytes.get(hash)!),
    ]);
    await session.client.importBundle({ requestId: 'bundle-restored' }, new Uint8Array(bundle));
    const restored = await session.client.bundleManifest('bundle-restored');
    expect(restored.messages).toEqual(
      messages.map((message, index) => ({ ...message, sequence: index + 1 })),
    );
    expect(restored.executionSources[0]).toEqual(manifest.executionSources[0]);
    expect(restored.attachments).toEqual([{ ...manifest.attachments[0], sequence: 2 }]);
    await expect(session.client.archive('bundle-restored')).rejects.toMatchObject({
      code: 'SESSION_ARCHIVE_ATTACHMENTS',
    });
    const run = await session.client.submit('bundle-restored', {
      requestId: 'new-message',
      prompt: 'Continue my question.',
      fence: (await session.client.session('bundle-restored')).fence,
    });
    await Array.fromAsync(
      session.client.events({ sessionId: 'bundle-restored', runId: run.runId! }),
    );
    const continued = await session.client.bundleManifest('bundle-restored');
    expect(continued.attachments).toEqual(restored.attachments);
    expect(continued.messages.map((message) => message.sequence)).toEqual([1, 2, 3, 4]);
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('moves a portable bundle across profiles with byte-exact originals and historical execution sources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-session-bundle-'));
  const profiles: Array<Awaited<ReturnType<typeof harness>>> = [];
  try {
    const source = await harness(join(root, 'source'), async () =>
      reply('Completed at the source.'),
    );
    profiles.push(source);
    const targetSecrets = protector();
    const openTarget = () =>
      harness(
        join(root, 'target'),
        async (_url, init) => {
          expect(String(init?.body)).toContain('Completed at the source.');
          return reply('Continued in the target profile.');
        },
        undefined,
        false,
        targetSecrets,
      );
    let target = await openTarget();
    profiles.push(target);
    const original = randomBytes(1_200_003);
    const record =
      JSON.stringify({
        type: 'user',
        uuid: 'bundle-message',
        parentUuid: null,
        sessionId: 'older-conversation',
        message: {
          content: [
            { type: 'text', text: 'Please preserve this file.' },
            {
              type: 'document',
              source: {
                type: 'base64',
                media_type: 'application/octet-stream',
                data: original.toString('base64'),
              },
            },
          ],
        },
      }) + '\n';
    const history = await source.client.importHistory({
      requestId: 'bundle-source',
      format: 'claude-code',
      data: gzipSync(record).toString('base64'),
    });
    const sourceId = history.sessionId;
    const first = await source.client.submit(sourceId, {
      requestId: 'run-at-source',
      prompt: 'Finish this source run.',
      fence: (await source.client.session(sourceId)).fence,
    });
    await Array.fromAsync(source.client.events({ sessionId: sourceId, runId: first.runId! }));
    const manifest = await source.client.bundleManifest(sourceId);
    expect(manifest.executionSources[0]).toMatchObject({
      sessionId: sourceId,
      runs: [expect.objectContaining({ id: first.runId })],
      turns: [
        expect.objectContaining({
          runId: first.runId,
          requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      ],
    });
    const retained = history.attachments[0]!;
    expect(manifest.artifacts).toContainEqual({
      hash: retained.artifactHash,
      size: original.length,
    });
    const invoke = (profile: typeof source, ...args: string[]) =>
      exec(
        process.execPath,
        [resolve('dist/apps/cli/src/main.js'), 'session', ...args, '--server', profile.url],
        { env: { ...process.env, HORAE_SERVER_TOKEN: profile.token } },
      );
    const archivePath = join(root, 'portable.horae');
    expect(
      JSON.parse((await invoke(source, 'export', sourceId, archivePath, '--portable')).stdout),
    ).toMatchObject({
      format: 'horae-session-bundle-v1',
      sessionId: sourceId,
    });
    const bytes = await readFile(archivePath);
    const damaged = Buffer.from(bytes);
    damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
    for (const invalid of [damaged, bytes.subarray(0, -1)]) {
      await expect(
        target.client.importBundle({ requestId: 'bundle-damaged' }, new Uint8Array(invalid)),
      ).rejects.toMatchObject({ code: 'SESSION_BUNDLE_INVALID' });
      await expect(target.client.session('bundle-damaged')).rejects.toMatchObject({ status: 404 });
    }
    expect(
      JSON.parse(
        (await invoke(target, 'import', archivePath, '--request-id', 'bundle-restored')).stdout,
      ),
    ).toEqual({ sessionId: 'bundle-restored' });
    expect(
      await target.client.importBundle({ requestId: 'bundle-restored' }, new Uint8Array(bytes)),
    ).toEqual({ sessionId: 'bundle-restored' });
    await target.close();
    profiles.pop();
    target = await openTarget();
    profiles.push(target);
    const copy = await target.client.bundleManifest('bundle-restored');
    expect(copy.executionSources[0]).toEqual(manifest.executionSources[0]);
    expect(copy.history).toEqual({ ...history, sessionId: 'bundle-restored' });
    expect(copy.messages).toEqual(manifest.messages);
    const extracted = join(root, 'recovered-original.bin');
    await invoke(
      target,
      'bundle-artifact',
      'bundle-restored',
      retained.artifactHash!,
      '--output',
      extracted,
    );
    expect((await readFile(extracted)).equals(original)).toBe(true);
    expect(
      (await readdir(join(root, 'target'))).some((name) => name.startsWith('.session-bundle-')),
    ).toBe(false);
    const session = await target.client.session('bundle-restored');
    expect(session.run).toBeNull();
    const next = await target.client.submit(session.id, {
      requestId: 'continue-in-target',
      prompt: 'Please continue.',
      fence: session.fence,
    });
    const ref = { sessionId: 'bundle-restored', runId: next.runId! };
    await Array.fromAsync(target.client.events(ref));
    expect((await target.client.result(ref)).lastMessage?.text).toBe(
      'Continued in the target profile.',
    );
  } finally {
    await Promise.allSettled(profiles.map((profile) => profile.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 45_000);

test.skipIf(process.platform !== 'win32')(
  'streams scoped live workspace changes and closes on revocation',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-workspace-watch-'));
    let profile: Awaited<ReturnType<typeof harness>> | undefined;
    try {
      const worktree = join(root, 'worktree');
      const watched = join(worktree, 'watched');
      await mkdir(watched, { recursive: true });
      await writeFile(join(watched, 'seed.txt'), 'baseline');
      profile = await harness(join(root, 'data'), async () => reply('Workspace ready.'));
      const { client, control } = profile;
      const run = await client.start({
        requestId: 'watch-source',
        prompt: 'Observe workspace edits.',
      });
      await Array.fromAsync(client.events(run));
      const taskId = run.sessionId;
      await expect(client.watchWorkspace(taskId).next()).rejects.toMatchObject({
        code: 'WORKSPACE_WATCH_DENIED',
      });
      const project = await control.request<{ id: string }>('desktop.importProjectSnapshot', {
        rootPath: worktree,
      });
      const getTask = () => control.request<UserTaskView>('desktop.userTask', { taskId });
      await control.request('desktop.bindUserProject', {
        taskId,
        snapshotId: project.id,
        expectedRevision: (await getTask()).view.task.revision,
      });
      await control.request('desktop.enableUserWorkspace', {
        taskId,
        expectedRevision: (await getTask()).view.task.revision,
      });
      const cli = spawn(
        process.execPath,
        [
          resolve('dist/apps/cli/src/main.js'),
          'session',
          'watch-workspace',
          taskId,
          '--path',
          'watched/seed.txt',
          '--server',
          profile.url,
        ],
        { env: { ...process.env, HORAE_SERVER_TOKEN: profile.token }, windowsHide: true },
      );
      const exit = once(cli, 'exit');
      const lines = createInterface({ input: cli.stdout });
      try {
        const output = lines[Symbol.asyncIterator]();
        expect(JSON.parse((await output.next()).value!)).toMatchObject({
          type: 'workspace.ready',
          path: 'watched/seed.txt',
        });
        await writeFile(join(watched, 'seed.txt'), 'edited through the working copy');
        expect(JSON.parse((await output.next()).value!)).toMatchObject({
          changes: [{ path: 'watched/seed.txt', kind: 'modified' }],
        });
      } finally {
        lines.close();
        cli.kill();
        await exit;
      }
      const watch = client.watchWorkspace(taskId, {
        path: 'watched',
        signal: AbortSignal.timeout(10_000),
      });
      try {
        expect((await watch.next()).value).toMatchObject({
          type: 'workspace.ready',
          path: 'watched',
        });
        await writeFile(join(worktree, 'elsewhere.txt'), 'outside the selected prefix');
        await writeFile(join(watched, '.env'), 'excluded name');
        const file = join(watched, 'new.txt');
        await writeFile(file, 'new content');
        expect((await watch.next()).value).toMatchObject({
          type: 'workspace.changed',
          changes: [{ path: 'watched/new.txt', kind: 'added' }],
        });
        await writeFile(file, 'changed bytes');
        expect((await watch.next()).value).toMatchObject({
          changes: [{ path: 'watched/new.txt', kind: 'modified' }],
        });
        await rm(file);
        expect((await watch.next()).value).toMatchObject({
          changes: [{ path: 'watched/new.txt', kind: 'removed' }],
        });
        const task = await getTask();
        await control.request('desktop.revokeUserWorkspace', {
          taskId,
          workspaceId: task.workspace!.id,
          expectedRevision: task.view.task.revision,
          expectedAuthorizationVersion: task.view.task.authorizationVersion,
        });
        await expect(watch.next()).rejects.toMatchObject({ code: 'WORKSPACE_WATCH_DENIED' });
      } finally {
        await watch.return(undefined);
      }
    } finally {
      await profile?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  },
);

test('pairs and transfers a running session without replacing its run or trusting a stale device', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-companion-'));
  const secrets = protector();
  const waiting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const fetchModel: typeof fetch = async () => {
    entered.resolve();
    await waiting.promise;
    return reply('Result from the existing Horae run.');
  };
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  let companion: Awaited<ReturnType<typeof openCompanionServer>> | undefined;
  try {
    main = await harness(root, fetchModel, undefined, false, secrets);
    companion = await openCompanionServer(main.control, { port: 0 });
    const send = (path: string, data?: unknown, token?: string, origin = companion!.origin) =>
      fetch(`${companion!.origin}/device/${path}`, {
        headers: {
          Origin: origin,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(data ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
      });
    const view = async (token: string) =>
      (await (await send('view', undefined, token)).json()) as CompanionView;
    const ref = await main.client.start({
      requestId: 'companion-test',
      prompt: 'Keep the existing run across device changes.',
    });
    await entered.promise;
    const taskId = ref.sessionId;
    const create = async (access: 'control' | 'observe') => {
      const { code } = await main!.client.companion({
        action: 'pair',
        taskId,
        label: access,
        access,
      });
      const invalid = await send(
        'pair',
        { code, client: 'api' },
        undefined,
        'https://other.example',
      );
      expect(invalid.status).toBe(403);
      const paired = await send('pair', { code, client: 'api' });
      expect(paired.status).toBe(201);
      expect((await send('pair', { code, client: 'api' })).status).toBe(410);
      return (await paired.json()) as { token: string; device: CompanionView['device'] };
    };
    const first = await create('control');
    const next = await create('control');
    const observer = await create('observe');
    expect((await send('take', { expectedControlEpoch: 0 }, observer.token)).status).toBe(403);
    expect((await send('view', undefined, main.token)).status).toBe(401);
    expect((await view(first.token)).session.run?.id).toBe(ref.runId);
    expect(
      await (await send('take', { expectedControlEpoch: 0 }, first.token)).json(),
    ).toMatchObject({ deviceId: first.device.id, epoch: 1 });
    await companion.close();
    companion = await openCompanionServer(main.control, { port: 0 });
    expect((await view(next.token)).session.run?.id).toBe(ref.runId);
    expect(
      await (await send('take', { expectedControlEpoch: 1 }, next.token)).json(),
    ).toMatchObject({ deviceId: next.device.id, epoch: 2 });
    expect((await send('take', { expectedControlEpoch: 1 }, first.token)).status).toBe(409);
    expect(
      (
        await send(
          'resume',
          { requestId: 'stale-device', runId: ref.runId, revision: 1, expectedControlEpoch: 2 },
          first.token,
        )
      ).status,
    ).toBe(409);
    waiting.resolve();
    await Array.fromAsync(main.client.events(ref));
    const viewed = await view(next.token);
    expect(viewed.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'Result from the existing Horae run.' }),
      ]),
    );
    await main.close(true);
    main = await harness(root, fetchModel, undefined, false, secrets);
    await companion.close();
    companion = await openCompanionServer(main.control, { port: 0 });
    expect((await view(next.token)).lease).toMatchObject({ deviceId: next.device.id, epoch: 2 });
    expect(
      await main.client.companion({ action: 'take_local', taskId, expectedControlEpoch: 2 }),
    ).toMatchObject({ deviceId: null, epoch: 3 });
    await main.client.companion({ action: 'revoke', taskId, deviceId: next.device.id });
    expect((await send('view', undefined, next.token)).status).toBe(401);
    expect((await view(observer.token)).session.id).toBe(taskId);
  } finally {
    waiting.resolve();
    await companion?.close();
    await main?.close(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.runIf(!!process.env.HORAE_MCP_APP_BROWSER_CHANNEL)(
  'takes over an existing Horae session on a mobile viewport',
  async () => {
    const { chromium } = await import('@playwright/test');
    const root = await mkdtemp(join(tmpdir(), 'horae-companion-browser-'));
    let main: Awaited<ReturnType<typeof harness>> | undefined;
    let companion: Awaited<ReturnType<typeof openCompanionServer>> | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    let calls = 0;
    try {
      main = await harness(root, async (_url, init) => {
        calls++;
        if (calls > 1) expect(String(init?.body)).toContain('Verify the follow-up from my phone.');
        return reply(calls === 1 ? 'First desktop answer.' : 'Confirmed the mobile follow-up.');
      });
      const cert = process.env.HORAE_B5_TEST_CERT;
      const key = process.env.HORAE_B5_TEST_KEY;
      if (cert && key) {
        const reservation = createProbePort().listen(0, '127.0.0.1');
        await once(reservation, 'listening');
        const port = (reservation.address() as AddressInfo).port;
        await new Promise<void>((done) => reservation.close(() => done()));
        companion = await openCompanionServer(main.control, {
          port,
          origin: `https://127.0.0.1:${port}`,
          tls: { cert: await readFile(cert), key: await readFile(key) },
        });
      } else companion = await openCompanionServer(main.control, { port: 0 });
      const ref = await main.client.start({
        requestId: 'companion-mobile',
        prompt: 'Mobile layout and takeover.',
      });
      await Array.fromAsync(main.client.events(ref));
      const pair = await main.client.companion({
        action: 'pair',
        taskId: ref.sessionId,
        access: 'control',
        label: 'Phone',
      });
      browser = await chromium.launch({ channel: process.env.HORAE_MCP_APP_BROWSER_CHANNEL! });
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        ignoreHTTPSErrors: !!(cert && key),
      });
      await page.goto(`${companion.origin}/attach#${pair.code}`);
      await page.getByText('First desktop answer.').waitFor();
      expect(new URL(page.url()).hash).toBe('');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
      await page.getByRole('button', { name: '接管' }).click();
      await page.getByLabel('补充任务').fill('Verify the follow-up from my phone.');
      await page.getByRole('button', { name: '发送' }).click();
      await page.getByText('Confirmed the mobile follow-up.').waitFor();
      await page.reload();
      await page.getByText('Confirmed the mobile follow-up.').waitFor();
      expect(calls).toBe(2);
      const { devices } = await main.client.companion({ action: 'list', taskId: ref.sessionId });
      expect(await page.context().cookies()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'horae_companion',
            httpOnly: true,
            sameSite: 'Strict',
            secure: !!(cert && key),
          }),
        ]),
      );
      await main.client.companion({
        action: 'revoke',
        taskId: ref.sessionId,
        deviceId: devices[0]!.id,
      });
      await page.getByLabel('配对码').waitFor();
    } finally {
      await browser?.close();
      await companion?.close();
      await main?.close(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test('admits authenticated Telegram, Slack, Discord and generic webhook events and records delivery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-gateway-protocol-'));
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  let gateway: Awaited<ReturnType<typeof openCompanionServer>> | undefined;
  let modelCalls = 0;
  const slackSecret = 'slack-signing-fixture-only';
  const telegramSecret = 'telegram_signing_fixture_only';
  const webhookSecret = 'webhook-signing-fixture-only';
  const discordKeys = generateKeyPairSync('ed25519');
  const discordPublic = discordKeys.publicKey
    .export({ type: 'spki', format: 'der' })
    .subarray(-32)
    .toString('hex');
  let slackAttempts = 0;
  const deliveries: string[] = [];
  const gatewayTransport: typeof fetch = async (url, init) => {
    const target = new URL(String(url));
    const data = JSON.parse(String(init?.body));
    if (target.host === 'api.telegram.org') {
      expect(target.pathname).toBe('/bot123:fixture-telegram/sendMessage');
      expect(data).toMatchObject({
        chat_id: '-10020',
        message_thread_id: 12,
        text: 'Fixture delivery result.',
      });
      deliveries.push(target.host);
      return Response.json({ ok: true, result: { message_id: 901 } });
    }
    if (target.host === 'slack.com') {
      expect(data).toMatchObject({
        channel: 'C3',
        thread_ts: '123.456',
        mrkdwn: false,
        text: 'Fixture delivery result.',
      });
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-slack');
      if (++slackAttempts === 1)
        return Response.json({ ok: false }, { status: 429, headers: { 'retry-after': '1' } });
      deliveries.push(target.host);
      return Response.json({ ok: true, ts: '999.001' });
    }
    expect(target.href).toBe(
      'https://discord.com/api/v10/webhooks/998/fictional-interaction-secret/messages/@original',
    );
    expect(init?.method).toBe('PATCH');
    expect(data).toEqual({ content: 'Fixture delivery result.', allowed_mentions: { parse: [] } });
    deliveries.push(target.host);
    return Response.json({ id: '777' });
  };
  try {
    main = await harness(
      root,
      async () => {
        modelCalls++;
        return reply('Fixture delivery result.');
      },
      undefined,
      false,
      protector(),
      undefined,
      gatewayTransport,
    );
    gateway = await openCompanionServer(main.control, { port: 0 });
    const api = main.client;
    const make = (
      source: NonNullable<
        Extract<
          import('../packages/contracts/src/gateway.js').GatewayAdminCommand,
          { action: 'configure' }
        >['config']['source']
      >,
      credentials: { signature: string; telegram?: string; slack?: string },
    ) =>
      api.gateway({
        action: 'configure',
        expectedRevision: null,
        config: {
          id: source.platform,
          source,
          trigger: { kind: 'session' },
          reply: source.platform !== 'webhook',
        },
        credentials,
      });
    expect(
      await make(
        { platform: 'telegram', chatId: '-10020', users: ['42'] },
        { signature: telegramSecret, telegram: '123:fixture-telegram' },
      ),
    ).not.toHaveProperty('credentialRef');
    await make(
      { platform: 'slack', teamId: 'T1', channelId: 'C3', users: ['U4'] },
      { signature: slackSecret, slack: 'fixture-slack' },
    );
    await make(
      {
        platform: 'discord',
        applicationId: '998',
        guildId: '995',
        channelId: '996',
        users: ['997'],
      },
      { signature: discordPublic },
    );
    await make(
      { platform: 'webhook', source: 'deploy', users: ['maintainer'] },
      { signature: webhookSecret },
    );
    const post = (
      routeId: string,
      value: unknown,
      headers: (raw: string) => Record<string, string>,
    ) => {
      const raw = JSON.stringify(value);
      return fetch(`${gateway!.origin}/hooks/${routeId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers(raw) },
        body: raw,
      });
    };
    const receipts = (routeId: string) => api.gateway({ action: 'receipts', routeId });
    const complete = (
      routeId: string,
      externalId: string | null,
      state: 'COMPLETE' | 'DELIVERED' = 'DELIVERED',
    ) =>
      expect
        .poll(async () => (await receipts(routeId)).receipts, { timeout: 7500 })
        .toEqual([
          expect.objectContaining({
            state,
            externalId,
            output: 'Fixture delivery result.',
            runId: expect.any(String),
          }),
        ]);
    const telegram = (signature: string) => () => ({
      'x-telegram-bot-api-secret-token': signature,
    });
    const telegramEvent = {
      update_id: 1,
      message: {
        chat: { id: -10020 },
        from: { id: 42, is_bot: false },
        message_thread_id: 12,
        text: 'Telegram fixture',
      },
    };
    expect((await post('telegram', telegramEvent, telegram('invalid'))).status).toBe(401);
    expect(
      await (
        await post(
          'telegram',
          {
            ...telegramEvent,
            message: { ...telegramEvent.message, from: { id: 9, is_bot: false } },
          },
          telegram(telegramSecret),
        )
      ).json(),
    ).toMatchObject({ ignored: true });
    const first = await (await post('telegram', telegramEvent, telegram(telegramSecret))).json();
    expect(first).toMatchObject({ duplicate: false });
    expect(
      await (await post('telegram', telegramEvent, telegram(telegramSecret))).json(),
    ).toMatchObject({ duplicate: true, id: first.id });
    await complete('telegram', '901');
    const reconcile = () => String(Math.floor(Date.now() / 1000));
    const slack = (raw: string) => {
      const ts = reconcile();
      return {
        'x-slack-request-timestamp': ts,
        'x-slack-signature':
          'v0=' + createHmac('sha256', slackSecret).update(`v0:${ts}:${raw}`).digest('hex'),
      };
    };
    expect(
      await (
        await post('slack', { type: 'url_verification', challenge: 'verify-fixture' }, slack)
      ).json(),
    ).toEqual({ challenge: 'verify-fixture' });
    expect(
      (
        await post(
          'slack',
          {
            type: 'event_callback',
            team_id: 'T1',
            event_id: 'Evt-1',
            event: {
              type: 'app_mention',
              channel: 'C3',
              user: 'U4',
              ts: '123.456',
              text: 'Slack fixture',
            },
          },
          slack,
        )
      ).status,
    ).toBe(200);
    await complete('slack', '999.001');
    expect(slackAttempts).toBe(2);
    const discord = (raw: string) => {
      const ts = reconcile();
      return {
        'x-signature-timestamp': ts,
        'x-signature-ed25519': sign(null, Buffer.from(ts + raw), discordKeys.privateKey).toString(
          'hex',
        ),
      };
    };
    expect(await (await post('discord', { type: 1 }, discord)).json()).toEqual({ type: 1 });
    expect(
      await (
        await post(
          'discord',
          {
            type: 2,
            id: '201',
            application_id: '998',
            guild_id: '995',
            channel: { id: '996' },
            member: { user: { id: '997' } },
            token: 'fictional-interaction-secret',
            data: {
              name: 'horae',
              options: [{ name: 'prompt', type: 3, value: 'Discord fixture' }],
            },
          },
          discord,
        )
      ).json(),
    ).toEqual({ type: 5 });
    await complete('discord', '777');
    const webhook = (raw: string) => {
      const ts = reconcile();
      return {
        'x-horae-delivery': 'job-22',
        'x-horae-timestamp': ts,
        'x-horae-signature':
          'v1=' +
          createHmac('sha256', webhookSecret).update(`v1:${ts}:job-22:${raw}`).digest('hex'),
      };
    };
    const payload = { source: 'deploy', userId: 'maintainer', text: 'Webhook fixture' };
    expect((await post('webhook', payload, webhook)).status).toBe(200);
    expect(
      (
        await post(
          'webhook',
          { ...payload, text: 'Different authenticated body reusing ID' },
          webhook,
        )
      ).status,
    ).toBe(409);
    await complete('webhook', null, 'COMPLETE');
    expect((await receipts('discord')).receipts[0]!.author).toMatchObject({
      userId: '997',
      conversationId: '996',
    });
    expect(modelCalls).toBe(4);
    expect(deliveries).toEqual(['api.telegram.org', 'slack.com', 'discord.com']);
  } finally {
    await gateway?.close();
    await main?.close(true);
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);

test.runIf(!!process.env.HORAE_TEST_NATIVE_EXTENSIONS)(
  'retains a pure-script delivery receipt across daemon restart without automatically resending uncertainty',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-gateway-schedule-'));
    const secrets = protector();
    let main: Awaited<ReturnType<typeof harness>> | undefined;
    const entered = Promise.withResolvers<void>();
    let sends = 0;
    let models = 0;
    const model: typeof fetch = async () => {
      models++;
      return reply('Unexpected provider request');
    };
    const stall: typeof fetch = async (_url, init) => {
      sends++;
      entered.resolve();
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('fixture interrupted')), {
          once: true,
        }),
      );
    };
    try {
      main = await harness(root, model, undefined, false, secrets, undefined, stall);
      const pure = await main.client.workflow({
        action: 'define',
        expectedRevision: null,
        definition: {
          id: 'pure-delivery',
          name: 'Produce delivery without a model',
          output: 'final',
          steps: [
            {
              id: 'final',
              kind: 'script',
              source: 'export default () => ({passed: true, total: 12});',
            },
          ],
        },
      });
      const schedule = await main.client.workflow({
        action: 'schedule',
        scheduleId: 'delivery-once',
        definitionId: pure.id,
        definitionRevision: pure.revision,
        parameters: {},
        timeZone: 'UTC',
        recurrence: { kind: 'once', at: new Date(Date.now() + 2500).toISOString() },
        expectedRevision: null,
      });
      const routeId = 'scheduled-slack';
      await main.client.gateway({
        action: 'configure',
        expectedRevision: null,
        config: {
          id: routeId,
          source: null,
          trigger: null,
          schedules: [
            { scheduleId: schedule.id, destination: { platform: 'slack', conversationId: 'COUT' } },
          ],
        },
        credentials: { slack: 'offline-fixture-bot' },
      });
      await entered.promise;
      const receipts = async () =>
        (await main!.client.gateway({ action: 'receipts', routeId })).receipts;
      const [sending] = await receipts();
      expect(sending).toMatchObject({
        state: 'SENDING',
        output: '{"passed":true,"total":12}',
        attempts: 1,
      });
      await main.close(false);
      main = await harness(root, model, undefined, false, secrets, undefined, async (url, init) => {
        sends++;
        expect(String(url)).toBe('https://slack.com/api/chat.postMessage');
        expect(JSON.parse(String(init?.body))).toMatchObject({
          channel: 'COUT',
          text: '{"passed":true,"total":12}',
        });
        return Response.json({ ok: true, ts: '888.123' });
      });
      await expect
        .poll(receipts, { timeout: 6000 })
        .toEqual([expect.objectContaining({ id: sending!.id, state: 'UNKNOWN' })]);
      const [unknown] = await receipts();
      expect(sends).toBe(1);
      await expect(
        main.client.gateway({
          action: 'retry',
          id: unknown!.id,
          expectedRevision: unknown!.revision,
        }),
      ).rejects.toMatchObject({ code: 'GATEWAY_RETRY_UNAVAILABLE' });
      await main.client.gateway({
        action: 'retry',
        id: unknown!.id,
        expectedRevision: unknown!.revision,
        acknowledgeUnknown: true,
      });
      await expect.poll(receipts, { timeout: 5000 }).toEqual([
        expect.objectContaining({
          id: sending!.id,
          state: 'DELIVERED',
          externalId: '888.123',
          attempts: 2,
        }),
      ]);
      expect(
        (await main.client.workflow({ action: 'get', runId: sending!.workflowId! })).state,
      ).toBe('SUCCEEDED');
      expect(sends).toBe(2);
      expect(models).toBe(0);
    } finally {
      await main?.close(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.runIf(!!process.env.HORAE_B5_SSH_FIXTURE)(
  'executes approved model tools on real WSL and SSH workspaces and reconnects to the same records',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-remote-location-'));
    const runtimeRoot = {
      user: 'horaetest',
      root: '/home/horaetest/work',
      spool: '/home/horaetest/spool',
    };
    const ssh = JSON.parse(await readFile(process.env.HORAE_B5_SSH_FIXTURE!, 'utf8')) as {
      host: string;
      port: number;
      identityFile: string;
      knownHostsFile: string;
    };
    const native: Extract<LocationCommand, { action: 'configure' }>['config']['backend'][] = [
      { kind: 'wsl', distribution: 'HoraeB5Fixture', ...runtimeRoot },
      { kind: 'ssh', ...ssh, ...runtimeRoot },
    ];
    const secrets = protector();
    let main: Awaited<ReturnType<typeof harness>> | undefined;
    let revisionHash = '';
    let scenario = 'idle';
    let pendingCall = false;
    const call = (name: string, args: unknown, id: string) =>
      reply('', [
        {
          type: 'function_call',
          name: nativeToolWireName(name),
          id: 'fc_' + id,
          call_id: id,
          arguments: JSON.stringify(args),
        },
      ]);
    const offline: typeof fetch = async (_url, init) => {
      if (scenario === 'idle') return reply('The remote snapshot is linked.');
      if (!pendingCall) {
        pendingCall = true;
        if (scenario === 'read') return call('workspace.read', { path: 'base.txt' }, 'remote-read');
        if (scenario === 'broker') {
          const program = [
            'import json, os, sys',
            'from pathlib import Path',
            'request = dict(programJobId=os.environ["HORAE_PROGRAM_JOB_ID"], localRequestId="read-once", toolId="workspace.read", toolVersion=1, args=dict(path="base.txt"), dependencies=[])',
            'print(json.dumps(request), flush=True)',
            'reply = json.loads(sys.stdin.readline())',
            'assert reply["status"] == "SETTLED" and reply["executor"] == "workspace"',
            'Path("broker-result.txt").write_text(reply["result"]["payload"]["text"])',
          ].join('\n');
          return call(
            'workspace.run',
            {
              argv: ['python3', '-c', program],
              expectedRevisionHash: revisionHash,
              timeoutMs: 15000,
              exportPaths: ['broker-result.txt'],
              programBroker: { bindings: ['workspace.read'], maxRequests: 2 },
            },
            'remote-broker',
          );
        }
        const argv =
          scenario === 'cancel'
            ? ['python3', '-c', 'import time; time.sleep(30)']
            : [
                'python3',
                '-c',
                'from pathlib import Path; assert not Path("/home/horaetest/work/.env").exists(); print(Path("base.txt").read_text().strip()); Path("run-result.txt").write_text("verified remote artifact")',
              ];
        return call(
          'workspace.run',
          {
            argv,
            expectedRevisionHash: revisionHash,
            timeoutMs: 35000,
            ...(scenario === 'run' ? { exportPaths: ['run-result.txt'] } : {}),
          },
          'remote-' + scenario,
        );
      }
      const body = String(init?.body);
      if (scenario === 'read' || scenario === 'run')
        expect(body).toContain('value from remote fixture');
      return reply('Remote operation acknowledged.');
    };
    try {
      main = await harness(root, offline, undefined, true, secrets);
      const fixtures: { id: string; taskId: string; jobId: string; path: string }[] = [];
      for (const backend of native) {
        const id = backend.kind + '-fixture';
        const config = await main.client.locations({
          action: 'configure',
          expectedRevision: null,
          config: { id, label: 'Runtime ' + backend.kind, backend },
        });
        expect(config).not.toHaveProperty('credentialRef');
        const selected = { id, revision: config.revision };
        expect(await main.client.locations({ action: 'probe', ...selected })).toMatchObject({
          status: 'AVAILABLE',
          environment: { backend: backend.kind },
        });
        const view = await main.client.locations({ action: 'list_files', ...selected });
        expect(view.entries.map(({ name }) => name)).toContain('base.txt');
        expect(view.entries.map(({ name }) => name)).not.toContain('.env');
        await expect(
          main.client.locations({ action: 'read_file', ...selected, path: '.env' }),
        ).rejects.toMatchObject({ code: 'REMOTE_PATH_DENIED' });
        await expect(
          main.client.locations({ action: 'read_file', ...selected, path: 'outside-link' }),
        ).rejects.toBeDefined();
        const path = `transfer-${backend.kind}-${randomBytes(4).toString('hex')}.bin`;
        const base = Buffer.from([0, 12, 17, 31, 255]).toString('base64');
        const created = await main.client.locations({
          action: 'write_file',
          ...selected,
          path,
          expectedHash: null,
          data: base,
        });
        expect(
          await main.client.locations({ action: 'read_file', ...selected, path }),
        ).toMatchObject({ data: base, hash: created.hash });
        const updated = Buffer.from([0, 5, 240]).toString('base64');
        await expect(
          main.client.locations({
            action: 'write_file',
            ...selected,
            path,
            expectedHash: '0'.repeat(64),
            data: updated,
          }),
        ).rejects.toMatchObject({ code: 'REMOTE_WRITE_CONFLICT' });
        const put = {
          action: 'write_file' as const,
          ...selected,
          path,
          expectedHash: created.hash,
          data: updated,
        };
        expect(await main.client.locations(put)).toEqual(await main.client.locations(put));
        const snapshot = {
          action: 'snapshot' as const,
          ...selected,
          requestId: 'remote-snapshot-' + backend.kind,
        };
        const captured = await main.client.locations(snapshot);
        expect(await main.client.locations(snapshot)).toEqual(captured);
        expect(captured.project).toMatchObject({ fileCount: 1, partial: true });
        scenario = 'idle';
        const initial = await main.client.start({
          requestId: 'remote-job-' + backend.kind,
          prompt: 'Work with this captured project.',
          projectId: captured.projectId,
          projectRevision: captured.projectRevision,
        });
        await Array.fromAsync(main.client.events(initial));
        const taskId = initial.sessionId;
        const grant = (revision: number) => ({
          expectedRevision: revision,
          requestId: 'native-exec-' + backend.kind,
        });
        await main.client.execution(taskId, {
          action: 'workspace',
          ...grant((await main.client.session(taskId)).revision),
          requestId: 'create-copy-' + backend.kind,
        });
        expect(
          await main.client.execution(taskId, {
            action: 'enable',
            ...grant((await main.client.session(taskId)).revision),
            environmentId: id,
            environmentRevision: config.revision,
          }),
        ).toMatchObject({ grant: { environmentId: id } });
        revisionHash = (
          await main.kernel.request<{ workspace: { revisionHash: string } }>(
            'control.userWorkspaceGet',
            { taskId },
          )
        ).workspace.revisionHash;
        const permission = await main.control.request<{ revision: number }>(
          'desktop.getPermissionState',
          { taskId },
        );
        await main.control.request('desktop.setPermission', {
          taskId,
          expectedRevision: permission.revision,
          ruleEdit: { scope: 'TASK', expectedRevision: 0, text: 'ask workspace.run' },
        });
        const submit = async (next: string) => {
          scenario = next;
          pendingCall = false;
          const session = await main!.client.session(taskId);
          const queued = await main!.client.submit(taskId, {
            requestId: `test-${next}-${backend.kind}`,
            prompt: 'Proceed with ' + next,
            fence: session.fence,
            maxSteps: 4,
          });
          expect(queued.runId).toBeTruthy();
          return { sessionId: taskId, runId: queued.runId! };
        };
        const approve = async (runId: string) => {
          const approvals = async () => (await main!.client.approvals(taskId)).approvals;
          await expect
            .poll(
              async () => ({
                approvals: await approvals(),
                state: (await main!.client.session(taskId)).run?.outcome,
                jobStates: (await main!.client.execution(taskId, { action: 'list' })).jobs.map(
                  ({ state, reason }) => ({ state, reason }),
                ),
                providerCalled: pendingCall,
              }),
              { timeout: 5500 },
            )
            .toMatchObject({
              approvals: expect.arrayContaining([
                expect.objectContaining({ runId, status: 'PENDING', tool: 'workspace.run' }),
              ]),
            });
          const pending = (await approvals()).find(
            (approval) => approval.status === 'PENDING' && approval.runId === runId,
          )!;
          expect(
            (await main!.client.execution(taskId, { action: 'list' })).jobs.find(
              (job) => job.toolRequestId === pending.id,
            ),
          ).toBeUndefined();
          await main!.client.decide(taskId, pending.id, {
            decision: 'APPROVE',
            policyRevision: pending.policyRevision,
            requestId: 'approve-' + pending.id,
            reason: 'Approve fixture command against the captured working copy.',
          });
        };
        await Array.fromAsync(main.client.events(await submit('read')));
        const run = await submit('run');
        await approve(run.runId);
        await Array.fromAsync(main.client.events(run));
        const jobs = (await main.client.execution(taskId, { action: 'list' })).jobs;
        expect(jobs).toHaveLength(1);
        const job = jobs[0]!;
        expect(job).toMatchObject({
          state: 'CLEANED',
          outcome: 'EXITED',
          launchAuthorization: { source: 'APPROVAL' },
          output: { observation: { exitCode: 0 }, completeness: 'OUTPUTS_VERIFIED' },
        });
        const artifacts = new ArtifactStore(root);
        try {
          const manifest = JSON.parse(
            artifacts.read(job.output!.artifactManifestHash!).toString('utf8'),
          );
          expect(manifest).toMatchObject({
            profile: 'named-isolated-v1',
            entries: [{ path: 'run-result.txt', artifactHash: expect.any(String) }],
          });
          expect(artifacts.read(manifest.entries[0].artifactHash).toString('utf8')).toBe(
            'verified remote artifact',
          );
        } finally {
          artifacts.close();
        }
        expect(
          await main.client.execution(taskId, { action: 'log', jobId: job.id, stream: 'stdout' }),
        ).toMatchObject({ content: 'value from remote fixture\n' });
        await expect(
          main.client.locations({ action: 'read_file', ...selected, path: 'run-result.txt' }),
        ).rejects.toMatchObject({ code: 'REMOTE_PATH_NOT_FOUND' });
        if (backend.kind === 'wsl') {
          const broker = await submit('broker');
          await approve(broker.runId);
          await Array.fromAsync(main.client.events(broker));
          const recorded = (await main.client.execution(taskId, { action: 'list' })).jobs.find(
            (item) => item.descriptor.request.programBroker,
          );
          expect(recorded).toMatchObject({
            state: 'CLEANED',
            output: { observation: { exitCode: 0 } },
          });
          const artifacts = new ArtifactStore(root);
          try {
            const manifest = JSON.parse(
              artifacts.read(recorded!.output!.artifactManifestHash!).toString('utf8'),
            );
            const artifact = manifest.entries.find(
              (entry: { path: string }) => entry.path === 'broker-result.txt',
            );
            expect(artifacts.read(artifact.artifactHash).toString('utf8')).toBe(
              'value from remote fixture\n',
            );
          } finally {
            artifacts.close();
          }
        }
        const holding = await submit('cancel');
        await approve(holding.runId);
        const listJobs = async () =>
          (await main!.client.execution(taskId, { action: 'list' })).jobs;
        await expect
          .poll(listJobs, { timeout: 5500 })
          .toEqual(expect.arrayContaining([expect.objectContaining({ state: 'RUNNING' })]));
        const inFlight = (await listJobs()).find(({ state }) => state === 'RUNNING')!;
        if (backend.kind === 'ssh') {
          await main.kernel.close();
          await main.close();
          main = await harness(root, offline, undefined, true, secrets);
          await main.client.execution(taskId, {
            action: 'reconcile',
            jobId: inFlight.id,
            requestId: 'recovered-ssh-job',
          });
        } else {
          await main.client.execution(taskId, {
            action: 'cancel',
            jobId: inFlight.id,
            expectedRevision: (await main.client.session(taskId)).revision,
            requestId: 'cancel-job-' + backend.kind,
          });
        }
        await expect.poll(listJobs, { timeout: 7000 }).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: inFlight.id,
              state: 'CLEANED',
              outcome: 'CANCELLED',
              handle: inFlight.handle,
            }),
          ]),
        );
        if (backend.kind === 'wsl') await Array.fromAsync(main.client.events(holding));
        fixtures.push({ id, taskId, jobId: job.id, path });
      }
      await main.close(true);
      main = await harness(root, offline, undefined, true, secrets);
      for (const fixture of fixtures) {
        expect(
          await main.client.locations({
            action: 'read_file',
            id: fixture.id,
            revision: 1,
            path: fixture.path,
          }),
        ).toMatchObject({ size: 3 });
        expect((await main.client.execution(fixture.taskId, { action: 'list' })).jobs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: fixture.jobId, state: 'CLEANED' }),
          ]),
        );
      }
    } finally {
      await main?.close(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000,
);

test('opens an ordinary session through a registered credential-free Ollama connection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'horae-local-ollama-'));
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  let calls = 0;
  try {
    main = await harness(directory, async (input, init) => {
      expect(String(input)).toBe('http://127.0.0.1:11434/v1/responses');
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      calls++;
      return reply('The registered local backend completed the session.');
    });
    await main.control.request('desktop.saveApiConnection', {
      id: 'ollama-local',
      label: 'Ollama fixture',
      provider: 'openai',
      endpoint: 'http://127.0.0.1:11434',
      backend: { kind: 'ollama' },
    });
    const catalog = await main.control.request<ModelResourceCatalog>('desktop.saveModelEntry', {
      id: 'ollama-entry',
      apiConnectionId: 'ollama-local',
      model: 'offline-session',
      maxOutputTokens: 1000,
    });
    await main.control.request('desktop.saveRolePool', {
      role: 'LARGE_EXECUTOR',
      expectedRevision: catalog.pools.find(({ role }) => role === 'LARGE_EXECUTOR')!.revision,
      members: [{ modelEntryId: 'ollama-entry' }],
      defaultModelEntryId: 'ollama-entry',
      strategy: 'FIXED',
    });
    const ref = await main.client.start({
      requestId: 'registered-ollama-session',
      prompt: 'Verify regular local model dispatch.',
    });
    await Array.fromAsync(main.client.events(ref));
    expect(await main.client.result(ref)).toMatchObject({
      run: { outcome: 'DELIVERED' },
      lastMessage: { text: 'The registered local backend completed the session.' },
    });
    expect(calls).toBe(1);
  } finally {
    await main?.close(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test('accounts a persistent goal across bounded runs, pause, restart and completion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-session-goal-'));
  const secrets = protector();
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  let calls = 0;
  let goalCalls = 0;
  const provider: typeof fetch = async (_url, init) => {
    calls++;
    const { input } = JSON.parse(String(init?.body)) as { input: string };
    const packet = input.split('BEGIN_TASK_PACKET\n')[1]?.split('\nEND_TASK_PACKET')[0];
    const goal = packet
      ? (JSON.parse(packet) as { sessionGoal?: GoalContext }).sessionGoal
      : undefined;
    if (!goal) return reply('Initial session is ready.');
    expect(goal.objective).toBe('Deliver evidence across bounded work sessions.');
    goalCalls++;
    if (goalCalls === 1) return reply('An intermediate result.');
    const blocked = goalCalls === 2;
    return reply(
      JSON.stringify({
        version: 1,
        kind: blocked ? 'needs_input' : 'candidate',
        message: blocked ? 'Need an operator decision.' : 'The checks are complete.',
        frontier: { summary: 'Verified task status', nextSteps: [], unresolved: [] },
        goalProgress: {
          goalId: goal.id,
          revision: goal.revision,
          state: blocked ? 'BLOCKED' : 'COMPLETE',
          reason: blocked
            ? 'Approval is required for the remaining verification.'
            : 'Both checks finished.',
        },
      }),
    );
  };
  try {
    main = await harness(root, provider, undefined, false, secrets);
    const start = await main.client.start({
      requestId: 'durable-test-goal',
      prompt: 'Set up an idle session.',
    });
    const { sessionId: taskId } = start;
    await Array.fromAsync(main.client.events(start));
    const command = {
      action: 'set' as const,
      taskId,
      maxSteps: 1,
      objective: 'Deliver evidence across bounded work sessions.',
    };
    await main.client.goal({ ...command, expectedRevision: null, tokenBudget: 1 });
    const goal = () => main!.client.goal({ action: 'get', taskId });
    await expect
      .poll(goal, { timeout: 6000 })
      .toMatchObject({ state: 'BUDGET_EXHAUSTED', tokensUsed: 0, tokensReserved: 0 });
    expect(calls).toBe(1);
    const updated = await main.client.goal({
      ...command,
      expectedRevision: (await goal())!.revision,
      tokenBudget: 120_000,
    });
    await expect(
      main.client.goal({ action: 'resume', taskId, expectedRevision: updated.revision - 1 }),
    ).rejects.toMatchObject({ code: 'GOAL_REVISION_CONFLICT' });
    await main.client.goal({ action: 'resume', taskId, expectedRevision: updated.revision });
    await expect
      .poll(goal, { timeout: 9000 })
      .toMatchObject({ state: 'BLOCKED', tokensUsed: 12, tokensReserved: 0 });
    expect(goalCalls).toBe(2);
    const blocked = (await goal())!;
    const paused = await main.client.goal({
      action: 'pause',
      taskId,
      expectedRevision: blocked.revision,
    });
    await main.close(true);
    main = await harness(root, provider, undefined, false, secrets);
    expect(await goal()).toMatchObject({ id: paused.id, state: 'PAUSED', tokensUsed: 12 });
    await main.client.goal({ action: 'resume', taskId, expectedRevision: paused.revision });
    await expect.poll(goal, { timeout: 6000 }).toMatchObject({
      state: 'COMPLETE',
      tokensUsed: 18,
      tokensReserved: 0,
      finalMessageId: expect.any(String),
    });
    const completed = (await goal())!;
    const events = await Array.fromAsync(
      main.client.events({ sessionId: taskId, runId: completed.managedRunId! }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'goal.changed',
        goal: expect.objectContaining({ state: 'COMPLETE' }),
      }),
    );
    expect(goalCalls).toBe(3);
  } finally {
    await main?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 40_000);

test('reserves idle capacity, survives restart and consumes a ticket only once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-idle-ticket-'));
  const secrets = protector();
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  let dispatched = 0;
  const provider: typeof fetch = async (_url, init) => {
    const body = String(init?.body);
    if (body.includes('idle-occupancy-marker')) {
      opened.resolve();
      await release.promise;
    }
    if (body.includes('idle-delivery-marker')) dispatched++;
    return reply('Delivered from idle ticket fixture.');
  };
  try {
    main = await harness(root, provider, undefined, false, secrets);
    const base = await main.client.start({
      requestId: 'idle-session-fixture',
      prompt: 'A session for later work.',
    });
    await Array.fromAsync(main.client.events(base));
    const occupier = await main.client.start({
      requestId: 'occupier-fixture',
      prompt: 'idle-occupancy-marker',
    });
    await opened.promise;
    const { sessionId: taskId } = base;
    const { fence } = await main.client.session(taskId);
    const input = {
      action: 'request' as const,
      taskId,
      autoStart: false,
      fence,
      ticketId: 'idle-deferred',
      prompt: 'idle-delivery-marker',
    };
    const pending = await main.client.idleTicket(input);
    expect(pending.state).toBe('PENDING');
    await expect(
      main.client.idleTicket({
        action: 'consume',
        ticketId: pending.id,
        expectedRevision: pending.revision,
      }),
    ).rejects.toMatchObject({ code: 'IDLE_TICKET_NOT_READY' });
    release.resolve();
    await Array.fromAsync(main.client.events(occupier));
    const ticket = () => main!.client.idleTicket({ action: 'get', ticketId: pending.id });
    await expect.poll(ticket, { timeout: 5000 }).toMatchObject({ state: 'READY', runId: null });
    const offered = await ticket();
    await main.close(true);
    main = await harness(root, provider, undefined, false, secrets);
    expect(await ticket()).toEqual(offered);
    const claim = {
      action: 'consume' as const,
      ticketId: offered.id,
      expectedRevision: offered.revision,
    };
    const [first, second] = await Promise.all([
      main.client.idleTicket(claim),
      main.client.idleTicket(claim),
    ]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ state: 'CONSUMED', runId: expect.any(String) });
    await Array.fromAsync(main.client.events({ sessionId: taskId, runId: first.runId! }));
    expect(dispatched).toBe(1);

    const after = (await main.client.session(taskId)).fence;
    const short = await main.client.idleTicket({
      ...input,
      ticketId: 'idle-expiring',
      fence: after,
      readyLeaseMs: 250,
    });
    await expect
      .poll(() => main!.client.idleTicket({ action: 'get', ticketId: short.id }), { timeout: 6000 })
      .toMatchObject({ state: 'EXPIRED', reason: 'TICKET_EXPIRED', runId: null });
    expect((await main.client.session(taskId)).fence).toEqual(after);
    expect(dispatched).toBe(1);
  } finally {
    release.resolve();
    await main?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 40_000);

test('claims cross-session dependencies with fenced leases and review of exact source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-workboard-api-'));
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    main = await harness(root, async () => reply('Verified source from the working session.'));
    const api = main.client;
    const origin = await api.start({
      requestId: 'board-origin',
      prompt: 'Prepare first contribution.',
    });
    await Array.fromAsync(api.events(origin));
    const peer = await api.start({ requestId: 'board-peer', prompt: 'Read the joint plan.' });
    await Array.fromAsync(api.events(peer));

    const save = {
      action: 'save' as const,
      expectedRevision: null,
      instructions: 'Verify the contribution.',
    };
    const first = await api.workboard({ ...save, cardId: 'board-one', title: 'Collect' });
    const second = await api.workboard({
      ...save,
      cardId: 'board-two',
      title: 'Combine',
      dependencies: [first.id],
    });
    expect(second.blockedBy).toEqual([first.id]);
    await expect(
      api.workboard({
        ...save,
        cardId: first.id,
        expectedRevision: first.revision,
        title: first.title,
        dependencies: [second.id],
      }),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_CYCLE' });
    expect(
      await api.workboard({
        action: 'claim',
        workerTaskId: peer.sessionId,
        target: { cardId: second.id, expectedRevision: second.revision },
      }),
    ).toBeNull();

    const expired = await api.workboard({
      action: 'claim',
      workerTaskId: peer.sessionId,
      leaseMs: 250,
    });
    expect(expired).toMatchObject({ id: first.id, state: 'LEASED', attempt: 1 });
    await expect
      .poll(() => api.workboard({ action: 'get', cardId: first.id }), { timeout: 3000 })
      .toMatchObject({ state: 'OPEN' });
    const claims = await Promise.all(
      [origin, peer].map((session) =>
        api.workboard({ action: 'claim', workerTaskId: session.sessionId }),
      ),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claimed = claims.find((card) => card !== null)!;
    expect(claimed).toMatchObject({ id: first.id, attempt: 2 });
    const worker = [origin, peer].find(
      (candidate) => candidate.sessionId === claimed.lease!.workerTaskId,
    )!;
    const lease = {
      cardId: first.id,
      workerTaskId: worker.sessionId,
      leaseId: claimed.lease!.id,
      expectedRevision: claimed.revision,
    };
    await expect(
      api.workboard({
        action: 'heartbeat',
        ...lease,
        workerTaskId: worker.sessionId === origin.sessionId ? peer.sessionId : origin.sessionId,
      }),
    ).rejects.toMatchObject({ code: 'WORKBOARD_LEASE_LOST' });
    const renewed = await api.workboard({ action: 'heartbeat', ...lease, leaseMs: 180_000 });
    expect(renewed.lease!.expiresAt).toBeGreaterThan(claimed.lease!.expiresAt);
    const result = await api.workboard({
      action: 'submit',
      ...lease,
      expectedRevision: renewed.revision,
      summary: 'Use the settled output.',
      source: { kind: 'session', runId: worker.runId },
    });
    const deliveryHash = result.delivery!.hash;
    expect(result.state).toBe('REVIEW');
    expect(await api.workboard({ action: 'source', cardId: first.id, deliveryHash })).toMatchObject(
      { text: 'Verified source from the working session.', truncated: false },
    );
    const review = {
      action: 'review' as const,
      cardId: first.id,
      expectedRevision: result.revision,
      decision: 'ACCEPT' as const,
      reason: 'Checked the recorded original.',
    };
    await expect(api.workboard({ ...review, deliveryHash: '0'.repeat(64) })).rejects.toMatchObject({
      code: 'WORKBOARD_DELIVERY_CHANGED',
    });
    expect((await api.workboard({ ...review, deliveryHash })).state).toBe('DONE');
    expect(await api.workboard({ action: 'history', cardId: first.id })).toMatchObject({
      deliveries: [{ hash: deliveryHash }],
      reviews: [{ decision: 'ACCEPT' }],
    });
    expect(await api.workboard({ action: 'claim', workerTaskId: peer.sessionId })).toMatchObject({
      id: second.id,
      blockedBy: [],
    });
  } finally {
    await main?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 40_000);

test('addresses members, pages individual mail and reconnects the same team', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-team-api-'));
  const secrets = protector();
  const provider: typeof fetch = async () => reply('Initial session is ready.');
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    main = await harness(root, provider, undefined, false, secrets);
    const run = await main.client.start({
      requestId: 'team-api-fixture',
      prompt: 'Prepare a collaborative task.',
    });
    await Array.fromAsync(main.client.events(run));
    await main.drain();
    const { sessionId: taskId } = run;
    const original = await main.kernel.request<UserTaskView>('control.userTask', { taskId });
    const { connectionId, connectionRevision } = original.root.modelBinding;
    const configured = await main.client.team({
      action: 'configure',
      requestId: 'team-configure',
      input: {
        taskId,
        expectedRevision: original.view.task.revision,
        strategy: 'DELEGATED',
        reason: 'User requests individual work packets.',
        roles: [
          {
            id: 'member-role',
            label: 'Member',
            model: {
              connectionId,
              connectionRevision,
              priceProfile: original.root.priceProfile,
              maxOutputTokens: original.root.maxOutputTokens,
            },
          },
        ],
      },
    });
    const planId = configured.plan!.id;
    const member = async (
      id: string,
      action: import('../packages/contracts/src/cluster.js').ClusterAction,
      expectedTargetEpoch?: number,
    ) => {
      const current = await main!.client.team({ action: 'get', input: { taskId } });
      return main!.client.team({
        action: 'member',
        input: {
          id,
          taskId,
          planId,
          ownerEpoch: current.plan!.ownerEpoch,
          scopeId: 'root',
          scopeEpoch: current.plan!.revision,
          action,
          ...(expectedTargetEpoch === undefined ? {} : { expectedTargetEpoch }),
        },
      });
    };
    for (const scopeId of ['member-a', 'member-b'])
      await member('spawn-' + scopeId, {
        kind: 'spawn',
        roleId: 'member-role',
        scopeId,
        dependencies: [],
        packet: {
          goal: 'Deliver assigned details.',
          criterionIds: original.root.acceptanceCriteria.map(({ id }) => id),
          acceptance: ['Report checkable output.'],
          facts: [],
          obligations: [],
          artifactHashes: [],
        },
      });
    const scopes = (await main.client.team({ action: 'get', input: { taskId } })).scopes;
    const a = scopes.find(({ id }) => id === 'member-a')!;
    const b = scopes.find(({ id }) => id === 'member-b')!;
    const send = (to: string, text: string, suffix: string) => ({
      kind: 'send' as const,
      to,
      messageId: 'mail-' + suffix,
      messageType: 'FOLLOW_UP' as const,
      informationKind: 'CONCLUSION' as const,
      message: text,
    });
    await member('member-a-note', send(a.id, 'Message for A only.', 'a'), a.epoch);
    await member('member-b-note', send(b.id, 'Message for B only.', 'b'), b.epoch);
    const inbox = () =>
      main!.client.team({ action: 'inbox', input: { taskId, planId, scopeId: a.id } });
    expect((await inbox()).messages).toContainEqual(
      expect.objectContaining({ to: a.id, message: 'Message for A only.' }),
    );
    expect((await inbox()).messages.every((m) => m.to === a.id)).toBe(true);
    const paused = (
      await member(
        'pause-member-a',
        { kind: 'interrupt', target: a.id, reason: 'Wait for input.' },
        a.epoch,
      )
    ).scopes.find(({ id }) => id === a.id)!;
    expect(paused.state).toBe('PAUSED');
    await expect(
      member('reject-stale-target', send(a.id, 'Stale message.', 'old'), a.epoch),
    ).rejects.toMatchObject({ code: 'STALE_SCOPE' });
    expect(
      (
        await member(
          'resume-member-a',
          { kind: 'resume_member', target: a.id, reason: 'Input is recorded.' },
          paused.epoch,
        )
      ).scopes.find(({ id }) => id === a.id)?.state,
    ).toBe('READY');
    const shared = await main.client.workboard({
      action: 'save',
      cardId: 'team-shared',
      expectedRevision: null,
      title: 'Shared review',
      instructions: 'Read the assigned contribution.',
      team: { taskId, planId, scopeId: a.id },
    });
    expect(
      await main.client.workboard({
        action: 'claim',
        workerTaskId: taskId,
        workerScopeId: b.id,
        target: { cardId: shared.id, expectedRevision: shared.revision },
      }),
    ).toBeNull();
    expect(
      await main.client.workboard({ action: 'claim', workerTaskId: taskId, workerScopeId: a.id }),
    ).toMatchObject({ id: shared.id, state: 'LEASED' });
    const priorMail = (await inbox()).messages;
    await main.close(true);
    main = await harness(root, provider, undefined, false, secrets);
    expect((await inbox()).messages).toEqual(priorMail);
    const reconnected = await main.client.team({ action: 'get', input: { taskId, planId } });
    const epoch = reconnected.scopes.find(({ id }) => id === a.id)!.epoch;
    expect(
      (
        await member(
          'exit-member-a',
          { kind: 'close', target: a.id, reason: 'Operator retired member A.' },
          epoch,
        )
      ).scopes.find(({ id }) => id === a.id)?.state,
    ).toBe('CLOSED');
    expect(await main.client.workboard({ action: 'get', cardId: shared.id })).toMatchObject({
      state: 'OPEN',
      lease: null,
    });
  } finally {
    await main?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 40_000);

test.skipIf(!process.env.HORAE_TEST_NATIVE_EXTENSIONS)(
  'runs parameterized scripts and parallel agents, schedules pure scripts and resumes interrupted work',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-durable-workflow-'));
    const secrets = protector();
    const calls: string[] = [];
    const provider: typeof fetch = async (_url, init) => {
      const body = String(init?.body);
      calls.push(body);
      if (body.includes('workflow-left-marker')) return reply('Left checked');
      if (body.includes('workflow-right-marker')) return reply('Right checked');
      throw new Error('unexpected model request');
    };
    let main: Awaited<ReturnType<typeof harness>> | undefined;
    try {
      main = await harness(root, provider, undefined, false, secrets);
      const pure = await main.client.workflow({
        action: 'define',
        expectedRevision: null,
        definition: {
          id: 'pure-workflow',
          name: 'Pure script workflow',
          parameters: [{ name: 'amount', type: 'number' }],
          output: 'join',
          steps: [
            {
              id: 'first',
              kind: 'script',
              source:
                'export default async ({params}) => { await new Promise(r => setTimeout(r, 750)); return params.amount * 2; }',
            },
            {
              id: 'second',
              kind: 'script',
              source:
                'export default async ({params}) => { await new Promise(r => setTimeout(r, 750)); return params.amount + 1; }',
            },
            {
              id: 'join',
              kind: 'script',
              dependencies: ['first', 'second'],
              source: 'export default ({steps}) => ({total: steps.first + steps.second});',
            },
          ],
        },
      });
      const start = {
        action: 'start' as const,
        input: {
          runId: 'workflow-ready',
          definitionId: pure.id,
          expectedRevision: pure.revision,
          parameters: { amount: 5 },
        },
      };
      await main.client.workflow(start);
      const get = (runId: string) => main!.client.workflow({ action: 'get', runId });
      await expect
        .poll(
          async () =>
            (await get(start.input.runId)).steps.filter((step) => step.status === 'RELEASED')
              .length,
          { timeout: 5000 },
        )
        .toBe(2);
      expect((await main.client.waitWorkflow(start.input.runId)).state).toBe('SUCCEEDED');
      expect(
        await main.client.workflow({ action: 'result', runId: start.input.runId }),
      ).toMatchObject({ result: { total: 16 } });
      expect((await main.client.workflow(start)).state).toBe('SUCCEEDED');
      expect(calls).toHaveLength(0);

      const schedule = await main.client.workflow({
        action: 'schedule',
        scheduleId: 'pure-one-shot',
        definitionId: pure.id,
        definitionRevision: pure.revision,
        parameters: { amount: 3 },
        timeZone: 'UTC',
        recurrence: { kind: 'once', at: new Date(Date.now() + 1500).toISOString() },
        expectedRevision: null,
      });
      await expect
        .poll(() => main!.client.workflow({ action: 'schedules' }), { timeout: 5500 })
        .toContainEqual(expect.objectContaining({ id: schedule.id, state: 'COMPLETE', runs: 1 }));
      const scheduleRunId = (await main.client.workflow({ action: 'schedules' })).find(
        ({ id }) => id === schedule.id,
      )!.lastRunId!;
      expect((await main.client.waitWorkflow(scheduleRunId)).state).toBe('SUCCEEDED');
      expect(await main.client.workflow({ action: 'result', runId: scheduleRunId })).toMatchObject({
        result: { total: 10 },
      });
      expect(calls).toHaveLength(0);

      const mixed = await main.client.workflow({
        action: 'define',
        expectedRevision: null,
        definition: {
          id: 'mixed-workflow',
          name: 'Combine two agents',
          parameters: [{ name: 'subject', type: 'string' }],
          output: 'merge',
          steps: [
            { id: 'left', kind: 'agent', prompt: 'workflow-left-marker {{params.subject}}' },
            { id: 'right', kind: 'agent', prompt: 'workflow-right-marker {{params.subject}}' },
            {
              id: 'merge',
              kind: 'script',
              dependencies: ['left', 'right'],
              source: 'export default ({steps}) => [steps.left, steps.right];',
            },
          ],
        },
      });
      const mixedInput = {
        runId: 'mixed-foreground',
        definitionId: mixed.id,
        expectedRevision: mixed.revision,
        parameters: { subject: 'bounded example' },
      };
      const file = join(root, 'workflow-input.json');
      await writeFile(file, canonicalJson(mixedInput));
      const foreground = await exec(
        process.execPath,
        [resolve('dist/apps/cli/src/main.js'), 'workflow', 'start', file, '--server', main.url],
        { env: { ...process.env, HORAE_SERVER_TOKEN: main.token }, timeout: 30000 },
      );
      expect(JSON.parse(foreground.stdout)).toMatchObject({
        run: { state: 'SUCCEEDED' },
        result: ['Left checked', 'Right checked'],
      });
      expect(calls).toHaveLength(2);
      expect(calls.every((body) => body.includes('bounded example'))).toBe(true);

      const slow = await main.client.workflow({
        action: 'define',
        expectedRevision: null,
        definition: {
          id: 'interrupt-workflow',
          name: 'Interruptible script',
          output: 'slow',
          steps: [
            {
              id: 'slow',
              kind: 'script',
              source:
                'export default async () => { await new Promise(r => setTimeout(r, 1750)); return "resumed script"; }',
            },
          ],
        },
      });
      const launch = (runId: string) =>
        main!.client.workflow({
          action: 'start',
          input: { runId, definitionId: slow.id, expectedRevision: slow.revision },
        });
      const resumed = await launch('resume-workflow');
      await expect
        .poll(async () => (await get(resumed.id)).steps[0]?.status, { timeout: 5500 })
        .toBe('RELEASED');
      const paused = await main.client.workflow({
        action: 'pause',
        runId: resumed.id,
        expectedRevision: resumed.revision,
      });
      expect(paused.state).toBe('PAUSED');
      await main.close(true);
      main = await harness(root, provider, undefined, false, secrets);
      expect((await get(paused.id)).state).toBe('PAUSED');
      await main.client.workflow({
        action: 'resume',
        runId: paused.id,
        expectedRevision: paused.revision,
      });
      expect((await main.client.waitWorkflow(paused.id)).state).toBe('SUCCEEDED');
      expect(await main.client.workflow({ action: 'result', runId: paused.id })).toMatchObject({
        result: 'resumed script',
      });

      const cancelled = await launch('cancel-workflow');
      await expect
        .poll(async () => (await get(cancelled.id)).steps[0]?.status, { timeout: 5500 })
        .toBe('RELEASED');
      await main.client.workflow({
        action: 'cancel',
        runId: cancelled.id,
        expectedRevision: cancelled.revision,
      });
      expect((await main.client.waitWorkflow(cancelled.id)).state).toBe('CANCELLED');
      expect(await main.client.workflow({ action: 'result', runId: cancelled.id })).toMatchObject({
        result: null,
      });
      expect(calls).toHaveLength(2);
    } finally {
      await main?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  },
  90_000,
);

test.skipIf(!process.env.HORAE_FFMPEG_PATH || !process.env.HORAE_FFPROBE_PATH)(
  'binds a real clip to its prompt and delivers original bytes or timestamped decoded frames',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'horae-video-api-'));
    const file = join(root, 'clip.mp4');
    const model = 'gemini-video-fixture';
    const seen: Array<Record<string, unknown>> = [];
    const { createHash } = await import('node:crypto');
    let main: Awaited<ReturnType<typeof harness>> | undefined;
    try {
      await exec(
        process.env.HORAE_FFMPEG_PATH!,
        [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=192x108:rate=12',
          '-t',
          '3.1',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          file,
        ],
        { timeout: 15_000 },
      );
      const bytes = await readFile(file);
      main = await harness(
        root,
        async (_url, init) => {
          seen.push(JSON.parse(String(init?.body)));
          return new Response(
            'data: ' +
              JSON.stringify({
                candidates: [
                  {
                    content: { role: 'model', parts: [{ text: 'Clip received' }] },
                    finishReason: 'STOP',
                  },
                ],
                modelVersion: model,
                usageMetadata: {
                  promptTokenCount: 24,
                  candidatesTokenCount: 3,
                  totalTokenCount: 27,
                },
              }) +
              '\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          );
        },
        undefined,
        false,
        protector(),
        { provider: 'google', model },
      );
      const prompt = 'Describe this test clip.';
      const upload = (taskId: string, strategy: 'native' | 'frames') =>
        main!.client.stageVideo({
          taskId,
          inputVersion: 1,
          strategy,
          mimeType: 'video/mp4',
          promptHash: createHash('sha256').update(prompt).digest('hex'),
          data: bytes.toString('base64'),
        });
      for (const strategy of ['native', 'frames'] as const) {
        const sessionId = 'video-' + strategy;
        const prepared = await upload(sessionId, strategy).catch((failure: { code?: string }) => {
          throw new Error(strategy + ' video preparation failed: ' + failure.code, {
            cause: failure,
          });
        });
        expect(prepared.artifactHash).toBe(createHash('sha256').update(bytes).digest('hex'));
        if (strategy === 'frames') {
          expect(prepared.durationMs).toBeGreaterThan(3000);
          expect(prepared.frames).toHaveLength(3);
          expect(prepared.frames[0]).toMatchObject({ timestampMs: 0, width: 192, height: 108 });
        }
        const run = await main.client.start({ sessionId, requestId: sessionId, prompt });
        const events = await Array.fromAsync(main.client.events(run));
        expect(events.at(-1)).toMatchObject({ type: 'run.status', run: { outcome: 'DELIVERED' } });
      }
      expect(seen).toHaveLength(2);
      expect(JSON.stringify(seen[0])).toContain(bytes.toString('base64'));
      expect(JSON.stringify(seen[0])).toContain('video/mp4');
      expect(JSON.stringify(seen[1])).toContain('Video frame at 0.000 seconds.');
      expect(JSON.stringify(seen[1])).toContain('image/jpeg');
      expect(JSON.stringify(seen[1])).not.toContain(bytes.toString('base64'));
    } finally {
      await main?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  },
  75_000,
);

test('exposes a scoped public search to the model and returns its recorded sources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-web-search-api-'));
  const query = 'Horae public search fixture';
  const source = 'https://example.org/primary-source';
  const name = nativeToolWireName('net.search');
  const key = 'fixture-brave-search-credential';
  let modelCalls = 0;
  let searchCalls = 0;
  const observedTools: string[][] = [];
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    main = await harness(
      root,
      async (_url, init) => {
        const text = String(init?.body);
        const request = JSON.parse(text);
        observedTools.push((request.tools ?? []).map((tool: { name: string }) => tool.name));
        const call = ++modelCalls;
        if (call === 2) {
          expect(request.tools).toContainEqual(expect.objectContaining({ name }));
          return reply('', [
            {
              type: 'function_call',
              id: 'search-item',
              call_id: 'search-call',
              name,
              arguments: JSON.stringify({ query, limit: 2 }),
            },
          ]);
        }
        if (call === 3) expect(text).toContain(source);
        if (call === 1 || call === 4)
          expect(request.tools ?? []).not.toContainEqual(expect.objectContaining({ name }));
        expect(text).not.toContain(key);
        return reply('Search test turn ' + call);
      },
      async (raw, init) => {
        searchCalls++;
        const url = new URL(String(raw));
        expect(url.origin).toBe('https://' + WEB_SEARCH_HOST);
        expect(url.pathname).toBe('/res/v1/web/search');
        expect(url.searchParams.get('q')).toBe(query);
        expect(url.searchParams.get('count')).toBe('2');
        expect(new Headers(init?.headers).get('x-subscription-token')).toBe(key);
        expect(init?.redirect).toBe('error');
        return Response.json({
          type: 'search',
          query: { more_results_available: true },
          web: {
            results: [
              { url: 'javascript:alert(1)', title: 'Invalid source' },
              { url: source, title: 'Primary source', description: 's'.repeat(2500) },
              { url: source, title: 'Duplicate' },
            ],
          },
        });
      },
    );
    const api = main.client;
    expect(await api.webSearchSettings()).toEqual({
      provider: 'brave',
      host: WEB_SEARCH_HOST,
      revision: null,
      configured: false,
    });
    const cli = await exec(
      process.execPath,
      [
        resolve('dist/apps/cli/src/main.js'),
        'session',
        'web-search',
        'configure',
        '--server',
        main.url,
      ],
      { env: { ...process.env, HORAE_SERVER_TOKEN: main.token, HORAE_BRAVE_SEARCH_API_KEY: key } },
    );
    expect(cli.stdout).not.toContain(key);
    expect(JSON.parse(cli.stdout)).toMatchObject({ configured: true, revision: 1 });
    await expect(
      api.configureWebSearch({ expectedRevision: null, apiKey: key }),
    ).rejects.toMatchObject({ code: 'WEB_SEARCH_PROFILE_CONFLICT' });

    const initial = await api.start({
      requestId: 'search-open',
      prompt: 'Wait for a search grant.',
      mode: 'general',
    });
    expect((await Array.fromAsync(api.events(initial))).at(-1)).toMatchObject({
      type: 'run.status',
      run: { outcome: 'DELIVERED' },
    });
    const sessionId = initial.sessionId;
    await api.grantNetwork(sessionId, {
      expectedRevision: (await api.session(sessionId)).revision,
      domains: [WEB_SEARCH_HOST],
    });
    const followup = await api.submit(sessionId, {
      requestId: 'search-request',
      prompt: 'Find a public source for the fixture query.',
      fence: (await api.session(sessionId)).fence,
    });
    expect(followup.runId).toBeTruthy();
    const completed = (await Array.fromAsync(api.events({ sessionId, runId: followup.runId! }))).at(
      -1,
    );
    expect(
      completed,
      JSON.stringify({ completed, modelCalls, searchCalls, observedTools }),
    ).toMatchObject({
      type: 'run.status',
      run: { outcome: 'DELIVERED' },
    });
    const task = await main.kernel.request<UserTaskView>('control.userTask', { taskId: sessionId });
    const request = task.toolRequests.find((item) => item.call.name === 'net.search')!;
    expect(request).toMatchObject({ state: 'SUCCEEDED', attempt: 1, webSearchRevision: 1 });
    const artifacts = new ArtifactStore(root, { readOnly: true });
    try {
      const receipt = WebSearchReceiptSchema.parse(
        JSON.parse(artifacts.read(request.receiptArtifactHash!).toString('utf8')),
      );
      expect(receipt).toMatchObject({
        requestId: request.id,
        profileRevision: 1,
        argsHash: request.argsHash,
      });
      const result = WebSearchToolResultSchema.parse(
        JSON.parse(artifacts.read(receipt.resultArtifactHash).toString('utf8')),
      );
      expect(result).toMatchObject({
        name: 'net.search',
        status: 'OK',
        payload: {
          query,
          provider: 'brave',
          truncated: true,
          results: [{ url: source, title: 'Primary source', snippet: 's'.repeat(2048) }],
        },
      });
    } finally {
      artifacts.close();
    }
    await api.revokeNetwork(sessionId, {
      expectedRevision: (await api.session(sessionId)).revision,
    });
    const revoked = await api.submit(sessionId, {
      requestId: 'search-after-revoke',
      prompt: 'Continue without the search grant.',
      fence: (await api.session(sessionId)).fence,
    });
    expect(
      (await Array.fromAsync(api.events({ sessionId, runId: revoked.runId! }))).at(-1),
    ).toMatchObject({ type: 'run.status', run: { outcome: 'DELIVERED' } });
    expect(modelCalls).toBe(4);
    expect(searchCalls).toBe(1);
    expect(await api.configureWebSearch({ expectedRevision: 1, apiKey: null })).toMatchObject({
      configured: false,
      revision: 2,
    });
  } finally {
    await main?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 60_000);

test('authorizes and refreshes a managed OAuth MCP service through its loopback callback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-oauth-mcp-'));
  const remote = await mcpOAuthFixture();
  const serverId = 'oauth-fixture';
  const secrets = protector();
  const callTool = nativeToolWireName('mcp.call');
  let turns = 0;
  const model: typeof fetch = async (_url, init) => {
    const input = String(init?.body);
    expect(input).not.toContain('fixture-mcp-oauth-token');
    const turn = ++turns;
    if (turn % 2 === 0) {
      expect(JSON.parse(input).tools).toContainEqual(expect.objectContaining({ name: callTool }));
      return reply('', [
        {
          type: 'function_call',
          id: 'oauth-item-' + turn,
          call_id: 'oauth-call-' + turn,
          name: callTool,
          arguments: JSON.stringify({
            serverId,
            tool: 'echo',
            arguments: { text: 'oauth echo result' },
          }),
        },
      ]);
    }
    if (turn === 3) expect(input).toContain('oauth echo result');
    return reply('OAuth fixture turn ' + turn);
  };
  let main: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    main = await harness(root, undefined, undefined, false, secrets);
    const subject = { serverId, expectedRevision: 1 };
    await main.client.saveMcpServer({
      expectedRevision: null,
      config: {
        version: 1,
        id: serverId,
        transport: 'streamable-http',
        endpoint: remote.endpoint,
        authentication: 'oauth',
        protocolVersion: '2025-11-25',
        permittedTools: ['echo'],
        timeoutMs: 4_000,
      },
    });
    expect(await main.client.refreshMcpServer(subject)).toMatchObject({ status: 'AUTH_REQUIRED' });
    const cancelled = await main.client.authorizeMcpServer(subject);
    expect(cancelled).toMatchObject({ state: 'PENDING', authorizationUrl: expect.any(String) });
    expect(await main.client.cancelMcpAuthorization(serverId, cancelled.attemptId)).toMatchObject({
      state: 'CANCELLED',
      authorizationUrl: null,
    });
    const cli = await exec(
      process.execPath,
      [resolve('dist/apps/cli/src/main.js'), 'mcp', 'reconnect', serverId, '--server', main.url],
      { env: { ...process.env, HORAE_SERVER_TOKEN: main.token } },
    );
    const attempt = JSON.parse(cli.stdout).authorization;
    expect(attempt).toMatchObject({ state: 'PENDING', authorizationUrl: expect.any(String) });
    expect(await main.client.mcpAuthorization(serverId)).toMatchObject({
      attemptId: attempt.attemptId,
    });
    const authorization = new URL(attempt.authorizationUrl);
    expect(authorization.searchParams.get('resource')).toBe(remote.endpoint);
    const callback = new URL(authorization.searchParams.get('redirect_uri')!);
    callback.searchParams.set('state', 'wrong-state');
    callback.searchParams.set('code', 'fixture-authorization-code');
    expect((await fetch(callback)).status).toBe(400);
    expect(remote.exchanges).toEqual([]);
    const redirect = await fetch(authorization, { redirect: 'manual' });
    const mismatch = new URL(redirect.headers.get('location')!);
    mismatch.searchParams.set('iss', 'http://127.0.0.1:8');
    expect((await fetch(mismatch)).status).toBe(400);
    expect(remote.exchanges).toEqual([]);
    expect(await main.client.mcpAuthorization(serverId)).toMatchObject({
      state: 'FAILED',
      authorizationUrl: null,
    });
    const retry = await main.client.authorizeMcpServer(subject);
    expect((await fetch(retry.authorizationUrl!)).status).toBe(200);
    expect(remote.exchanges).toEqual(['authorization_code']);
    expect(await main.client.mcpAuthorization(serverId)).toMatchObject({
      state: 'AUTHORIZED',
      serverRevision: 2,
      authorizationUrl: null,
    });
    const authorized = await main.client.mcpServer(serverId);
    expect(authorized).toMatchObject({ revision: 2, status: 'READY', credentialConfigured: true });
    expect(JSON.stringify(authorized)).not.toContain('fixture-mcp-oauth-token');
    expect(authorized).not.toHaveProperty('credentialRef');
    await main.close();
    main = undefined;
    remote.expire();
    main = await harness(root, model, undefined, true, secrets);
    const ready = await main.client.refreshMcpServer({ ...subject, expectedRevision: 2 });
    expect(ready).toMatchObject({
      revision: 2,
      status: 'READY',
      catalog: { catalogHash: authorized.catalog!.catalogHash },
    });
    expect(remote.exchanges).toEqual(['authorization_code', 'refresh_token']);
    const run = await main.client.start({
      requestId: 'oauth-mcp-run',
      mode: 'general',
      prompt: 'Prepare for the approved OAuth tool.',
    });
    await Array.fromAsync(main.client.events(run));
    await main.client.changeMcpGrant({
      action: 'grant',
      taskId: run.sessionId,
      serverId,
      serverRevision: 2,
      expectedGrantRevision: null,
      catalogHash: ready.catalog!.catalogHash,
      allowedTools: ['echo'],
    });
    const useTool = async (requestId: string) => {
      const pending = await main!.client.submit(run.sessionId, {
        requestId,
        prompt: 'Use the approved echo tool.',
        fence: (await main!.client.session(run.sessionId)).fence,
      });
      await Array.fromAsync(
        main!.client.events({ sessionId: run.sessionId, runId: pending.runId! }),
      );
    };
    await useTool('oauth-mcp-success');
    expect(remote.toolCalls).toHaveLength(1);
    remote.rejectNextEffect();
    await useTool('oauth-mcp-expired-call');
    expect(remote.toolCalls).toHaveLength(2);
    expect(remote.exchanges).toEqual(['authorization_code', 'refresh_token', 'refresh_token']);
    const task = await main.kernel.request<UserTaskView>('control.userTask', {
      taskId: run.sessionId,
    });
    expect(task.toolRequests.map((request) => request.state)).toEqual(['SUCCEEDED', 'FAILED']);
  } finally {
    await main?.close();
    await remote.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 60_000);

test('calls a managed stdio MCP tool under a revision-bound session grant', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-managed-mcp-'));
  const serverId = 'managed-fixture';
  const observedText = 'fixture echo returned in the next model turn';
  const catalogTool = nativeToolWireName('mcp.catalog');
  const callTool = nativeToolWireName('mcp.call');
  let modelCalls = 0;
  const main = await harness(
    root,
    async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      const step = ++modelCalls;
      if (step === 1) {
        expect(request.tools ?? []).not.toContainEqual(expect.objectContaining({ name: callTool }));
        return reply('Ready for MCP authorization.');
      }
      if (step === 2) {
        expect(request.tools).toContainEqual(expect.objectContaining({ name: catalogTool }));
        expect(JSON.stringify(request.input)).toContain(serverId);
      }
      if (step === 3) {
        expect(JSON.stringify(request.input)).toContain('additionalProperties');
        expect(JSON.stringify(request.input)).not.toContain('echo-action');
      }
      if (step === 4) {
        expect(JSON.stringify(request.input)).toContain(observedText);
        return reply('The approved service returned the expected content.');
      }
      const name = step === 2 ? catalogTool : callTool;
      return reply('', [
        {
          type: 'function_call',
          id: 'mcp-item-' + step,
          call_id: 'mcp-call-' + step,
          name,
          arguments: JSON.stringify({
            serverId,
            tool: 'echo',
            ...(step === 3 ? { arguments: { text: observedText } } : {}),
          }),
        },
      ]);
    },
    undefined,
    true,
  );
  const config = {
    version: 1 as const,
    id: serverId,
    transport: 'stdio' as const,
    protocolVersion: '2026-07-28' as const,
    command: process.execPath,
    args: [resolve('tests/helpers/external-mcp-server.mjs'), join(root, 'mcp.pid'), '1.0.0', 'app'],
    permittedTools: ['echo', 'echo-action'],
    timeoutMs: 5_000,
  };
  try {
    const api = main.client;
    expect(
      (await api.mcpServers()).map((server) => [server.config.id, server.status]).sort(),
    ).toEqual([
      ['arxiv', 'READY'],
      ['github', 'AUTH_REQUIRED'],
      ['openalex', 'AUTH_REQUIRED'],
    ]);
    const saved = await api.saveMcpServer({ expectedRevision: null, config });
    expect(saved).toMatchObject({ revision: 1, status: 'UNVERIFIED', catalog: null });
    expect(saved).not.toHaveProperty('credentialRef');
    const ready = await api.refreshMcpServer({ serverId, expectedRevision: 1 });
    expect(ready).toMatchObject({
      revision: 1,
      status: 'READY',
      catalog: {
        tools: expect.arrayContaining([expect.objectContaining({ name: 'echo', permitted: true })]),
      },
    });
    const run = await api.start({
      requestId: 'mcp-grant-session',
      prompt: 'Wait for an approved tool.',
      mode: 'general',
    });
    expect((await Array.fromAsync(api.events(run))).at(-1)).toMatchObject({
      type: 'run.status',
      run: { outcome: 'DELIVERED' },
    });
    const grant = {
      action: 'grant' as const,
      taskId: run.sessionId,
      serverId,
      serverRevision: 1,
      expectedGrantRevision: null,
      catalogHash: ready.catalog!.catalogHash,
      allowedTools: ['echo', 'echo-action'],
    };
    expect(await api.mcpTaskGrants(run.sessionId)).toEqual([]);
    await expect(api.changeMcpGrant({ ...grant, allowedTools: ['large'] })).rejects.toMatchObject({
      code: 'MCP_TOOL_NOT_GRANTED',
    });
    expect(await api.changeMcpGrant(grant)).toMatchObject({
      status: 'ACTIVE',
      grantRevision: 1,
      allowedTools: ['echo', 'echo-action'],
    });
    const followup = await api.submit(run.sessionId, {
      requestId: 'mcp-call-session',
      prompt: 'Use the approved echo tool.',
      fence: (await api.session(run.sessionId)).fence,
    });
    const finished = (
      await Array.fromAsync(api.events({ sessionId: run.sessionId, runId: followup.runId! }))
    ).at(-1);
    expect(finished, JSON.stringify({ finished, modelCalls })).toMatchObject({
      type: 'run.status',
      run: { outcome: 'DELIVERED' },
    });
    const task = await main.kernel.request<UserTaskView>('control.userTask', {
      taskId: run.sessionId,
    });
    expect(task.toolRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          call: expect.objectContaining({ name: 'mcp.catalog' }),
          state: 'SUCCEEDED',
        }),
        expect.objectContaining({
          call: expect.objectContaining({ name: 'mcp.call' }),
          state: 'SUCCEEDED',
        }),
      ]),
    );
    const invocation = task.toolRequests.find((request) => request.call.name === 'mcp.call')!;
    const artifacts = new ArtifactStore(root, { readOnly: true });
    try {
      const receipt = McpToolReceiptSchema.parse(
        JSON.parse(artifacts.read(invocation.receiptArtifactHash!).toString('utf8')),
      );
      expect(receipt.binding).toMatchObject({
        serverId,
        grantRevision: 1,
        catalogHash: grant.catalogHash,
      });
      expect(
        McpToolResultSchema.parse(
          JSON.parse(artifacts.read(receipt.resultArtifactHash).toString('utf8')),
        ),
      ).toMatchObject({
        name: 'mcp.call',
        status: 'OK',
        payload: { tool: 'echo', text: expect.stringContaining(observedText) },
      });
    } finally {
      artifacts.close();
    }
    const app = await api.openMcpApp({ taskId: run.sessionId, requestId: invocation.id });
    const host = await fetch(app.url);
    expect(host.headers.get('content-security-policy')).toContain("frame-src 'self'");
    const html = await host.text();
    expect(html).toContain('sandbox="allow-scripts"');
    const resource = await fetch(new URL(html.match(/data-src="(\/view\/[^" ]+)"/u)![1]!, app.url));
    expect(resource.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await resource.text()).toContain('Echo fixture');
    const csrf = new URL(app.url).pathname.split('/').at(-1)!;
    const action = (origin: string, name: string) =>
      fetch(app.url + '/tool', {
        method: 'POST',
        headers: { Origin: origin, 'X-Horae-App': csrf, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, arguments: { text: 'bounded MCP App echo' } }),
      });
    expect((await action('null', 'echo-action')).status).toBe(404);
    expect(await (await action(new URL(app.url).origin, 'large')).json()).toMatchObject({
      code: 'MCP_APP_TOOL_DENIED',
    });
    const channel = process.env.HORAE_MCP_APP_BROWSER_CHANNEL;
    if (channel)
      await (
        await import('./helpers/mcp-app-browser.js')
      ).verifyMcpAppBrowser(app.url, channel, observedText);
    else
      expect(await (await action(new URL(app.url).origin, 'echo-action')).json()).toMatchObject({
        content: [{ type: 'text', text: 'bounded MCP App echo' }],
      });
    const changed = await api.saveMcpServer({
      expectedRevision: 1,
      config: {
        ...config,
        args: [...config.args.slice(0, 2), '2.0.0', 'app'],
        permittedTools: ['large'],
      },
    });
    expect(await (await fetch(app.url)).json()).toMatchObject({ code: 'MCP_GRANT_CHANGED' });
    expect(await api.closeMcpApp(app.appId)).toEqual({ closed: true });
    expect(changed).toMatchObject({ revision: 2, status: 'UNVERIFIED', catalog: null });
    await expect(api.refreshMcpServer({ serverId, expectedRevision: 1 })).rejects.toMatchObject({
      code: 'MCP_CONFIGURATION_CONFLICT',
    });
    const fresh = await api.refreshMcpServer({ serverId, expectedRevision: 2 });
    expect(fresh.catalog?.catalogHash).not.toBe(ready.catalog?.catalogHash);
    expect(fresh.catalog?.serverInfo.version).toBe('2.0.0');
    expect(fresh.catalog?.tools.filter((tool) => tool.permitted).map((tool) => tool.name)).toEqual([
      'large',
    ]);
    expect(await api.disableMcpServer({ serverId, expectedRevision: 2 })).toMatchObject({
      revision: 3,
      status: 'DISABLED',
      catalog: null,
    });
    expect(await api.mcpServer(serverId)).toMatchObject({ revision: 3, status: 'DISABLED' });
    await expect(api.changeMcpGrant({ ...grant, expectedGrantRevision: 1 })).rejects.toMatchObject({
      code: 'MCP_CATALOG_CHANGED',
    });
    expect(
      await api.changeMcpGrant({
        action: 'revoke',
        taskId: run.sessionId,
        serverId,
        expectedGrantRevision: 1,
      }),
    ).toMatchObject({ status: 'REVOKED', grantRevision: 2 });
  } finally {
    await main.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}, 35_000);

test('replays a detached run and fences idempotent submissions across profiles and runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-session-api-'));
  const gate = Promise.withResolvers<void>();
  const profiles: Array<Awaited<ReturnType<typeof harness>>> = [];
  let calls = 0;
  let restoredCalls = 0;
  try {
    const main = await harness(join(root, 'main'), async () => {
      const call = ++calls;
      if (call === 1) await gate.promise;
      return reply('已完成 ' + call);
    });
    profiles.push(main);
    const second = await harness(join(root, 'second'), async (_url, init) => {
      restoredCalls++;
      expect(String(init?.body)).toContain('Follow up');
      expect(String(init?.body)).toContain('已完成 2');
      return reply('Resumed the imported conversation');
    });
    profiles.push(second);
    const input = { requestId: 'api-open', prompt: 'Complete an offline task' };
    const run = await main.client.start(input);
    expect(await main.client.start(input)).toEqual(run);
    await expect(main.client.start({ ...input, prompt: 'Different prompt' })).rejects.toMatchObject(
      { status: 409 },
    );
    await expect(second.client.session(run.sessionId)).rejects.toMatchObject({ status: 404 });
    await expect(second.client.result(run)).rejects.toMatchObject({ status: 404 });
    const wrongToken = await fetch(main.url + '/v1/sessions/' + run.sessionId, {
      headers: { authorization: 'Bearer ' + second.token },
    });
    expect(wrongToken.status).toBe(401);
    expect(
      (
        await fetch(main.url + '/v1/sessions/' + run.sessionId, {
          headers: {
            authorization: 'Bearer ' + main.token,
            origin: 'https://wrong-origin.invalid',
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(main.url + '/desktop.userTask', {
          headers: { authorization: 'Bearer ' + main.token },
        })
      ).status,
    ).toBe(404);

    let cursor = 0;
    for await (const event of main.client.events(run)) {
      if (event.type === 'stream.cursor') cursor = event.cursor;
      if (event.type === 'run.status') {
        expect(event.run.outcome).toBe('RUNNING');
        break;
      }
    }
    expect(cursor).toBeGreaterThan(0);
    gate.resolve();
    const anotherClient = new HoraeClient({ server: main.url, token: main.token });
    const replay = await Array.fromAsync(anotherClient.events(run, { after: cursor }));
    expect(replay.some((event) => event.type === 'run.started')).toBe(false);
    expect(replay).toContainEqual(
      expect.objectContaining({
        type: 'message',
        message: expect.objectContaining({ text: '已完成 1' }),
      }),
    );
    expect(replay.at(-1)).toMatchObject({ type: 'run.status', run: { outcome: 'DELIVERED' } });
    expect((await main.client.result(run)).lastMessage?.text).toBe('已完成 1');
    expect(calls).toBe(1);

    const current = await main.client.session(run.sessionId);
    const followUp = { requestId: 'api-next', prompt: 'Follow up', fence: current.fence };
    const submitted = await main.client.submit(run.sessionId, followUp);
    expect(submitted).toMatchObject({ status: 'APPLIED' });
    expect((await main.client.submit(run.sessionId, followUp)).runId).toBe(submitted.runId);
    expect((await main.client.submission(run.sessionId, 'api-next')).runId).toBe(submitted.runId);
    const next = { sessionId: run.sessionId, runId: submitted.runId! };
    await Array.fromAsync(main.client.events(next));
    expect((await main.client.result(next)).lastMessage?.text).toBe('已完成 2');
    expect((await main.client.result(run)).lastMessage?.text).toBe('已完成 1');
    expect(calls).toBe(2);
    const source = await main.client.session(run.sessionId);
    const forkInput = {
      requestId: 'api-fork',
      revision: source.revision,
      throughSequence: (await main.client.result(run)).lastMessage!.sequence,
      budgetLimit: 100,
    };
    const fork = await main.client.fork(run.sessionId, forkInput);
    expect(await main.client.fork(run.sessionId, forkInput)).toEqual(fork);
    expect(await main.client.session(fork.sessionId)).toMatchObject({ run: null });
    const archive = await main.client.archive(run.sessionId);
    const restore = { requestId: 'api-import', archive };
    const imported = await second.client.importArchive(restore);
    expect(await second.client.importArchive(restore)).toEqual(imported);
    expect(restoredCalls).toBe(0);
    const transferred = await second.client.session(imported.sessionId);
    expect(transferred).toMatchObject({ run: null, goal: input.prompt });
    expect((await second.client.archive(imported.sessionId)).transcript.messages).toEqual(
      archive.transcript.messages,
    );
    const corrupt = structuredClone(archive);
    corrupt.transcript.goal = 'corrupted';
    await expect(
      second.client.importArchive({ requestId: 'api-corrupt', archive: corrupt }),
    ).rejects.toMatchObject({ code: 'SESSION_ARCHIVE_CHECKSUM_MISMATCH' });
    await expect(second.client.session('api-corrupt')).rejects.toMatchObject({ status: 404 });
    const continued = await second.client.submit(imported.sessionId, {
      requestId: 'api-import-next',
      prompt: 'Continue after import',
      fence: transferred.fence,
    });
    expect(continued).toMatchObject({ status: 'APPLIED', runId: expect.any(String) });
    const restoredRun = { sessionId: imported.sessionId, runId: continued.runId! };
    await Array.fromAsync(second.client.events(restoredRun));
    expect((await second.client.result(restoredRun)).lastMessage?.text).toBe(
      'Resumed the imported conversation',
    );
    expect(restoredCalls).toBe(1);
  } finally {
    gate.resolve();
    await Promise.allSettled(profiles.map((profile) => profile.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('lists sessions and pages public messages through the running controller, SDK and CLI', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-public-history-'));
  let profile: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    profile = await harness(root, async () => reply('答复原文。'));
    const { client, url, token } = profile;
    const first = await client.start({
      requestId: 'directory-first',
      sessionId: 'directory-a',
      title: 'Alpha 目录',
      prompt: '请保留首条消息。',
    });
    await Array.fromAsync(client.events(first));
    await client.fork(first.sessionId, {
      boundary: 'latest',
      requestId: 'directory-fork',
      sessionId: 'directory-b',
      title: 'Beta 目录',
    });
    const options = { query: '目录', projectId: null, limit: 1 };
    const listing = await client.listSessions(options);
    expect(listing).toMatchObject({
      sessions: [{ id: 'directory-a', title: 'Alpha 目录', archived: false }],
      total: 2,
      nextCursor: expect.any(String),
    });
    expect(await client.listSessions({ ...options, cursor: listing.nextCursor! })).toMatchObject({
      sessions: [{ id: 'directory-b' }],
      total: 2,
      nextCursor: null,
    });
    expect(await client.listSessions({ query: '目录', archived: 'only' })).toMatchObject({
      sessions: [],
      total: 0,
      nextCursor: null,
    });
    const firstPage = await client.getSessionMessages(first.sessionId, { limit: 1 });
    expect(firstPage).toMatchObject({
      sessionId: first.sessionId,
      messages: [{ sequence: 0, role: 'user', text: '请保留首条消息。' }],
      nextCursor: expect.any(String),
    });
    const cli = resolve('dist/apps/cli/src/main.js'),
      env = { ...process.env, HORAE_SERVER_TOKEN: token, HORAE_SERVER_URL: url };
    const viaCli = async (args: string[]) =>
      JSON.parse((await exec(process.execPath, [cli, 'session', ...args], { env })).stdout);
    expect(await viaCli(['list', '--query', '目录', '--limit', '1'])).toMatchObject({
      sessions: [{ id: first.sessionId }],
      total: 2,
    });
    expect(
      await viaCli(['messages', first.sessionId, '--cursor', firstPage.nextCursor!]),
    ).toMatchObject({
      messages: [{ role: 'assistant', text: '答复原文。', truncated: false }],
      nextCursor: null,
    });
    await expect(
      client.getSessionMessages('directory-b', { cursor: firstPage.nextCursor! }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_SESSION_CURSOR' });
    await expect(client.getSessionMessages('missing')).rejects.toMatchObject({ status: 404 });
    for (const path of [
      '/v1/sessions?limit=0',
      '/v1/sessions?query=x&query=y',
      '/v1/sessions/directory-a/messages?cursor=a&after=0',
    ]) {
      const res = await fetch(new URL(path, url), {
        headers: { Authorization: 'Bearer ' + token },
      });
      expect(res.status).toBe(400);
      await res.arrayBuffer();
    }
    await client.fork(first.sessionId, {
      boundary: 'latest',
      requestId: 'directory-next',
      sessionId: 'directory-c',
      title: 'Gamma 目录',
    });
    await expect(
      client.listSessions({ ...options, cursor: listing.nextCursor! }),
    ).rejects.toMatchObject({ status: 409, code: 'NAVIGATION_INDEX_CHANGED' });
    const beforeRename = await client.session(first.sessionId);
    const cliTitle = '跟进 A';
    const firstRename = await viaCli([
      'rename',
      first.sessionId,
      cliTitle,
      '--request-id',
      'directory-title-one',
    ]);
    expect(firstRename).toEqual({
      sessionId: first.sessionId,
      title: cliTitle,
      organizationRevision: beforeRename.organizationRevision! + 1,
    });
    const finalTitle = '最终 🔍';
    const renamed = await client.renameSession(first.sessionId, {
      requestId: 'directory-title-two',
      title: finalTitle,
      expectedRevision: firstRename.organizationRevision,
    });
    expect(renamed.organizationRevision).toBe(firstRename.organizationRevision + 1);
    expect(
      await client.renameSession(first.sessionId, {
        requestId: 'directory-title-one',
        title: cliTitle,
      }),
    ).toEqual(firstRename);
    expect(await client.sessionByName(finalTitle)).toMatchObject({
      id: first.sessionId,
      title: finalTitle,
      revision: beforeRename.revision,
      organizationRevision: renamed.organizationRevision,
      fence: beforeRename.fence,
    });
    await expect(client.sessionByName(cliTitle)).rejects.toMatchObject({ status: 404 });
    await expect(
      client.renameSession(first.sessionId, {
        requestId: 'directory-title-stale',
        title: '过期编辑',
        expectedRevision: firstRename.organizationRevision,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'NAVIGATION_VERSION_CONFLICT' });
    await expect(
      client.renameSession(first.sessionId, {
        requestId: 'directory-title-one',
        title: '不同内容',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      await client.renameSession(first.sessionId, {
        requestId: 'directory-title-identical',
        title: finalTitle,
      }),
    ).toEqual(renamed);
    expect(await client.listSessions({ query: finalTitle })).toMatchObject({
      sessions: [{ id: first.sessionId, title: finalTitle }],
      total: 1,
    });
    expect(await client.getSessionMessages(first.sessionId, { limit: 1 })).toEqual(firstPage);
  } finally {
    await profile?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('accepts and acknowledges a second CLI input before the active provider finishes and replays its receipt', async ({
  signal,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'horae-stream-cli-'));
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let profile: Awaited<ReturnType<typeof harness>> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let finished: Promise<unknown> | undefined;
  let calls = 0;
  const stop = () => child?.kill();
  signal.addEventListener('abort', stop, { once: true });
  try {
    profile = await harness(join(root, 'data'), async () => {
      const call = ++calls;
      if (call === 1) {
        entered.resolve();
        await release.promise;
      }
      return reply('stream answer ' + call);
    });
    const sessionId = 'be04dbaa-5805-447e-8267-e081f15425cc';
    const cli = resolve('dist/apps/cli/src/main.js');
    const env = {
      ...process.env,
      HORAE_SERVER_TOKEN: profile.token,
      HORAE_SERVER_URL: profile.url,
      HORAE_CLI_STATE_DIR: join(root, 'state'),
    };
    const proc = spawn(
      process.execPath,
      [
        cli,
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--replay-user-messages',
        '--no-partial-messages',
        '--max-turns',
        '3',
        '--session-id',
        sessionId,
      ],
      { env, cwd: root, windowsHide: true },
    );
    child = proc;
    finished = once(proc, 'close');
    let stderr = '';
    proc.stderr.setEncoding('utf8').on('data', (part) => {
      stderr += part;
    });
    const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    const frames: Array<Record<string, any>> = [];
    async function next(type: string, id: string) {
      for (;;) {
        const line = await lines.next();
        if (line.done) throw Error('CLI closed before ' + type + ' ' + id + ': ' + stderr);
        const frame = JSON.parse(line.value);
        frames.push(frame);
        if (frame.type === type && (frame.uuid === id || frame.requestId === id)) return frame;
      }
    }
    const message = (uuid: string, content: unknown) =>
      JSON.stringify({
        type: 'user',
        uuid,
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: 'user', content },
      }) + '\r\n';
    const first = Buffer.from(message('stream-first', '请检查第一条消息。'));
    const split = first.indexOf(Buffer.from('请')) + 1;
    proc.stdin.write(first.subarray(0, split));
    proc.stdin.write(first.subarray(split));
    expect(await next('user', 'stream-first')).toMatchObject({
      isReplay: true,
      session_id: sessionId,
      message: { content: '请检查第一条消息。' },
    });
    await entered.promise;
    const second = message('stream-next', [
      { type: 'text', text: 'Continue' },
      { type: 'text', text: 'with this request.' },
    ]);
    proc.stdin.write(second);
    expect(await next('user', 'stream-next')).toMatchObject({
      session_id: sessionId,
      isReplay: true,
    });
    expect(await profile.client.submission(sessionId, 'stream-next')).toMatchObject({
      status: 'QUEUED',
      waitingFor: null,
      maxSteps: 3,
    });
    release.resolve();
    const result = await next('result', 'stream-next');
    expect(result).toMatchObject({
      sessionId,
      run: { outcome: 'DELIVERED', maxSteps: 3 },
      lastMessage: { text: 'stream answer 2' },
      user_message_uuids: ['stream-next'],
    });
    expect(await profile.client.waitForSubmission(sessionId, 'stream-next')).toMatchObject({
      status: 'APPLIED',
      runId: result.runId,
    });
    const original = frames.find(
      (frame) => frame.type === 'result' && frame.requestId === 'stream-first',
    );
    expect(original?.runId).toEqual(expect.any(String));
    expect(original?.runId).not.toBe(result.runId);
    expect(frames.some((frame) => frame.type === 'output.preview')).toBe(false);
    proc.stdin.end(second);
    expect(await next('result', 'stream-next')).toMatchObject({
      runId: result.runId,
      lastMessage: result.lastMessage,
    });
    expect(await finished, stderr).toEqual([0, null]);
    expect(calls).toBe(2);
    await expect(
      exec(process.execPath, [cli, '-p', '--replay-user-messages', '--json', 'wrong format'], {
        env,
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining('--input-format stream-json') });
  } finally {
    signal.removeEventListener('abort', stop);
    release.resolve();
    if (child?.exitCode === null) child.kill();
    await finished;
    await profile?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 60000);

test('prints one JSON result for piped input and resumes the same session without replaying work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-print-cli-'));
  let profile: Awaited<ReturnType<typeof harness>> | undefined;
  let calls = 0;
  try {
    profile = await harness(join(root, 'data'), async () => reply(`answer ${++calls}`));
    const env = {
      ...process.env,
      HORAE_SERVER_TOKEN: profile.token,
      HORAE_SERVER_URL: profile.url,
      HORAE_CLI_STATE_DIR: join(root, 'cli-state'),
    };
    const cli = resolve('dist/apps/cli/src/main.js');
    const child = spawn(process.execPath, [cli, '-p', '--output-format', 'json'], {
      env,
      cwd: root,
      windowsHide: true,
    });
    const finished = once(child, 'close');
    let stdout = '',
      stderr = '';
    child.stdout.setEncoding('utf8').on('data', (part) => {
      stdout += part;
    });
    child.stderr.setEncoding('utf8').on('data', (part) => {
      stderr += part;
    });
    child.stdin.end('first prompt from stdin');
    expect(await finished, stderr).toEqual([0, null]);
    const first = JSON.parse(stdout);
    expect(first).toMatchObject({
      sessionId: expect.any(String),
      run: { id: first.runId, outcome: 'DELIVERED' },
      lastMessage: { text: 'answer 1' },
    });
    const invoke = (...args: string[]) =>
      exec(process.execPath, [cli, ...args], { cwd: root, env });
    const replay = await invoke(
      '--print',
      '--resume',
      first.sessionId,
      '--output-format',
      'stream-json',
      '--include-partial-messages',
    );
    expect(
      replay.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .at(-1),
    ).toMatchObject({ type: 'run.status', run: { id: first.runId } });
    expect(calls).toBe(1);
    const next = JSON.parse(
      (await invoke('exec', '-r', first.sessionId, '--output-format', 'json', 'next prompt'))
        .stdout,
    );
    expect(next).toMatchObject({ sessionId: first.sessionId, lastMessage: { text: 'answer 2' } });
    expect(next.runId).not.toBe(first.runId);
    expect(await profile.client.result(first)).toMatchObject({
      run: { id: first.runId, outcome: 'DELIVERED', reason: 'DELIVERED' },
      lastMessage: { text: 'answer 1' },
    });
    await expect(
      invoke('-p', '--json', '--output-format', 'text', 'invalid'),
    ).rejects.toMatchObject({ code: 1 });
    await expect(
      invoke('-p', '--output-format', 'json', '--include-partial-messages', 'invalid'),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('stream-json') });
    await expect(
      invoke('exec', '--json', '--include-partial-messages', '--no-partial-messages', 'invalid'),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Choose either') });
    const durableReplay = await invoke(
      '-p',
      '-r',
      first.sessionId,
      '--run',
      first.runId,
      '--json',
      '--no-partial-messages',
    );
    const durableFrames = durableReplay.stdout
      .trim()
      .split('\n')
      .map((frame) => JSON.parse(frame));
    expect(durableFrames.some((frame) => frame.type === 'output.preview')).toBe(false);
    expect(durableFrames.at(-1)).toMatchObject({
      type: 'run.status',
      run: { outcome: 'DELIVERED' },
    });
    const continued = JSON.parse(
      (await invoke('-c', '-p', '--output-format', 'json', 'third prompt')).stdout,
    );
    expect(continued).toMatchObject({
      sessionId: first.sessionId,
      lastMessage: { text: 'answer 3' },
    });
    expect((await invoke('-p', '-c')).stdout.trim()).toBe('answer 3');
    const [history] = await readdir(join(env.HORAE_CLI_STATE_DIR, 'sessions'));
    expect(await readFile(join(env.HORAE_CLI_STATE_DIR, 'sessions', history!), 'utf8')).toBe(
      first.sessionId + '\n',
    );
    const other = join(root, 'another-project');
    await mkdir(other);
    for (const options of [
      { cwd: other, env },
      { cwd: root, env: { ...env, HORAE_SERVER_TOKEN: 'x'.repeat(48) } },
      { cwd: root, env: { ...env, HORAE_SERVER_URL: 'http://127.0.0.1:1' } },
    ]) {
      await expect(exec(process.execPath, [cli, '--continue'], options)).rejects.toMatchObject({
        stderr: expect.stringContaining('NO_PREVIOUS_SESSION'),
      });
    }
    await expect(invoke('-p', '--continue', '--resume', first.sessionId)).rejects.toMatchObject({
      stderr: expect.stringContaining('Choose --continue'),
    });
    expect(calls).toBe(3);
  } finally {
    await profile?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 60000);

test('forks a resumed CLI conversation at its public head and replays the same branch and run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-cli-fork-'));
  let profile: Awaited<ReturnType<typeof harness>> | undefined;
  let calls = 0;
  try {
    profile = await harness(join(root, 'data'), async () => reply(`answer ${++calls}`));
    const env = {
      ...process.env,
      HORAE_SERVER_TOKEN: profile.token,
      HORAE_SERVER_URL: profile.url,
      HORAE_CLI_STATE_DIR: join(root, 'history'),
    };
    const invoke = (...args: string[]) =>
      exec(
        process.execPath,
        [resolve('dist/apps/cli/src/main.js'), '-p', '--output-format', 'json', ...args],
        { cwd: root, env },
      );
    const parentId = '550e8400-e29b-41d4-a716-446655440000';
    const childId = '551e8400-e29b-41d4-a716-446655440001';
    const parentTitle = '接口复核 / R&D #7';
    const childTitle = 'worker-retrospective';
    const createArgs = [
      '--session-id=' + parentId,
      '-n',
      parentTitle,
      '--request-id',
      'open-parent',
      'original question',
    ];
    const parent = JSON.parse(
      (
        await exec(
          process.execPath,
          [resolve('dist/apps/cli/src/main.js'), '--output-format', 'json', ...createArgs],
          { cwd: root, env },
        )
      ).stdout,
    );
    expect(parent.sessionId).toBe(parentId);
    expect(JSON.parse((await invoke(...createArgs)).stdout).runId).toBe(parent.runId);
    await expect(invoke('--session-id', 'bad-id', 'another root')).rejects.toThrow(
      /INVALID_SESSION_ID/,
    );
    await expect(invoke('-r', parentId, '--session-id', childId, 'another root')).rejects.toThrow(
      /--fork-session/,
    );
    const before = await profile.client.session(parent.sessionId);
    expect(before).toMatchObject({ title: parentTitle, goal: 'original question' });
    expect(await profile.client.sessionByName(parentTitle)).toEqual(before);
    const branchArgs = [
      '--fork-session',
      '--request-id',
      'branch-history',
      '--session-id',
      childId,
      '--name',
      childTitle,
    ];
    const branch = JSON.parse((await invoke('-c', ...branchArgs)).stdout);
    expect(branch).toMatchObject({ type: 'session.forked', sourceSessionId: parent.sessionId });
    expect(branch.sessionId).not.toBe(parent.sessionId);
    expect(branch.sessionId).toBe(childId);
    expect(JSON.parse((await invoke('-c', ...branchArgs)).stdout)).toEqual(branch);
    expect(await profile.client.session(branch.sessionId)).toMatchObject({
      title: childTitle,
      forkedFrom: {
        sessionId: parent.sessionId,
        revision: before.revision,
        throughSequence: parent.lastMessage.sequence,
      },
      run: null,
    });
    expect(calls).toBe(1);
    const advance = ['--fork-session', '--request-id', 'branch-run', 'independent follow-up'];
    const delivered = JSON.parse((await invoke('-r', parentTitle, ...advance)).stdout);
    expect(delivered).toMatchObject({ lastMessage: { text: 'answer 2' } });
    expect(delivered.sessionId).not.toBe(parent.sessionId);
    expect(JSON.parse((await invoke('-c', ...advance)).stdout)).toEqual(delivered);
    await expect(
      invoke(
        '-r',
        parent.sessionId,
        '--fork-session',
        '--request-id',
        'branch-run',
        'edited follow-up',
      ),
    ).rejects.toMatchObject({ code: 1 });
    await expect(invoke('--fork-session')).rejects.toMatchObject({ code: 1 });
    expect((await profile.client.sessionByName(childTitle)).id).toBe(childId);
    await profile.client.fork(parentId, {
      requestId: 'second-title',
      boundary: 'latest',
      title: parentTitle,
    });
    await expect(profile.client.sessionByName(parentTitle)).rejects.toMatchObject({
      status: 409,
      code: 'AMBIGUOUS_SESSION_NAME',
    });
    await expect(invoke('-r', parentTitle, 'ambiguous prompt')).rejects.toThrow(
      /AMBIGUOUS_SESSION_NAME/,
    );
    expect((await profile.client.session(parentId)).goal).toBe('original question');
    expect(
      (await profile.client.archive(delivered.sessionId)).transcript.messages.map((m) => m.text),
    ).toEqual(['answer 1', 'independent follow-up', 'answer 2']);
    expect(await profile.client.session(parent.sessionId)).toEqual(before);
    expect(calls).toBe(2);
    const renamed = '审'.repeat(512);
    await profile.control.request('desktop.updateConversation', {
      taskId: parentId,
      expectedRevision: 1,
      title: renamed,
    });
    expect((await profile.client.sessionByName(renamed)).id).toBe(parentId);
    expect((await profile.client.sessionByName(parentTitle)).id).not.toBe(parentId);
    expect((await profile.client.session(parentId)).title).toBe(renamed);
    expect(
      JSON.parse((await invoke('--resume', renamed, '--run', parent.runId)).stdout),
    ).toMatchObject({ sessionId: parentId, runId: parent.runId });
    expect(calls).toBe(2);
  } finally {
    await profile?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 60000);

test('exec validates the exact final JSON before atomically replacing the output file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-session-cli-'));
  let profile: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    let calls = 0;
    profile = await harness(join(root, 'data'), async () =>
      reply(++calls === 1 ? '{"answer":42}' : '{"answer":"wrong"}'),
    );
    const schema = join(root, 'output.schema.json');
    const output = join(root, 'last.txt');
    await writeFile(
      schema,
      JSON.stringify({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        required: ['answer'],
        properties: { answer: { type: 'integer' } },
        additionalProperties: false,
      }),
    );
    const command = [
      resolve('dist/apps/cli/src/main.js'),
      'exec',
      '--json',
      '--server',
      profile.url,
      '--output-schema',
      schema,
      '--output-last-message',
      output,
    ];
    const env = { ...process.env, HORAE_SERVER_TOKEN: profile.token };
    const valid = await exec(process.execPath, [...command, 'answer in JSON'], { env });
    expect(valid.stderr).toBe('');
    expect(
      valid.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .at(-1),
    ).toMatchObject({
      type: 'run.status',
      run: { outcome: 'DELIVERED' },
    });
    expect(await readFile(output, 'utf8')).toBe('{"answer":42}');
    // AJV can compile an asynchronous validator. The CLI must await its verdict before publishing.
    const asyncSchema = JSON.parse(await readFile(schema, 'utf8'));
    await writeFile(schema, JSON.stringify({ ...asyncSchema, $async: true }));
    await expect(
      exec(process.execPath, [...command, 'answer in JSON again'], { env }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('OUTPUT_SCHEMA_MISMATCH'),
    });
    expect(await readFile(output, 'utf8')).toBe('{"answer":42}');
    expect(calls).toBe(2);
  } finally {
    await profile?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('print returns the validated structured value and applies the same turn limit to continuations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-session-structured-'));
  let profile: Awaited<ReturnType<typeof harness>> | undefined;
  try {
    let calls = 0;
    profile = await harness(join(root, 'data'), async () =>
      reply(++calls === 1 ? 'false' : 'null'),
    );
    const cli = resolve('dist/apps/cli/src/main.js');
    const env = {
      ...process.env,
      HORAE_SERVER_TOKEN: profile.token,
      HORAE_CLI_STATE_DIR: join(root, 'history'),
    };
    const invoke = (...args: string[]) =>
      exec(
        process.execPath,
        [cli, '-p', '--server', profile!.url, '--output-format', 'json', ...args],
        { env },
      );
    await expect(
      invoke('--json-schema', '{', '--max-turns', '1', 'Deliver JSON.'),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('OUTPUT_SCHEMA_INVALID') });
    await expect(
      invoke('--max-turns', '1', '--max-steps', '2', 'Deliver JSON.'),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('must agree') });
    expect(calls).toBe(0);
    const first = JSON.parse(
      (await invoke('--json-schema', '{"type":"boolean"}', '--max-turns', '1', 'Deliver JSON.'))
        .stdout,
    );
    expect(first).toMatchObject({
      structured_output: false,
      run: { outcome: 'DELIVERED', maxSteps: 1 },
    });
    const next = JSON.parse(
      (
        await invoke(
          '--resume',
          first.sessionId,
          '--max-turns',
          '2',
          '--json-schema',
          '{"type":"null"}',
          'Now return null.',
        )
      ).stdout,
    );
    expect(next).toMatchObject({
      sessionId: first.sessionId,
      structured_output: null,
      run: { outcome: 'DELIVERED', maxSteps: 2 },
    });
    expect(calls).toBe(2);
  } finally {
    await profile?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 60000);

test('uses one authenticated daemon for a named profile and restores its backup into a new profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-native-profile-'));
  const profiles = join(root, 'profiles');
  const daemonPath = resolve('dist/apps/daemon/src/main.js');
  const cliPath = resolve('dist/apps/cli/src/main.js');
  const unlockFile = join(root, 'unlock');
  await mkdir(profiles);
  await writeFile(unlockFile, randomBytes(32), { mode: 0o600 });
  const env = {
    ...process.env,
    HORAE_PROFILES_DIR: profiles,
    HORAE_VAULT_UNLOCK_FILE: unlockFile,
    HORAE_MODEL_API_KEY: 'OFFLINE-PROFILE-TEST-KEY',
  };
  const cli = (args: string[]) => exec(process.execPath, [cliPath, ...args], { env });
  const directory = join(profiles, 'native-test');
  let connection: PipeDaemonClient | undefined;
  try {
    await cli(['profile', 'create', 'native-test']);
    await cli([
      'profile',
      'model',
      'native-test',
      '--provider',
      'openai',
      '--model',
      'offline-native',
    ]);
    connection = await PipeDaemonClient.connect({
      daemonPath,
      nodePath: process.execPath,
      dataDir: directory,
      start: false,
    });
    const before = await connection.request<{ ownerEpoch: number }>('ping');
    const token = randomBytes(32).toString('base64url');
    const wrapper = spawn(
      process.execPath,
      [cliPath, 'serve', '--profile', 'native-test', '--port', '0'],
      {
        env: { ...env, HORAE_SERVER_TOKEN: token },
        windowsHide: true,
      },
    );
    const wrapperExit = once(wrapper, 'close');
    const lines = createInterface({ input: wrapper.stdout });
    try {
      const [ready] = await once(lines, 'line', { signal: AbortSignal.timeout(10_000) });
      const server = JSON.parse(String(ready));
      const client = new HoraeClient({ server: server.url, token });
      await expect(client.session('nonexistent-native-session')).rejects.toMatchObject({
        code: 'SESSION_NOT_FOUND',
      });
      expect(await connection.request('ping')).toMatchObject({ ownerEpoch: before.ownerEpoch });
    } finally {
      lines.close();
      wrapper.kill();
      await wrapperExit;
    }
    const backup = join(root, 'backup');
    await cli(['profile', 'backup', 'native-test', backup]);
    expect(await connection.request('ping')).toMatchObject({ ownerEpoch: before.ownerEpoch });
    await cli(['profile', 'restore', 'restore-test', backup]);
    expect(JSON.parse((await cli(['profile', 'list'])).stdout)).toEqual([
      'native-test',
      'restore-test',
    ]);
    expect(await stat(join(profiles, 'restore-test', 'horae.db'))).toMatchObject({
      size: expect.any(Number),
    });
    expect(await readdir(join(profiles, 'restore-test'))).not.toContain('.credentials');
    if (process.platform === 'linux' || process.platform === 'darwin') {
      expect((await stat(endpointPath(directory))).mode & 0o077).toBe(0);
      expect((await stat(join(directory, '.credentials'))).mode & 0o077).toBe(0);
    }
    await cli(['profile', 'stop', 'native-test']);
  } finally {
    await connection?.close();
    await cli(['profile', 'stop', 'native-test']).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);

test('reviews a real Git patch through exec and rejects a finding outside the selected changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'horae-review-api-'));
  const repository = join(root, 'repository');
  let profile: Awaited<ReturnType<typeof harness>> | undefined;
  const git = (...args: string[]) => exec('git', ['-C', repository, ...args]);
  let calls = 0;
  try {
    await exec('git', ['init', repository]);
    await writeFile(join(repository, 'app.ts'), 'export const value = 1;\n');
    await git('add', 'app.ts');
    await git(
      '-c',
      'user.name=Horae Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-m',
      'Initial',
    );
    await writeFile(join(repository, 'app.ts'), 'export const value = 2;\n');
    profile = await harness(join(root, 'profile'), async () => {
      const line = ++calls === 1 ? 1 : 9;
      return reply(
        JSON.stringify({
          summary: 'One behavior change',
          findings: [
            {
              priority: 2,
              path: 'app.ts',
              side: 'right',
              startLine: line,
              endLine: line,
              title: 'Unexpected value',
              explanation: 'The value changed for existing consumers.',
            },
          ],
        }),
      );
    });
    const args = [
      resolve('dist/apps/cli/src/main.js'),
      'review',
      repository,
      '--server',
      profile.url,
    ];
    const env = { ...process.env, HORAE_SERVER_TOKEN: profile.token };
    const { stdout } = await exec(process.execPath, args, { env });
    const result = JSON.parse(stdout);
    expect(result.findings).toEqual([
      expect.objectContaining({ path: 'app.ts', startLine: 1, priority: 2 }),
    ]);
    expect(result.runs).toHaveLength(1);
    await expect(exec(process.execPath, args, { env })).rejects.toMatchObject({
      stderr: expect.stringContaining('REVIEW_LOCATION_MISMATCH'),
    });
  } finally {
    await profile?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
