import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { createCallProfile } from '../packages/contracts/src/pricing.js';
import type { ModelExecutionRecord } from '../packages/contracts/src/model-execution.js';
import { AssistantPreview } from '../packages/control/src/assistant-preview.js';
import { executePreparedModelTurn } from '../packages/kernel/src/model-runner.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { accountCapacity, ResourceQuotaAuthority } from '../packages/kernel/src/resource-quota.js';
import { ResourcesRequests } from '../packages/kernel/src/worker-endpoints/resources.js';
import { ModelRequests } from '../packages/kernel/src/worker-endpoints/model.js';
import { recoveryNotices } from '../packages/kernel/src/tool-recovery.js';
import { rateLimitDelay } from '../packages/providers/src/rate-limit.js';
import type { ProviderEvent } from '../packages/providers/src/types.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

const environments: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  for (const env of environments.splice(0)) {
    env.artifacts.close();
    env.close();
  }
});

function fixture(native = true) {
  const env = branchFixture(500, native);
  environments.push(env);
  const resources = new ModelResourceAuthority(env.store, env.artifacts);
  const ports = {
    ...env,
    resources,
    resourceQuota: new ResourceQuotaAuthority(env.store, resources),
    dataDir: env.directory,
    modelTaskPlan: () => null,
    controlReceipt: () => ({ found: false as const }),
  };
  const requests: string[] = [];
  const client = {
    view: async (taskId: string) => env.engine.view(taskId),
    request: async (name: keyof typeof ModelRequests | 'resources.command', input: unknown) => {
      requests.push(name);
      return name === 'resources.command'
        ? ResourcesRequests[name](ports, input)
        : ModelRequests[name](ports, input);
    },
    onStopped: () => () => {},
    putArtifact: async (text: string) => env.artifacts.put(text),
  } as unknown as Parameters<typeof executePreparedModelTurn>[0];
  const perform = async (
    execution: ModelExecutionRecord,
    fetch: typeof globalThis.fetch,
    stop?: AbortController,
    observe?: (event: ProviderEvent) => void,
  ) => {
    const preview = new AssistantPreview(execution.operationId);
    const events: ProviderEvent[] = [];
    const waits: unknown[] = [];
    await executePreparedModelTurn(client, env.directory, execution, {
      credential: () => 'offline-secret',
      fetch,
      ...(stop && { signal: stop.signal }),
      cancelTaskOnAbort: false,
      observeStream(event, seq) {
        events.push(event);
        preview.observe(event, seq);
        if (event.type === 'rate-limit-wait') waits.push(preview.read({})?.rateLimitWait);
        observe?.(event);
      },
    });
    expect(waits).toEqual(
      events.flatMap((event) =>
        event.type === 'rate-limit-wait' ? [{ attempt: 1, retryAt: event.retryAt }] : [],
      ),
    );
    return { view: env.engine.userGet({ taskId: execution.taskId })!, events, preview };
  };
  const issue = (provider: 'openai' | 'anthropic' | 'google' = 'openai') => {
    const id = randomUUID(),
      taskId = randomUUID();
    env.store.putRecord('connection', id, {
      id,
      revision: 1,
      provider,
      model: 'offline-model',
      label: 'fixture',
      deleted: false,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
    });
    env.engine.userCreate(taskId, {
      ...env.input,
      connectionId: id,
      priceProfile: createCallProfile({
        id: 'offline',
        provider,
        model: 'offline-model',
        maxOutputTokens: 100,
        nativeTools: native,
      }),
    });
    env.start(taskId);
    return env.issue(taskId).execution!;
  };
  return { env, perform, issue, requests, resources, quota: ports.resourceQuota };
}

it('rechecks the issued lease, current authorization, token and physical request quota in the actor', () => {
  const { env, resources, quota } = fixture();
  const api = {
    version: 2 as const,
    id: 'bound-api',
    revision: 1,
    label: 'Bound account',
    provider: 'openai' as const,
    endpoint: 'https://offline.invalid/v1',
    credentialRef: randomUUID(),
    credentialGeneration: 1,
    quotaGroupId: 'shared',
    quota: { concurrency: 1, requestsPerMinute: 2 },
    enabled: true,
    deleted: false,
  };
  resources.saveApi(api, null);
  resources.saveModel({ id: 'bound-model', apiConnectionId: api.id, model: 'offline-model' });
  const { slot } = resources.materialize('bound-model');
  const taskId = randomUUID();
  env.engine.userCreate(taskId, {
    ...env.input,
    connectionId: slot.modelBinding.connectionId,
    maxOutputTokens: slot.maxOutputTokens,
    priceProfile: slot.priceProfile,
  });
  env.start(taskId);
  const issued = env.issue(taskId),
    op = issued.execution!;
  const credential = resources.credential(op.config.id, op.config.revision)!;
  const { view } = env.engine.modelRelease({
    id: randomUUID(),
    taskId,
    operationId: op.operationId,
    ownerEpoch: issued.view.task.ownerEpoch,
    credentialLease: {
      apiConnectionId: credential.apiConnectionId,
      credentialGeneration: credential.credentialGeneration,
      quotaGroupId: credential.quotaGroupId,
    },
  });
  const request = {
    operationId: op.operationId,
    requestArtifactHash: op.requestArtifactHash,
    revision: view.task.revision,
  };
  const retry = () => quota.retry(request, env.owner.epoch);
  expect(quota.retry({ ...request, requestArtifactHash: 'a'.repeat(64) }, env.owner.epoch)).toBe(
    false,
  );
  expect(quota.retry(request, env.owner.epoch + 1)).toBe(false);
  for (const changes of [
    { credentialGeneration: 2 },
    { quota: { concurrency: 1, requestsPerMinute: 1 } },
    { quota: { concurrency: 1, tokensPerMinute: 1 } },
  ]) {
    env.store.putRecord('resource-api', api.id, { ...api, ...changes });
    expect(retry()).toBe(false);
  }
  env.store.putRecord('resource-api', api.id, api);
  env.store.putRecord('task', taskId, {
    ...view.task,
    authorizationVersion: view.task.authorizationVersion + 1,
  });
  expect(retry()).toBe(false);
  env.store.putRecord('task', taskId, view.task);
  expect(retry()).toBe(true);
  expect(retry()).toBe(false);
  expect(env.store.listRecords('resource-release')).toHaveLength(1);
  expect(accountCapacity(env.store, { ...api, quota: { ...api.quota, concurrency: 4 } })).toBe(
    'MODEL_ACCOUNT_BUSY',
  );
});

function sse(...events: { type?: string; [key: string]: unknown }[]) {
  return new Response(
    events
      .map(
        (event) =>
          (event.type?.startsWith('response.') || !event.type
            ? ''
            : 'event: ' + event.type + '\n') +
          'data: ' +
          JSON.stringify(event) +
          '\n\n',
      )
      .join(''),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}
function openai(output: unknown[], limit = false, usage = true) {
  const status = limit ? 'incomplete' : 'completed';
  return sse({
    type: 'response.' + status,
    response: {
      id: 'offline',
      model: 'offline-model',
      status,
      output,
      service_tier: 'default',
      ...(limit && { incomplete_details: { reason: 'max_output_tokens' } }),
      ...(usage && {
        usage: {
          input_tokens: 20,
          output_tokens: 80,
          total_tokens: 100,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      }),
    },
  });
}
function message(text: string) {
  return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] };
}
function throttle(
  after = '0',
  status = 429,
  error: unknown = { type: 'rate_limit_error', message: 'temporary' },
) {
  return Response.json({ error }, { status, headers: { 'Retry-After': after } });
}

it.each(['openai', 'anthropic', 'google'] as const)(
  'retries an explicit %s throttle once in the released operation with identical body and credentials',
  async (provider) => {
    const { perform, issue, requests } = fixture(false);
    const op = issue(provider);
    const calls: unknown[] = [];
    const { view, events, preview } = await perform(op, async (input, init) => {
      calls.push([String(input), init?.body, Object.fromEntries(new Headers(init?.headers))]);
      if (calls.length === 1) return throttle();
      if (provider === 'google')
        return sse({
          modelVersion: 'offline-model',
          candidates: [{ index: 0, content: { parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
        });
      if (provider === 'anthropic')
        return sse(
          {
            type: 'message_start',
            message: {
              id: 'm1',
              model: 'offline-model',
              usage: { input_tokens: 4, output_tokens: 0 },
            },
          },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 2 },
          },
          { type: 'message_stop' },
        );
      return openai([message('Done.')]);
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(requests).toEqual(['model.release', 'resources.command', 'model.result']);
    expect(events.filter((e) => e.type === 'rate-limit-wait')).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('offline-secret');
    expect(preview.read({})?.rateLimitWait).toBeUndefined();
    expect(view.run?.reason).toBe('DELIVERED');
    expect(view.view.task.spent).toBe(1);
    expect(view.turns).toHaveLength(1);
  },
);

it.each(['openai', 'anthropic', 'google'] as const)(
  'stops after exactly two HTTP refusals without an extra SDK retry on %s',
  async (provider) => {
    const { perform, issue, requests } = fixture(false);
    let attempts = 0;
    const { view, events } = await perform(issue(provider), async () => {
      attempts++;
      return throttle('0', 429, {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        type: 'rate_limit_error',
        message: 'Too many requests',
      });
    });
    expect(attempts).toBe(2);
    expect(requests.filter((key) => key === 'model.release')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'rate-limit-wait')).toHaveLength(1);
    expect(view.run?.reason).toBe('MODEL_REQUEST_REJECTED');
    expect(view.turns).toHaveLength(1);
    expect(view.toolRequests).toEqual([]);
  },
);

it.each([
  'abort',
  'disconnect',
  'rejected',
  'monetary',
  '503',
  'insufficient_quota',
  'long',
  'broken-stream',
] as const)('does not send again on %s', async (mode) => {
  const { env, issue, perform } = fixture();
  const op = mode === 'monetary' ? (env.start(), env.issue().execution!) : issue();
  const stop = new AbortController();
  let calls = 0;
  const { view, events } = await perform(
    op,
    async () => {
      calls++;
      if (mode === 'broken-stream')
        return sse(
          { type: 'response.output_text.delta', delta: 'prefix' },
          { type: 'error', status: 429 },
        );
      if (mode === '503') return throttle('0', 503);
      if (mode === 'long') return throttle('90');
      if (mode === 'insufficient_quota')
        return throttle('0', 429, { code: mode, message: 'rate limit' });
      return throttle();
    },
    stop,
    (event) => {
      if (event.type !== 'rate-limit-wait') return;
      if (mode === 'abort') stop.abort();
      if (mode === 'disconnect')
        env.store.putRecord('connection', op.config.id, { ...op.config, deleted: true });
    },
  );
  expect(calls).toBe(mode === 'rejected' ? 2 : 1);
  expect(events.filter((e) => e.type === 'rate-limit-wait')).toHaveLength(
    ['abort', 'disconnect', 'rejected'].includes(mode) ? 1 : 0,
  );
  expect(view.toolRequests).toEqual([]);
  expect(view.view.operations.find((it) => it.id === op.operationId)?.status).toBe(
    ['503', 'broken-stream', 'monetary'].includes(mode) ? 'UNKNOWN' : 'FAILED',
  );
});

it('honors explicit delays and rejects ambiguous, paid and permanently denied responses', async () => {
  const now = Date.UTC(2026, 1, 1);
  expect(await rateLimitDelay(throttle('2'))).toBe(2000);
  expect(await rateLimitDelay(throttle(new Date(now + 7000).toUTCString()), now)).toBe(7000);
  expect(await rateLimitDelay(throttle('100'))).toBeNull();
  expect(await rateLimitDelay(throttle('not a date'))).toBeNull();
  for (const error of [
    { code: 'insufficient_quota' },
    { message: 'unsupported rate limit' },
    { message: '余额不足，限流' },
    { message: 'permission denied' },
    { type: 'rate_limit_error', usage: { output_tokens: 3 } },
    { code: 'unknown' },
  ])
    expect(await rateLimitDelay(throttle('1', 429, error))).toBeNull();
  for (const error of [
    { status: 'RESOURCE_EXHAUSTED', message: 'Too many requests' },
    { code: 'rate_limit_exceeded' },
    { type: 'rate_limit_error' },
    { __type: 'ThrottlingException' },
  ])
    expect(await rateLimitDelay(throttle('1', 429, error))).toBe(1000);
});

it.each([true, false])(
  'recovers once from an empty or reasoning-only terminal, keeping private output out of history (native=%s)',
  async (native) => {
    const { env, perform } = fixture(native);
    env.start();
    const first = await perform(env.issue().execution!, async () =>
      openai([{ ...message(''), reasoning_content: 'PRIVATE_THOUGHT' }]),
    );
    expect(first.view.run?.state).toBe('ACTIVE');
    expect(first.view.messages.at(-1)?.excerpt).toBe(recoveryNotices.empty);
    const next = env.issue().execution!;
    expect(JSON.stringify(next.request)).toContain('EMPTY_REPLY_RECOVERY');
    expect(JSON.stringify(next.request)).not.toContain('PRIVATE_THOUGHT');
    const second = await perform(next, async () => openai([]));
    expect(second.view.run?.state).toBe('STOPPED');
    expect(second.view.view.task.spent).toBe(20);
    expect(second.view.toolRequests).toEqual([]);
  },
);

it.each([true, false])(
  'does not reclassify refusals or unknown bills as empty answers (%s)',
  async (refusal) => {
    const { env, perform } = fixture();
    env.start();
    const output = refusal
      ? [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'No' }] }]
      : [];
    const { view } = await perform(env.issue().execution!, async () =>
      openai(output, false, refusal),
    );
    expect(view.run?.state).toBe('STOPPED');
    expect(view.messages.at(-1)?.excerpt).not.toBe(recoveryNotices.empty);
  },
);

it.each([true, false])(
  'discards even syntactically closed length-limited edits and requests fresh arguments (native=%s)',
  async (native) => {
    const { env, perform } = fixture(native);
    addBranchProject(env);
    env.engine.userEnableWorkspace({
      taskId: env.taskId,
      expectedRevision: env.engine.view(env.taskId).task.revision,
    });
    env.start();
    const revision = env.current().workspace!.revisionHash;
    const args = {
      expectedRevisionHash: revision,
      edits: [{ op: 'create', path: 'bait.tex', expectedHash: null, content: 'UNCONFIRMED' }],
    };
    const output = native
      ? [
          {
            type: 'function_call',
            id: 'i',
            call_id: 'c',
            name: 'workspace_edit',
            status: 'incomplete',
            arguments: JSON.stringify(args),
          },
        ]
      : [
          message(
            JSON.stringify({
              ...proposal('tool', '写入。'),
              tool: { name: 'workspace.edit', arguments: args },
            }),
          ),
        ];
    const { view } = await perform(env.issue().execution!, async () => openai(output, true));
    expect(view.run?.state).toBe('ACTIVE');
    expect(view.messages.at(-1)?.excerpt).toBe(recoveryNotices.write);
    expect(view.workspace?.revisionHash).toBe(revision);
    expect(view.toolRequests).toEqual([]);
    const next = JSON.stringify(env.issue().execution!.request);
    expect(next).toContain('WRITE_RECOVERY');
    expect(next).not.toMatch(/UNCONFIRMED|bait\.tex/);
  },
);
