import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { buildRequest, createAdapter } from '../packages/providers/src/adapter.js';
import { nativeToolWireName } from '../packages/providers/src/native-conversation.js';
import {
  LIMITS,
  loadHarnessApi,
  readJson,
  readCarryBudget,
  safeCode,
} from '../tools/lifecycle-harness-common.mjs';
import { prepareHarness } from '../tools/lifecycle-harness-plan.mjs';
import {
  makeHarnessCredential,
  resumeOriginalRun,
  verifyExecutionGate,
} from '../tools/lifecycle-harness-run.mjs';
import {
  HarnessBudget,
  nativeEstimate,
  summarize,
  wireToolNames,
} from '../tools/lifecycle-harness-budget.mjs';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) {
    if (
      dirname(resolve(folder)) !== resolve(tmpdir()) ||
      !basename(folder).startsWith('horae-lifecycle-harness-')
    )
      throw Error('UNSAFE_TEST_CLEANUP');
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-lifecycle-harness-'));
  folders.push(directory);
  const source = join(directory, 'source');
  mkdirSync(source);
  const db = new Database(join(source, 'horae.db'));
  db.exec(
    'CREATE TABLE records(kind TEXT,id TEXT,json TEXT,PRIMARY KEY(kind,id)); PRAGMA user_version=4',
  );
  const put = (kind: string, id: string, value: unknown) =>
    db.prepare('INSERT INTO records VALUES(?,?,?)').run(kind, id, JSON.stringify(value));
  put('resource-api', 'api', {
    version: 2,
    id: 'api',
    revision: 1,
    label: 'Fixture',
    provider: 'anthropic',
    endpoint: 'https://api.deepseek.com/anthropic',
    credentialRef: '00000000-0000-4000-8000-000000000001',
    credentialGeneration: 1,
    quotaGroupId: 'api',
    quota: { concurrency: 2 },
    enabled: true,
    deleted: false,
  });
  put('resource-model', 'model', {
    version: 2,
    id: 'model',
    revision: 1,
    label: 'Fixture',
    apiConnectionId: 'api',
    model: 'deepseek-flash',
    parameters: {},
    capabilities: { contextTokens: 262144, structuredText: true, nativeTools: true },
    maxOutputTokens: 8192,
    enabled: true,
    deleted: false,
    verification: 'VERIFIED',
  });
  put('user-message', 'private-conversation', { text: 'SOURCE_CONVERSATION_MUST_NOT_BE_COPIED' });
  db.close();
  return { directory, source, output: join(directory, 'campaign') };
}
const transportPlan = () => ({
  inputTokenCeiling: 262144,
  endpointOrigin: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  tasks: [],
  design: { limitations: [] },
});
const body = () =>
  JSON.stringify({
    model: 'deepseek-flash',
    max_tokens: 1600,
    stream: true,
    messages: [{ role: 'user', content: 'fixture' }],
  });

it('prepares real frozen authority tasks without reading a vault, changing schema4 or copying user conversations', async () => {
  const f = fixture(),
    before = readFileSync(join(f.source, 'horae.db'));
  const plan = await prepareHarness({
    sourceDataDir: f.source,
    modelId: 'model',
    output: f.output,
  });
  expect(readFileSync(join(f.source, 'horae.db'))).toEqual(before);
  expect(plan.providerCalls).toBe(0);
  expect(plan.tasks).toHaveLength(8);
  expect(plan.tasks.map((t: { arm: string }) => t.arm)).toEqual([
    'DIRECT',
    'DISCOVER',
    'DISCOVER',
    'DIRECT',
    'DIRECT',
    'DISCOVER',
    'DISCOVER',
    'DIRECT',
  ]);
  expect(plan.design.overrides).toEqual({
    parameters: { thinking: 'disabled', reasoningEffort: 'low' },
    maxOutputTokens: 1600,
    nativeTools: true,
    endpoint: 'https://api.deepseek.com/anthropic',
  });
  expect(plan.inputTokenCeiling).toBe(262144);
  expect(plan.sourceCapabilities.contextTokens).toBe(262144);
  expect(() => verifyExecutionGate(plan, '')).toThrow(
    'HARNESS_EXPLICIT_PLAN_AUTHORIZATION_REQUIRED',
  );
  expect(() => verifyExecutionGate({ ...plan, model: 'changed' }, plan.planHash)).toThrow();
  expect(() => verifyExecutionGate(plan, plan.planHash)).not.toThrow();
  const api = await loadHarnessApi(),
    store = new api.Store(plan.dataDir),
    artifacts = new api.ArtifactStore(plan.dataDir);
  try {
    const pack = JSON.parse(artifacts.read(plan.packHash).toString('utf8'));
    expect(pack.confirmationDesign.repetitions).toBe(2);
    expect(pack.cases).toHaveLength(2);
    expect(store.listRecords('evaluation-slot')).toHaveLength(8);
    expect(store.getRecord('user-message', 'private-conversation')).toBeUndefined();
    expect(
      readFileSync(join(plan.dataDir, 'horae.db')).includes(
        Buffer.from('SOURCE_CONVERSATION_MUST_NOT_BE_COPIED'),
      ),
    ).toBe(false);
    const policies = ['DIRECT', 'DISCOVER'].map(
      (arm) => store.getRecord('harness-policy', plan.design.policies[arm]).manifest,
    );
    const normalized = policies.map((p: { name: string; toolSurface: { mode: string } }) => ({
      ...p,
      name: '',
      toolSurface: { ...p.toolSurface, mode: '' },
    }));
    expect(normalized[0]).toEqual(normalized[1]);
    expect(policies.map((p) => p.toolSurface.mode)).toEqual(['DIRECT', 'DISCOVER']);
  } finally {
    artifacts.close();
    store.close();
  }
  const client = await api.KernelClient.open(plan.dataDir);
  try {
    const names: string[][] = [];
    for (const task of plan.tasks.slice(0, 2)) {
      await resumeOriginalRun(api, client, task);
      const current = await client.request('control.userTask', { taskId: task.taskId, limit: 1 });
      const issued = await client.request('user.nextTurn', {
        id: randomUUID(),
        taskId: task.taskId,
        ownerEpoch: current.view.task.ownerEpoch,
        runId: task.runId,
      });
      names.push(wireToolNames(issued.execution.request.native.body.tools));
      expect(issued.execution.config).not.toHaveProperty('credentialRef');
      const credential = makeHarnessCredential(
        plan,
        {
          credentialRef: '00000000-0000-4000-8000-000000000001',
          provider: 'anthropic',
          endpoint: 'https://api.deepseek.com/anthropic',
        },
        client,
        {
          get: async (reference: string) => {
            expect(reference).toBe('00000000-0000-4000-8000-000000000001');
            return 'fixture-not-a-provider-key';
          },
        },
      );
      expect(await credential(issued.execution.config)).toEqual({
        apiKey: 'fixture-not-a-provider-key',
        lease: { apiConnectionId: 'api', credentialGeneration: 1, quotaGroupId: 'api' },
      });
      expect(
        Buffer.byteLength(
          JSON.stringify(buildRequest(issued.execution.config, issued.execution.request)),
        ),
      ).toBeLessThanOrEqual(LIMITS.requestBytes);
    }
    expect(names[0]).toContain(nativeToolWireName('objects.read'));
    expect(names[1]).toContain(nativeToolWireName('tools.discover'));
    expect(names[1]).not.toContain(nativeToolWireName('objects.read'));
  } finally {
    await client.close();
  }
  expect(readJson(join(f.output, 'preregistration.json')).planHash).toBe(plan.planHash);
}, 20000);

function multiTurnFixture(tool: unknown, ordinal: number) {
  const block = tool
    ? { type: 'tool_use', id: 'fixture-call-' + ordinal, name: 'horae_tool', input: {} }
    : { type: 'text', text: '' };
  const delta = tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify({ call: tool }) }
    : {
        type: 'text_delta',
        text: JSON.stringify({ nonce: 'lifecycle-source-20261112', count: 3, sum: 107 }),
      };
  return [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'fixture-' + ordinal,
          type: 'message',
          role: 'assistant',
          model: 'deepseek-flash',
          content: [],
          usage: { input_tokens: 5, output_tokens: 0 },
        },
      },
    ],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: block }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 30 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
}

it('keeps actual DIRECT and DISCOVER tool continuations within the revised bounded SDK transport', async () => {
  const f = fixture(),
    api = await loadHarnessApi();
  const plan = await prepareHarness({
    sourceDataDir: f.source,
    modelId: 'model',
    output: f.output,
  });
  const client = await api.KernelClient.open(plan.dataDir),
    trials = [],
    wireByArm = [];
  const credential = makeHarnessCredential(
    plan,
    {
      credentialRef: '00000000-0000-4000-8000-000000000001',
      provider: 'anthropic',
      endpoint: 'https://api.deepseek.com/anthropic',
    },
    client,
    { get: async () => 'fixture-not-a-provider-key' },
  );
  try {
    for (const task of plan.tasks.slice(0, 2)) {
      const reader = new Database(join(plan.dataDir, 'horae.db'), {
        readonly: true,
        fileMustExist: true,
      });
      let ref;
      try {
        ref = JSON.parse(
          (
            reader
              .prepare(
                "SELECT json FROM records WHERE kind='runtime-object' AND json_extract(json,'$.taskId')=? LIMIT 1",
              )
              .get(task.taskId) as { json: string }
          ).json,
        ).ref;
      } finally {
        reader.close();
      }
      const calls = [
        ...(task.arm === 'DISCOVER'
          ? [{ name: 'tools.discover', arguments: { names: ['objects.read'] } }]
          : []),
        {
          name: 'objects.read',
          arguments: { objectId: ref.id, version: ref.version, offsetBytes: 0, maxBytes: 8192 },
        },
      ];
      let ordinal = 0;
      const wire = new HarnessBudget(plan, async () => {
        const tool = calls[ordinal];
        ordinal++;
        return new Response(multiTurnFixture(tool, ordinal), {
          headers: { 'content-type': 'text/event-stream' },
        });
      });
      await resumeOriginalRun(api, client, task);
      const outcome = await api.runRuntimeEvaluationTrial(
        client,
        plan.dataDir,
        {
          experimentId: plan.experimentId,
          trial: {
            id: task.trialId,
            experimentId: plan.experimentId,
            caseId: task.caseId,
            taskId: task.taskId,
            runId: task.runId,
            slotId: task.slotId,
            policyHash: task.policyHash,
            checkpointHash: null,
          },
        },
        {
          credential,
          fetch: (input: any, init: any) => wire.fetch(task.trialId, input, init),
          requestTimeoutMs: 5000,
          signal: AbortSignal.timeout(15000),
        },
      );
      trials.push({ arm: task.arm, outcome });
      wireByArm.push({ arm: task.arm, attempts: wire.attempts });
      writeFileSync(
        join(
          'research/lifecycle-architecture-audit-20261110',
          `l5-harness-multiturn-${task.arm}-${Date.now()}.json`,
        ),
        JSON.stringify(
          {
            kind: 'SDK_FAKE_TRANSPORT_MECHANISM_ONLY',
            paidRequests: 0,
            arm: task.arm,
            outcome,
            attempts: wire.attempts,
          },
          null,
          2,
        ) + '\n',
        { flag: 'wx' },
      );
      expect(outcome.status).toBe('PASS');
      expect(ordinal).toBe(task.arm === 'DIRECT' ? 2 : 3);
      expect(wire.attempts.every((a: { bytes: number }) => a.bytes <= LIMITS.requestBytes)).toBe(
        true,
      );
    }
    expect(wireByArm.flatMap((x) => x.attempts).some((a) => a.bytes > 65536)).toBe(true);
    expect(trials).toHaveLength(2);
  } finally {
    await client.close();
  }
}, 20000);

it('rejects a changed credential lease before touching the vault', async () => {
  const plan = {
    model: 'deepseek-flash',
    endpointOrigin: 'https://api.deepseek.com',
    apiId: 'api',
    credentialGeneration: 1,
    quotaGroupId: 'api',
  };
  let decrypted = false,
    requested = 0;
  const resolveCredential = makeHarnessCredential(
    plan,
    {
      credentialRef: 'frozen-ref',
      provider: 'anthropic',
      endpoint: 'https://api.deepseek.com/anthropic',
    },
    {
      request: async () => {
        requested++;
        return {
          credentialRef: 'changed-ref',
          apiConnectionId: 'api',
          credentialGeneration: 2,
          quotaGroupId: 'api',
        };
      },
    },
    {
      get: async () => {
        decrypted = true;
        return 'fixture';
      },
    },
  );
  await expect(
    resolveCredential({
      id: 'binding',
      provider: 'anthropic',
      revision: 1,
      model: plan.model,
      baseUrl: 'https://api.deepseek.com/anthropic',
    }),
  ).rejects.toThrow('HARNESS_CREDENTIAL_SCOPE_MISMATCH');
  expect(decrypted).toBe(false);
  expect(requested).toBe(1);
});

it('enforces every HTTP retry, body/output/model scope and conservative unknown-usage reservation', async () => {
  const plan = transportPlan(),
    guard = new HarnessBudget(plan, async () => new Response('', { status: 500 }));
  for (let i = 0; i < 6; i++)
    await guard.fetch('trial', 'https://api.deepseek.com/anthropic/v1/messages', { body: body() });
  await expect(
    guard.fetch('trial', 'https://api.deepseek.com/anthropic/v1/messages', { body: body() }),
  ).rejects.toThrow('HARNESS_TRIAL_HTTP_LIMIT');
  expect(guard.attempts).toHaveLength(6);
  expect(guard.reconcile('trial', []).status).toBe('UNKNOWN_RESERVED');
  expect(guard.exposure()).toBe(6 * guard.reservation());
  await expect(
    guard.fetch('other', 'https://other.example/messages', { body: body() }),
  ).rejects.toThrow('HARNESS_REQUEST_OUT_OF_SCOPE');
  await expect(
    guard.fetch('other', 'https://api.deepseek.com/messages', {
      body: 'x'.repeat(LIMITS.requestBytes + 1),
    }),
  ).rejects.toThrow('HARNESS_REQUEST_OUT_OF_SCOPE');
  await expect(
    guard.fetch('other', 'https://api.deepseek.com/messages', {
      body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 8192, stream: true }),
    }),
  ).rejects.toThrow('HARNESS_REQUEST_OUT_OF_SCOPE');
  expect(summarize(plan, [], new HarnessBudget(plan)).money.estimatedMicroUsd).toBeNull();
  expect(summarize(plan, [], new HarnessBudget(plan)).executionState).toBe('NO_PROVIDER_REQUESTS');
});

it('keeps full planned denominators and independently rejects incorrect or unknown usage', () => {
  expect(
    nativeEstimate({
      terminal: true,
      hasErrors: false,
      nativeUsage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50 },
    }),
  ).toMatchObject({ microUsd: 43 });
  expect(
    nativeEstimate({ terminal: false, nativeUsage: { input_tokens: 100, output_tokens: 10 } }),
  ).toBeNull();
  expect(
    nativeEstimate({
      terminal: true,
      nativeUsage: { input_tokens: 100, output_tokens: 10, surprise_fee: 3 },
    }),
  ).toBeNull();
  const plan = {
    ...transportPlan(),
    tasks: ['DIRECT', 'DISCOVER'].flatMap((arm) =>
      Array.from({ length: 4 }, (_, i) => ({ trialId: arm + i, arm })),
    ),
  };
  const summary = summarize(
    plan,
    [
      {
        trialId: 'DIRECT0',
        arm: 'DIRECT',
        delivery: true,
        grade: 'FAIL',
        elapsedMs: 10,
        userInterventions: 0,
      },
    ],
    new HarnessBudget(plan),
  );
  expect(summary.byArm[0]).toMatchObject({
    planned: 4,
    completionRate: 0.25,
    independentPassRate: 0,
  });
  expect(summary.outstanding).toHaveLength(7);
  expect(safeCode(new Error('secret material example'))).toBe('LIFECYCLE_HARNESS_FAILED');
});

it('carries the previous real HTTP and unknown exposure into the activity hard limits', async () => {
  const f = fixture(),
    path = join(f.directory, 'previous-summary.json');
  writeFileSync(
    path,
    JSON.stringify({
      kind: 'lifecycle-real-model-pilot-v1',
      planHash: 'a'.repeat(64),
      http: [{ status: 200 }],
      activityHttpCalls: 2,
      money: {
        budgetMicroUsd: 2000000,
        conservativeExposureMicroUsd: 43162,
        carry: { httpCalls: 1 },
        estimatedMicroUsd: null,
      },
    }),
  );
  const carryBudget = readCarryBudget(path);
  expect(carryBudget).toMatchObject({ httpCalls: 2, exposureMicroUsd: 43162, unknown: true });
  expect(carryBudget.sha256).toMatch(/^[a-f0-9]{64}$/);
  const guard = new HarnessBudget(
    { ...transportPlan(), carryBudget },
    async () => new Response('', { status: 200 }),
  );
  for (let i = 0; i < 46; i++) {
    await guard.fetch('trial-' + i, 'https://api.deepseek.com/anthropic/v1/messages', {
      body: body(),
    });
    guard.reconcile('trial-' + i, [
      { terminal: true, hasErrors: false, nativeUsage: { input_tokens: 1, output_tokens: 1 } },
    ]);
  }
  await expect(
    guard.fetch('last', 'https://api.deepseek.com/anthropic/v1/messages', { body: body() }),
  ).rejects.toThrow('HARNESS_CAMPAIGN_BUDGET_EXHAUSTED');
  expect(guard.attempts).toHaveLength(46);
  expect(guard.exposure()).toBe(43162 + 46 * 2);
  const summary = summarize({ ...transportPlan(), carryBudget }, [], guard);
  expect(summary.activityHttpCalls).toBe(48);
  expect(summary.money.estimatedMicroUsd).toBeNull();
  const nearlySpent = new HarnessBudget(
    { ...transportPlan(), carryBudget: { ...carryBudget, exposureMicroUsd: 1999999 } },
    async () => new Response(''),
  );
  await expect(
    nearlySpent.fetch('budget', 'https://api.deepseek.com/anthropic/v1/messages', { body: body() }),
  ).rejects.toThrow('HARNESS_CAMPAIGN_BUDGET_EXHAUSTED');
  expect(nearlySpent.attempts).toHaveLength(0);
});

it('observes the real Anthropic SDK request through the real provider adapter, with only transport mocked', async () => {
  let sawInitBody = false;
  const sse = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'fixture',
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'deepseek-flash',
          usage: { input_tokens: 5, output_tokens: 0 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fixture' } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 2 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
  const guard = new HarnessBudget(transportPlan(), async (_input: unknown, init: RequestInit) => {
    sawInitBody ||= typeof init?.body === 'string';
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  });
  const adapter = createAdapter(
    {
      id: 'fixture',
      label: 'Fixture',
      revision: 1,
      provider: 'anthropic',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/anthropic',
      endpointProfile: 'custom-https',
      parameters: { thinking: 'disabled', reasoningEffort: 'low' },
      capabilities: { streaming: true, nativeContinuation: false, tools: false, reasoning: false },
    },
    {
      apiKey: 'fixture-not-a-provider-key',
      fetch: (input, init) => guard.fetch('sdk', input, init),
    },
  );
  const events = [];
  for await (const event of adapter.stream({
    prompt: 'No external request: SDK transport fixture.',
    maxOutputTokens: 1600,
  }))
    events.push(event);
  expect(sawInitBody).toBe(true);
  expect(guard.attempts).toHaveLength(1);
  expect(events.some((e) => e.type === 'finish' && e.reason === 'complete')).toBe(true);
  expect(guard.attempts[0].bodyHash).toMatch(/^[a-f0-9]{64}$/);
  const request = new Request('https://api.deepseek.com/anthropic/v1/messages', {
    method: 'POST',
    body: body(),
  });
  await guard.fetch('request-only', request);
  expect(await request.text()).toBe(body());
});

function assertFakeDelivery(plan: any, task: any, outcome: any, wire: any) {
  const read = new Database(join(plan.dataDir, 'horae.db'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const get = (kind: string, id: string) =>
      JSON.parse(
        (
          read.prepare('SELECT json FROM records WHERE kind=? AND id=?').get(kind, id) as {
            json: string;
          }
        ).json,
      );
    const terminal = get('evaluation-trial-closed', task.trialId);
    writeFileSync(
      join(
        'research/lifecycle-architecture-audit-20261110',
        `l5-harness-host-diagnostic-${Date.now()}.json`,
      ),
      JSON.stringify(
        {
          kind: 'SDK_FAKE_TRANSPORT_MECHANISM_ONLY',
          paidRequests: 0,
          wireAttempts: wire.attempts.filter(
            (a: { trialId: string }) => a.trialId === task.trialId,
          ),
          outcome,
          terminal,
          candidates: read.prepare("SELECT json FROM records WHERE kind='candidate-version'").all(),
          messages: read
            .prepare(
              "SELECT json FROM records WHERE kind='user-message' AND json_extract(json,'$.role')='assistant'",
            )
            .all(),
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx' },
    );
    expect(outcome.status).toBe('FAIL');
    expect(terminal).toMatchObject({
      delivery: true,
      reason: 'DELIVERED',
    });
    const grade = get('evaluation-grade', outcome.gradeHash);
    expect(grade.dimensions.find((d: { kind: string }) => d.kind === 'EXACT_JSON').status).toBe(
      'PASS',
    );
    expect(grade.dimensions.find((d: { kind: string }) => d.kind === 'EVIDENCE_BOUND').status).toBe(
      'FAIL',
    );
  } finally {
    read.close();
  }
}

it('drives the real evaluation host to an actual delivery terminal without weakening its source-evidence grader', async () => {
  const f = fixture(),
    api = await loadHarnessApi();
  const plan = await prepareHarness({
    sourceDataDir: f.source,
    modelId: 'model',
    output: f.output,
  });
  const client = await api.KernelClient.open(plan.dataDir);
  const text = JSON.stringify({ nonce: 'lifecycle-source-20261112', count: 3, sum: 107 });
  const events = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'host-fixture',
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'deepseek-flash',
          usage: { input_tokens: 5, output_tokens: 0 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 30 },
      },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
  let calls = 0;
  const wire = new HarnessBudget(plan, async (input: any, init: any) => {
    const url = new URL(
      typeof input === 'string' || input instanceof URL ? String(input) : input.url,
    );
    expect(url.pathname).toBe('/anthropic/v1/messages');
    const sent = JSON.parse(init.body);
    expect(sent.tools.length).toBeGreaterThan(0);
    expect(sent.tools.every((tool: Record<string, unknown>) => !('type' in tool))).toBe(true);
    calls++;
    return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
  });
  const credential = makeHarnessCredential(
    plan,
    {
      credentialRef: '00000000-0000-4000-8000-000000000001',
      provider: 'anthropic',
      endpoint: 'https://api.deepseek.com/anthropic',
    },
    client,
    { get: async () => 'fixture-not-a-provider-key' },
  );
  try {
    for (const task of plan.tasks.slice(0, 2)) {
      await resumeOriginalRun(api, client, task);
      const outcome = await api.runRuntimeEvaluationTrial(
        client,
        plan.dataDir,
        {
          experimentId: plan.experimentId,
          trial: {
            id: task.trialId,
            experimentId: plan.experimentId,
            caseId: task.caseId,
            taskId: task.taskId,
            runId: task.runId,
            slotId: task.slotId,
            policyHash: task.policyHash,
            checkpointHash: null,
          },
        },
        {
          credential,
          fetch: (input: any, init: any) => wire.fetch(task.trialId, input, init),
          requestTimeoutMs: 5000,
          signal: AbortSignal.timeout(10000),
        },
      );
      expect(
        wire.attempts.filter((a: { trialId: string }) => a.trialId === task.trialId),
      ).toHaveLength(1);
      assertFakeDelivery(plan, task, outcome, wire);
    }
    expect(calls).toBe(2);
    expect(
      wire.attempts
        .map((a: { bytes: number }) => a.bytes)
        .every((n: number) => n <= LIMITS.requestBytes),
    ).toBe(true);
  } finally {
    await client.close();
  }
}, 20000);
