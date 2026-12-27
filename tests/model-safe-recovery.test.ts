import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { PROJECT_LIMITS } from '../packages/contracts/src/project.js';
import { NativeSessionAuthority } from '../packages/kernel/src/native-session.js';
import { createCallProfile } from '../packages/contracts/src/pricing.js';
import type { ModelExecutionRecord } from '../packages/contracts/src/model-execution.js';
import { AssistantPreview } from '../packages/control/src/assistant-preview.js';
import { executePreparedModelTurn } from '../packages/kernel/src/model-runner.js';
import { runReleasedToolBatch } from '../packages/kernel/src/tool-batch-runner.js';
import { orderedTaskTools } from '../packages/kernel/src/task-read-ledger.js';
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

function fixture(native = true, mode: 'general' | 'coding' = 'general', goal?: string) {
  const env = branchFixture(500, native, mode, goal);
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
    request: async (
      name: keyof typeof ModelRequests | 'resources.command' | 'user.toolResult',
      input: unknown,
    ) => {
      requests.push(name);
      if (name === 'user.toolResult') return env.engine.userToolResult(input);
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
        event.type === 'rate-limit-wait'
          ? [{ attempt: 1, retryAt: event.retryAt, ...(event.reason && { reason: event.reason }) }]
          : [],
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
  return { env, perform, issue, requests, resources, quota: ports.resourceQuota, client };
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

function codingLoopFixture(
  steps = 16,
  indexing?: 'full' | 'no-directory' | 'unindexed',
  initial = 'second',
) {
  const { env, perform, client } = fixture(
    true,
    'coding',
    indexing ? 'Edit the workspace files and verify the changes.' : undefined,
  );
  addBranchProject(env, { 'b.txt': initial, 'c.txt': 'third' });
  env.engine.userEnableWorkspace({
    taskId: env.taskId,
    expectedRevision: env.engine.view(env.taskId).task.revision,
  });
  if (indexing && indexing !== 'unindexed')
    env.engine.runtimeBind(env.taskId, 'SINGLE', 'offline', indexing === 'no-directory');
  env.start(env.taskId, steps);
  const ledger = () => orderedTaskTools(env.store, env.taskId);
  let seq = 0;
  const tool = (name: string, args: unknown) => ({
    type: 'function_call',
    id: 'item-' + ++seq,
    call_id: 'call-' + seq,
    name,
    status: 'completed',
    arguments: JSON.stringify(args),
  });
  const turn = async (output: unknown[], count: number) => {
    const issued = env.issue().execution!;
    await perform(issued, async () => openai(output));
    const releases = Array.from({ length: count }, () => env.release());
    expect(releases.every((r) => r.released)).toBe(true);
    if (releases.length) await runReleasedToolBatch(client, env.directory, releases);
    return issued.request.native!.body.input as Array<{
      type?: string;
      call_id?: string;
      output?: string;
      content?: string;
    }>;
  };
  const edit = (path = 'a.txt') =>
    turn(
      [
        tool('workspace_edit', {
          expectedRevisionHash: env.current().workspace!.revisionHash,
          edits: [{ op: 'create', path, expectedHash: null, content: 'created' }],
        }),
      ],
      1,
    );
  const read = (names: string, count = names.length, maxBytes = 4096) =>
    turn(
      [...names].map((name) =>
        tool('workspace_read', { path: name + '.txt', offsetBytes: 0, maxBytes }),
      ),
      count,
    );
  return { env, ledger, edit, read, turn, tool, perform, client };
}

it('counts repeated rejected edits by the attempted work, not identical diagnostic text', async () => {
  const { env, turn, tool, ledger } = codingLoopFixture();
  const head = env.current().workspace!.revisionHash;
  const submit = (path: string, order = false) => {
    const create = order
      ? { expectedHash: null, path, op: 'create' }
      : { op: 'create', path, expectedHash: null };
    return turn([tool('workspace_edit', { expectedRevisionHash: head, edits: [create] })], 0);
  };
  const repeats = () =>
    env.store.getRecord<{ repeatedProposals: number }>('user-state', env.taskId)!.repeatedProposals;
  await submit('initial.txt');
  expect(repeats()).toBe(1);
  await submit('initial.txt', true);
  expect(repeats()).toBe(2);
  await submit('another.txt');
  expect(repeats()).toBe(1);
  expect(ledger()).toHaveLength(0);
  expect(env.current().workspace!.revisionHash).toBe(head);
});

it('distinguishes revised siblings when the same malformed member still aborts the batch', async () => {
  const { env, turn, tool, ledger } = codingLoopFixture();
  const head = env.current().workspace!.revisionHash;
  const submit = (content: string) =>
    turn(
      [
        tool('workspace_edit', {
          expectedRevisionHash: head,
          edits: [{ path: 'must-decide', expectedHash: null }],
        }),
        tool('workspace_edit', {
          expectedRevisionHash: head,
          edits: [{ op: 'create', path: 'fresh', expectedHash: null, content }],
        }),
      ],
      0,
    );
  const repeats = () =>
    env.store.getRecord<{ repeatedProposals: number }>('user-state', env.taskId)!.repeatedProposals;
  await submit('v1');
  const input = await submit('v2');
  expect(input.some((i) => i.output?.includes('BATCH_ABORTED'))).toBe(true);
  expect(repeats()).toBe(1);
  await submit('v2');
  expect(repeats()).toBe(2);
  expect(ledger()).toHaveLength(0);
  expect(env.current().workspace!.revisionHash).toBe(head);
});

it.each([true, false])(
  'keeps the automatic reasoning comparison aligned with rejected batch identity (same %s)',
  async (same) => {
    const { env, turn, tool } = codingLoopFixture();
    env.engine.userReasoningPolicyConfigure({
      taskId: env.taskId,
      expectedRevision: env.engine.view(env.taskId).task.revision,
      mode: 'AUTO',
      reason: 'Synthetic comparison. No model or provider is invoked.',
    });
    const head = env.current().workspace!.revisionHash;
    const reject = (path: string) =>
      turn(
        [
          tool('workspace_edit', {
            expectedRevisionHash: head,
            edits: [{ op: 'create', path, expectedHash: null }],
          }),
        ],
        0,
      );
    await reject('one');
    await reject(same ? 'one' : 'two');
    const state = env.current().state;
    expect(state.repeatedProposals).toBe(same ? 2 : 1);
    const issued = env.issue();
    const triggers = env.engine.userReasoningTriggers({ taskId: env.taskId, limit: 8 }).triggers;
    if (same) {
      expect(triggers).toHaveLength(1);
      expect(triggers[0]).toMatchObject({
        normalizedProposalHash: state.lastProposalHash,
        status: 'STARTED',
      });
      expect(issued.turn?.reasoning).toBeDefined();
    } else {
      expect(triggers).toEqual([]);
      expect(issued.turn?.reasoning).toBeUndefined();
    }
  },
);
it('preserves the twelve-attempt breaker across fresh native ids for truly identical refusals', async () => {
  const { env, turn, tool, ledger } = codingLoopFixture();
  const head = env.current().workspace!.revisionHash;
  for (let i = 0; i < 12; i++) {
    await turn(
      [
        tool('workspace_edit', {
          expectedRevisionHash: head,
          edits: [{ op: 'create', path: 'same', expectedHash: null }],
        }),
      ],
      0,
    );
    expect(env.current().state.repeatedProposals).toBe(i + 1);
    if (i < 11) expect(env.current().run?.state).toBe('ACTIVE');
  }
  expect(env.current().run).toMatchObject({ state: 'STOPPED', reason: 'REPEATED_PROPOSAL' });
  expect(ledger()).toEqual([]);
});

it.each([false, true])(
  'binds an atomic replacement to both original calls without a partial commit (overlap %s)',
  async (overlap) => {
    const { env, ledger, tool, turn } = codingLoopFixture();
    const head = env.current().workspace!.revisionHash;
    const change = (path: string, text: string, oldText: string, newText: string) => ({
      path,
      op: 'replace',
      expectedHash: createHash('sha256').update(text).digest('hex'),
      oldText,
      newText,
    });
    const call = (...edits: unknown[]) =>
      tool('workspace_edit', { expectedRevisionHash: head, edits });
    await turn(
      [
        call(
          change('b.txt', 'second', 'se', 'SE'),
          change('b.txt', 'second', overlap ? 'eco' : 'nd', 'ND'),
        ),
        call(change('c.txt', 'third', 'third', 'done')),
      ],
      1,
    );
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]!.call).toMatchObject({
      arguments: {
        edits: [
          { op: 'patch', path: 'b.txt' },
          { op: 'replace', path: 'c.txt' },
        ],
      },
    });
    expect(env.current().workspace!.revisionHash === head).toBe(overlap);
    const next = await turn([message('Review complete.')], 0);
    const results = next.filter((x) => x.type === 'function_call_output');
    expect(results.map((r) => r.call_id)).toEqual(['call-1', 'call-2']);
    expect(results[0]!.output).toBe(results[1]!.output);
    const receipt = JSON.parse(results[0]!.output!);
    expect(receipt.status).toBe(overlap ? 'CONFLICT' : 'OK');
    if (!overlap)
      expect(receipt.payload.changes.map((c: { path: string }) => c.path)).toEqual([
        'b.txt',
        'c.txt',
      ]);
    else expect(receipt.payload.code).toBe('WORKSPACE_PATCH_CONFLICT');
  },
);

it.each([false, true])(
  'recognizes an applied operation despite revision churn and leaves the remainder untouched (stale %s)',
  async (stale) => {
    const { env, ledger, turn, tool } = codingLoopFixture();
    const head = () => env.current().workspace!.revisionHash;
    const base = head();
    const edit = {
      op: 'replace',
      path: 'b.txt',
      expectedHash: createHash('sha256').update('second').digest('hex'),
      oldText: 'second',
      newText: 'updated',
    };
    const other = { op: 'create', path: 'extra.txt', expectedHash: null, content: 'unrelated' };
    const write = (expectedRevisionHash: string, ...edits: unknown[]) =>
      tool('workspace_edit', { expectedRevisionHash, edits });
    await turn([write(base, edit)], 1);
    const committed = head();
    expect(committed).not.toBe(base);
    for (const args of [[write(stale ? base : committed, edit)], [write(committed, other, edit)]]) {
      await turn(args, 0);
      expect(env.release().released).toBe(false);
      expect(head()).toBe(committed);
    }
    expect(
      ledger()
        .slice(1)
        .map((r) => r.reason),
    ).toEqual(['WORKSPACE_EDIT_ALREADY_APPLIED', 'WORKSPACE_EDIT_PARTIALLY_APPLIED']);
    expect(
      ledger()
        .slice(1)
        .every((r) => r.resultStatus === 'CONFLICT' && r.writtenBytesReserved === 0),
    ).toBe(true);
    await turn([write(committed, other)], 1);
    expect(head()).not.toBe(committed);
  },
);

it.each([
  ['missing anchor', 'WORKSPACE_REPLACE_NOT_UNIQUE'],
  ['overlap', 'WORKSPACE_PATCH_CONFLICT'],
  ['unchanged', 'WORKSPACE_NO_CHANGE'],
  ['wrong base', 'WORKSPACE_FILE_CONFLICT'],
  ['old revision', 'WORKSPACE_REVISION_CONFLICT'],
] as const)(
  'stops an unchanged deterministic conflict without dispatching twice (%s)',
  async (kind, code) => {
    const { env, turn, tool, ledger } = codingLoopFixture();
    const head = env.current().workspace!.revisionHash;
    const base = {
      path: 'b.txt',
      expectedHash: createHash('sha256').update('second').digest('hex'),
    };
    const edit =
      kind === 'missing anchor'
        ? { op: 'replace', ...base, oldText: 'absent', newText: 'fixed' }
        : kind === 'overlap'
          ? {
              op: 'patch',
              ...base,
              hunks: [
                { oldText: 'se', newText: 'SE' },
                { oldText: 'eco', newText: 'ECO' },
              ],
            }
          : {
              op: 'write',
              ...base,
              content: kind === 'unchanged' ? 'second' : 'fresh',
              ...(kind === 'wrong base' && { expectedHash: 'f'.repeat(64) }),
            };
    const repeat = () =>
      tool('workspace_edit', {
        expectedRevisionHash: kind === 'old revision' ? 'f'.repeat(64) : head,
        edits: [edit],
      });
    await turn([repeat()], 1);
    expect(ledger().at(-1)).toMatchObject({
      state: 'FAILED',
      resultStatus: 'CONFLICT',
      reason: code,
    });
    const budget = env.current().toolBudget;
    await turn([repeat()], 0);
    expect(ledger().at(-1)).toMatchObject({
      state: 'FAILED',
      reason: 'EDIT_LOOP_STALLED',
      attempt: 0,
      resultArtifactHash: null,
      receiptArtifactHash: null,
    });
    expect(env.current().run).toMatchObject({ state: 'STOPPED', reason: 'EDIT_LOOP_STALLED' });
    expect(env.current().workspace!.revisionHash).toBe(head);
    expect(env.current().toolBudget).toEqual(budget);
  },
);

it.each([false, true])(
  'keeps both files at the same head after a split CRLF and permits a corrected anchor (%s)',
  async (correct) => {
    const chat = useChatFixture();
    try {
      const before = 'one\r\ntwo\nthree';
      const { env, ledger, tool, turn, read } = codingLoopFixture(16, 'full', before);
      const head = () => env.current().workspace!.revisionHash;
      const start = head();
      await read('bc');
      const digest = (s: string) => createHash('sha256').update(s).digest('hex');
      const change = (fix: boolean) => [
        tool('workspace_edit', {
          expectedRevisionHash: start,
          edits: [
            { op: 'write', path: 'c.txt', expectedHash: digest('third'), content: 'changed' },
          ],
        }),
        tool('workspace_edit', {
          expectedRevisionHash: start,
          edits: [
            {
              op: 'replace',
              path: 'b.txt',
              expectedHash: digest(before),
              oldText: fix ? '\r\ntwo' : '\ntwo',
              newText: '\r\nsecond',
            },
          ],
        }),
      ];
      await turn(change(false), 1);
      expect(ledger().at(-1)).toMatchObject({
        state: 'FAILED',
        reason: 'WORKSPACE_REPLACE_SPLITS_CRLF',
      });
      expect(head()).toBe(start);
      const retry = await turn(change(correct), correct ? 1 : 0);
      const prior = retry
        .filter((r) => r.type === 'function_call_output')
        .slice(-2)
        .map((r) => JSON.parse(r.output!));
      expect(prior).toEqual([
        expect.objectContaining({
          status: 'CONFLICT',
          code: 'WORKSPACE_REPLACE_SPLITS_CRLF',
          atomicEdit: expect.stringMatching(/^v3\./),
        }),
        { status: 'CONFLICT', sameTransactionAs: 'projectToolObservations[2]' },
      ]);
      expect(prior[0].nextRevisionHash).toBeUndefined();
      if (!correct) {
        expect(ledger().at(-1)).toMatchObject({ reason: 'EDIT_LOOP_STALLED', attempt: 0 });
        expect(head()).toBe(start);
        return;
      }
      expect(head()).not.toBe(start);
      expect(ledger().at(-1)).toMatchObject({ state: 'SUCCEEDED', resultStatus: 'OK' });
      await read('bc');
      const finish = await turn([message('Checked both files.')], 0);
      const files = finish
        .filter((r) => r.type === 'function_call_output')
        .slice(-2)
        .map((r) => JSON.parse(r.output!).payload.text);
      expect(files).toEqual(['one\r\nsecond\nthree', 'changed']);
    } finally {
      chat.mockRestore();
    }
  },
);

it('allows a corrected revision, a different edit, or a retry following a new observation', async () => {
  const { env, turn, tool, ledger, read } = codingLoopFixture();
  const head = env.current().workspace!.revisionHash;
  const base = { path: 'b.txt', expectedHash: createHash('sha256').update('second').digest('hex') };
  const attempt = (oldText: string, revision = head) =>
    tool('workspace_edit', {
      expectedRevisionHash: revision,
      edits: [{ ...base, op: 'replace', oldText, newText: 'fixed' }],
    });
  await turn([attempt('unknown')], 1);
  await read('b');
  await turn([attempt('unknown')], 1);
  await turn([attempt('second', 'f'.repeat(64))], 1);
  await turn([attempt('second')], 1);
  expect(ledger().map((r) => r.resultStatus)).toEqual([
    'CONFLICT',
    'OK',
    'CONFLICT',
    'CONFLICT',
    'OK',
  ]);
  expect(env.current().workspace!.revisionHash).not.toBe(head);
});

it.each([
  'full',
  'omitted',
  'reference',
  'wrong hash',
  'duplicate',
  'recalled',
  'different turn',
  'wrong ordinal',
  'also omitted',
] as const)(
  'only stops a repeated conflict when the issued evidence is intact (%s)',
  async (mode) => {
    const { env, tool, turn, ledger } = codingLoopFixture();
    const head = env.current().workspace!.revisionHash;
    const edit = () =>
      tool('workspace_edit', {
        expectedRevisionHash: head,
        edits: [
          {
            op: 'replace',
            path: 'b.txt',
            expectedHash: createHash('sha256').update('second').digest('hex'),
            oldText: 'absent',
            newText: 'corrected',
          },
        ],
      });
    await turn([edit()], 1);
    const previous = ledger()[0]!;
    expect(previous.reason).toBe('WORKSPACE_REPLACE_NOT_UNIQUE');
    const session = NativeSessionAuthority.prototype;
    const prepare = session.prepare;
    const projected = vi.spyOn(session, 'prepare').mockImplementation(function (
      this: NativeSessionAuthority,
      input,
    ) {
      const prepared = prepare.call(this, input);
      const native = prepared.request.native!;
      const wire = native.body.input as { role?: string; content: string }[];
      const last = wire.at(-1)!;
      expect(last.role).toBe('user');
      const envelope = JSON.parse(last.content);
      const packet = envelope.currentPacket ? JSON.parse(envelope.currentPacket) : envelope;
      const rows = packet.projectToolObservations;
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row.requestId).toBe(previous.id);
      if (mode === 'omitted') packet.projectToolObservations = [];
      if (mode === 'reference') {
        delete row.content;
        row.contentReference = 'projectToolObservations[99].content';
      }
      if (mode === 'wrong hash') row.resultArtifactHash = 'f'.repeat(64);
      if (mode === 'duplicate') rows.push({ ...row });
      if (mode === 'recalled') row.recalled = true;
      if (mode === 'different turn') packet.turnId = 'other';
      if (mode === 'wrong ordinal') packet.turnOrdinal++;
      if (mode === 'also omitted') packet.omittedToolObservations = [{ requestId: previous.id }];
      if (envelope.currentPacket) envelope.currentPacket = JSON.stringify(packet);
      // Remove earlier native blocks too. The full private request.prompt
      // remains available locally, but it is not the provider-visible packet.
      native.body.input = [{ ...last, content: JSON.stringify(envelope) }];
      return prepared;
    });
    try {
      await turn([edit()], 0);
    } finally {
      projected.mockRestore();
    }
    const tail = ledger().at(-1)!;
    expect(ledger()).toHaveLength(2);
    if (mode === 'full')
      expect(tail).toMatchObject({ state: 'FAILED', reason: 'EDIT_LOOP_STALLED', attempt: 0 });
    else expect(tail).toMatchObject({ state: 'QUEUED', reason: null, attempt: 0 });
    expect(env.current().workspace!.revisionHash).toBe(head);
  },
);

it.each(['edit request', 'read request', 'old arguments', 'detached context'] as const)(
  'does not suppress a tool on inconsistent immutable evidence (%s)',
  async (mode) => {
    const { env, ledger, edit, read, turn, tool, perform } = codingLoopFixture();
    const repeat = () =>
      tool('workspace_edit', {
        expectedRevisionHash: env.current().workspace!.revisionHash,
        edits: [
          {
            op: 'replace',
            path: 'b.txt',
            expectedHash: createHash('sha256').update('second').digest('hex'),
            oldText: 'absent',
            newText: 'fixed',
          },
        ],
      });
    if (mode === 'read request') {
      await edit();
      await read('a');
    } else await turn([repeat()], 1);
    const prior = ledger().at(-1)!;
    const head = env.current().workspace!.revisionHash;
    const issued = env.issue().execution!;
    await perform(issued, async () => {
      if (mode === 'old arguments') {
        const result = env.store.getRecord<{ nativeCompletionHash: string }>(
          'model-result',
          prior.sourceOperationId,
        )!;
        const completion = JSON.parse(
          env.artifacts.read(result.nativeCompletionHash).toString('utf8'),
        );
        completion.calls[0].arguments.edits[0].newText = 'different';
        result.nativeCompletionHash = env.artifacts.put(JSON.stringify(completion)).hash;
        env.store.putRecord('model-result', prior.sourceOperationId, result);
      } else {
        const record = env.store.getRecord<ModelExecutionRecord>(
          'model-execution',
          issued.operationId,
        )!;
        if (mode === 'detached context') record.contextArtifactHash = 'b'.repeat(64);
        else record.request.native!.body.instructions += ' different request';
        env.store.putRecord('model-execution', issued.operationId, record);
      }
      return openai([
        mode === 'read request'
          ? tool('workspace_read', { path: 'a.txt', offsetBytes: 0, maxBytes: 4096 })
          : repeat(),
      ]);
    });
    expect(ledger().at(-1)).toMatchObject({ state: 'QUEUED', reason: null, attempt: 0 });
    expect(env.current().workspace!.revisionHash).toBe(head);
  },
);

it('recognizes reordering of non-overlapping hunks while preserving every original call and hash', async () => {
  const { env, turn, tool, ledger } = codingLoopFixture();
  const base = env.current().workspace!.revisionHash;
  const changes = [
    { oldText: 'se', newText: 'SE' },
    { oldText: 'nd', newText: 'ND' },
  ];
  const patch = (reverse: boolean, revision: string) =>
    tool('workspace_edit', {
      expectedRevisionHash: revision,
      edits: [
        {
          op: 'patch',
          path: 'b.txt',
          expectedHash: createHash('sha256').update('second').digest('hex'),
          hunks: reverse ? changes.toReversed() : changes,
        },
      ],
    });
  await turn([patch(false, base)], 1);
  const head = env.current().workspace!.revisionHash;
  await turn([patch(true, head)], 0);
  expect(env.release().released).toBe(false);
  expect(ledger().at(-1)).toMatchObject({
    resultStatus: 'CONFLICT',
    reason: 'WORKSPACE_EDIT_ALREADY_APPLIED',
  });
  await turn([patch(false, head)], 0);
  const rows = ledger();
  expect(new Set(rows.map((r) => r.argsHash)).size).toBe(3);
  expect(rows[2]?.reason).toBe('EDIT_LOOP_STALLED');
  expect(env.current().workspace!.revisionHash).toBe(head);
});

it.each(['patch', 'native', 'chat', 'corrected', 'changed base'] as const)(
  'compares repeated overlapping hunks against the original file (%s)',
  async (mode) => {
    const chat = mode === 'chat' ? useChatFixture() : undefined;
    try {
      const { env, turn, tool, ledger } = codingLoopFixture(16, 'full');
      const head = env.current().workspace!.revisionHash;
      const file = {
        path: 'b.txt',
        expectedHash: createHash('sha256').update('second').digest('hex'),
      };
      const submit = (retry: boolean) => {
        const hunks = [
          { oldText: 'se', newText: 'SE' },
          { oldText: retry && mode === 'corrected' ? 'nd' : 'eco', newText: 'ECO' },
        ];
        if (retry) hunks.reverse();
        const request = (edit: object) =>
          tool('workspace_edit', {
            expectedRevisionHash: retry && mode === 'changed base' ? 'a'.repeat(64) : head,
            edits: [{ ...file, ...edit }],
          });
        return mode === 'patch'
          ? [request({ op: 'patch', hunks })]
          : hunks.map((h) => request({ op: 'replace', ...h }));
      };
      await turn(submit(false), 1);
      expect(ledger()).toHaveLength(1);
      expect(ledger()[0]?.reason).toBe('WORKSPACE_PATCH_CONFLICT');
      const revise = mode === 'corrected' || mode === 'changed base';
      await turn(submit(true), revise ? 1 : 0);
      const rows = ledger();
      expect(rows).toHaveLength(2);
      expect(rows[0]!.argsHash).not.toBe(rows[1]!.argsHash);
      if (mode === 'corrected') expect(rows[1]?.resultStatus).toBe('OK');
      else if (mode === 'changed base') expect(rows[1]?.reason).toBe('WORKSPACE_REVISION_CONFLICT');
      else
        expect(rows[1]).toMatchObject({ state: 'FAILED', reason: 'EDIT_LOOP_STALLED', attempt: 0 });
      if (mode !== 'corrected') expect(env.current().workspace!.revisionHash).toBe(head);
    } finally {
      chat?.mockRestore();
    }
  },
);

it('binds a repeated edit to the task packet in a plain text turn', async () => {
  const { env, client } = fixture(false, 'coding');
  addBranchProject(env, { 'b.txt': 'second' });
  env.engine.userEnableWorkspace({
    taskId: env.taskId,
    expectedRevision: env.engine.view(env.taskId).task.revision,
  });
  env.start(env.taskId, 10);
  const head = env.current().workspace!.revisionHash;
  const attempt = () =>
    env.settle(env.issue(), {
      ...proposal('tool'),
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: head,
          edits: [
            {
              op: 'replace',
              path: 'b.txt',
              expectedHash: createHash('sha256').update('second').digest('hex'),
              oldText: 'absent',
              newText: 'edited',
            },
          ],
        },
      },
    });
  attempt();
  await runReleasedToolBatch(client, env.directory, [env.release()]);
  attempt();
  expect(orderedTaskTools(env.store, env.taskId).map((r) => r.reason)).toEqual([
    'WORKSPACE_REPLACE_NOT_UNIQUE',
    'EDIT_LOOP_STALLED',
  ]);
  expect(env.current().workspace!.revisionHash).toBe(head);
});

it('does not suppress a corrected hunk pair that keeps all source anchors', async () => {
  const { env, turn, tool, ledger } = codingLoopFixture();
  const base = env.current().workspace!.revisionHash;
  const apply = (other: string) =>
    tool('workspace_edit', {
      expectedRevisionHash: base,
      edits: [
        {
          op: 'patch',
          path: 'b.txt',
          expectedHash: createHash('sha256').update('second').digest('hex'),
          hunks: [
            { oldText: 'se', newText: 'new' },
            { oldText: other, newText: 'ending' },
          ],
        },
      ],
    });
  await turn([apply('eco')], 1);
  await turn([apply('nd')], 1);
  expect(ledger().map((r) => r.resultStatus)).toEqual(['CONFLICT', 'OK']);
  expect(env.current().workspace!.revisionHash).not.toBe(base);
});

it('stops one unchanged edit retry after a local receipt without consuming another execution', async () => {
  const { env, ledger, edit, turn, tool } = codingLoopFixture();
  const base = env.current().workspace!.revisionHash;
  await edit();
  const head = env.current().workspace!.revisionHash;
  const repeat = (expectedRevisionHash: string) =>
    tool('workspace_edit', {
      expectedRevisionHash,
      edits: [{ op: 'create', path: 'a.txt', expectedHash: null, content: 'created' }],
    });
  await turn([repeat(head)], 0);
  expect(env.release().released).toBe(false);
  expect(ledger().at(-1)?.reason).toBe('WORKSPACE_EDIT_ALREADY_APPLIED');
  const allocated = env.current().toolBudget.callsAllocated;
  await turn([repeat(base)], 0);
  expect(ledger().at(-1)).toMatchObject({
    state: 'FAILED',
    reason: 'EDIT_LOOP_STALLED',
    attempt: 0,
    resultArtifactHash: null,
    receiptArtifactHash: null,
  });
  expect(env.current().run).toMatchObject({ state: 'STOPPED', reason: 'EDIT_LOOP_STALLED' });
  expect(env.current().workspace!.revisionHash).toBe(head);
  expect(env.current().toolBudget.callsAllocated).toBe(allocated);
});

it('qualifies native tool commentary and retains the original tool correlation', async () => {
  const { env, turn, tool, ledger } = codingLoopFixture();
  await turn(
    [message('Inspecting files. Tests passed.'), tool('workspace_read', { path: 'b.txt' })],
    1,
  );
  const view = env.current();
  expect(view.messages.at(-1)).toMatchObject({
    kind: 'tool',
    excerpt: expect.stringContaining('Test results are unverified'),
  });
  expect(ledger().at(-1)).toMatchObject({ state: 'SUCCEEDED', call: { name: 'workspace.read' } });
  const next = await turn([message('Review complete.')], 0);
  expect(next.filter((v) => v.type === 'function_call_output').map((v) => v.call_id)).toEqual([
    'call-1',
  ]);
});

it('qualifies plain coding prose without losing the answer or inventing an execution', async () => {
  const { env, turn } = codingLoopFixture();
  await turn(
    [
      message(
        'I inspected the implementation. All three public tests pass. Review the edge cases.',
      ),
    ],
    0,
  );
  const reply = env.current().messages.at(-1)!.excerpt;
  expect(reply).toContain('I inspected the implementation.');
  expect(reply).toContain('Test results are unverified');
  expect(reply).not.toContain('tests pass');
  expect(reply).toContain('Review the edge cases.');
  expect(env.current().run?.reason).toBe('DELIVERED');
});

it('interrupts a reversed batch before dispatch and stops a subset retry without fabricating receipts', async () => {
  const { env, ledger, edit, read } = codingLoopFixture();
  await edit();
  await read('ab');
  const before = env.current();
  await read('ba', 0);
  const blocked = ledger().slice(-2);
  expect(blocked.map((r) => r.reason)).toEqual(['READ_ALREADY_VISIBLE', 'READ_ALREADY_VISIBLE']);
  for (const r of blocked)
    expect(r).toMatchObject({
      state: 'FAILED',
      attempt: 0,
      attemptId: null,
      resultArtifactHash: null,
      receiptArtifactHash: null,
      resultStatus: null,
      scannedBytesReserved: 0,
      resultBytesReserved: 0,
    });
  expect(env.release().released).toBe(false);
  expect(env.current().toolBudget).toEqual(before.toolBudget);
  expect(env.current().run?.state).toBe('ACTIVE');
  const input = await read('b', 0);
  const current = JSON.parse(input.at(-1)!.content!);
  const recoveryPacket = current.currentPacket ? JSON.parse(current.currentPacket) : current;
  expect(recoveryPacket.readRecovery).toMatchObject({
    reason: 'READ_ALREADY_VISIBLE',
    executed: false,
    remainingRecoveryAttempts: 0,
  });
  const reused = recoveryPacket.readRecovery.reuse.map(
    (i: number) => JSON.parse(recoveryPacket.projectToolObservations[i].content).payload.path,
  );
  expect(reused.sort()).toEqual(['a.txt', 'b.txt']);
  expect(JSON.stringify(recoveryPacket.readRecovery)).not.toContain('.txt');
  const outcomes = input.filter((x) => x.type === 'function_call_output');
  expect(outcomes.slice(-2).map((x) => x.call_id)).toEqual(['call-4', 'call-5']);
  for (const entry of outcomes.slice(-2))
    expect(JSON.parse(entry.output!)).toEqual({ status: 'FAILED', reason: 'READ_ALREADY_VISIBLE' });
  expect(ledger().at(-1)?.reason).toBe('READ_LOOP_STALLED');
  expect(env.current().run).toMatchObject({
    state: 'STOPPED',
    reason: 'READ_LOOP_STALLED',
    stepsAllocated: 4,
  });
  expect(env.engine.view(env.taskId).task).toMatchObject({ status: 'READY', spent: 40 });
  expect(env.current().workspace!.revisionHash).toBe(before.workspace!.revisionHash);
  expect(env.current().toolBudget.callsAllocated).toBe(3);
});

function useChatFixture() {
  // Exercise the chat projection using the same fully offline response fixture.
  const session = NativeSessionAuthority.prototype;
  const prepare = session.prepare;
  return vi.spyOn(session, 'prepare').mockImplementation(function (
    this: NativeSessionAuthority,
    input,
  ) {
    return prepare.call(this, { ...input, chatCompletions: true });
  });
}

it.each(['reversed', 'focused', 'multiplicity', 'no-directory', 'unindexed'] as const)(
  'pairs read recovery with visible content and retires the notice after progress (%s)',
  async (mode) => {
    const chat = useChatFixture();
    try {
      const fallback = mode === 'unindexed' || mode === 'no-directory';
      const { env, ledger, edit, read, turn } = codingLoopFixture(16, fallback ? mode : 'full');
      await edit();
      const multiple = mode === 'multiplicity';
      await read(multiple ? 'aba' : 'ab');
      if (mode === 'focused') await read('a');
      const prior = await read(mode === 'focused' ? 'a' : multiple ? 'baa' : 'ba', 0);
      if (fallback) {
        expect(JSON.parse(prior[0]!.content!).codingTranscript).toBeUndefined();
        const next = await turn([message('Finished inspection.')], 0);
        expect(JSON.parse(next[0]!.content!).codingTranscript).toBeUndefined();
        expect(JSON.stringify(next)).toContain('readRecovery');
        expect(env.current().run?.reason).toBe('DELIVERED');
        return;
      }
      const check = (input: typeof prior) =>
        expect(JSON.parse(input[0]!.content!).codingTranscript).toBe('coding-transcript-v1');
      check(prior);
      const recovery = await read('c');
      check(recovery);
      expect(JSON.stringify(recovery)).not.toContain('readRecovery');
      const results = recovery.filter((r) => r.type === 'function_call_output');
      if (mode === 'focused' || multiple)
        expect(JSON.parse(results[3]!.output!)).toEqual({
          status: 'OK',
          sameAs: 'projectToolObservations[1]',
        });
      // Each rejected call has one fact in call order, even when the
      // original reads were ordered differently or the last copy is a ref.
      const expected = mode === 'focused' ? [1] : multiple ? [2, 1, 1] : [2, 1];
      const skipped = results.slice(-expected.length);
      expect(skipped.map((r) => r.call_id)).toEqual(
        mode === 'focused'
          ? ['call-5']
          : multiple
            ? ['call-5', 'call-6', 'call-7']
            : ['call-4', 'call-5'],
      );
      for (const [i, item] of skipped.entries()) {
        const fact = JSON.parse(item.output!);
        expect(fact).toEqual({
          status: 'FAILED',
          reason: 'READ_ALREADY_VISIBLE',
          reuse: expected[i],
          ...(i === 0 && { atRefusal: expect.stringMatching(/skipped.*History only/i) }),
        });
        const literal = JSON.parse(results[fact.reuse]!.output!);
        expect(literal.payload.path).toBe(expected[i] === 1 ? 'a.txt' : 'b.txt');
        expect(literal.payload.text).toBe(expected[i] === 1 ? 'created' : 'second');
      }
      const finished = await turn([message('Reviewed the available evidence.')], 0);
      check(finished);
      expect(JSON.stringify(finished)).not.toContain('readRecovery');
      const retained = finished.filter(
        (r) =>
          r.type === 'function_call_output' && skipped.some((item) => item.call_id === r.call_id),
      );
      expect(retained).toEqual(skipped);
      expect(ledger().at(-1)?.state).toBe('SUCCEEDED');
      expect(env.current().run?.reason).toBe('DELIVERED');
      expect(env.current().toolBudget.callsAllocated).toBe(mode === 'focused' || multiple ? 5 : 4);
    } finally {
      chat.mockRestore();
    }
  },
);

it.each([
  ['BOM', '\uFEFFbase\n', '\uFEFFafter\n内容\n'],
  ['CRLF', 'base\r\n', 'after\r\n内容\r\n'],
  ['BOM and CRLF', '\uFEFFbase\r\n', '\uFEFFafter\r\n内容\r\n'],
  ['mixed', 'base\r\nmixed\n', 'after\n内容\n'],
] as const)(
  'retains a verified %s write and resolves the actual stored bytes on the next edit',
  async (_, original, stored) => {
    const chat = useChatFixture();
    try {
      const { env, read, turn, tool, ledger, perform, client } = codingLoopFixture(
        16,
        'full',
        original,
      );
      const digest = (s: string) => createHash('sha256').update(s).digest('hex');
      await read('b');
      await turn(
        [
          tool('workspace_edit', {
            expectedRevisionHash: env.current().workspace!.revisionHash,
            edits: [
              {
                op: 'write',
                path: 'b.txt',
                expectedHash: digest(original),
                content: 'after\n内容\n',
              },
            ],
          }),
        ],
        1,
      );
      expect(ledger().at(-1)?.resultStatus).toBe('OK');
      const head = env.current().workspace!.revisionHash;
      const issued = env.issue().execution!;
      const wire = issued.request.native!.body.input as {
        content?: string;
        output?: string;
        type?: string;
      }[];
      expect(JSON.parse(wire[0]!.content!).codingTranscript).toBe('coding-transcript-v1');
      const outputs = wire.filter((r) => r.type === 'function_call_output');
      expect(JSON.parse(outputs[1]!.output!)).toEqual({
        status: 'OK',
        nextRevisionHash: '@1',
        updated: ['b.txt'],
      });
      await perform(issued, async () =>
        openai([
          tool('workspace_edit', {
            expectedRevisionHash: '@1',
            edits: [{ op: 'append', path: 'b.txt', expectedHash: '@1', content: 'last\n' }],
          }),
        ]),
      );
      expect(ledger().at(-1)!.call).toMatchObject({
        arguments: { expectedRevisionHash: head, edits: [{ expectedHash: digest(stored) }] },
      });
      const release = env.release();
      expect(release.released).toBe(true);
      await runReleasedToolBatch(client, env.directory, [release]);
      const next = await turn([message('Read the actual receipt.')], 0);
      expect(JSON.parse(next[0]!.content!).codingTranscript).toBe('coding-transcript-v1');
      expect(ledger().map((r) => r.resultStatus)).toEqual(['OK', 'OK', 'OK']);
    } finally {
      chat.mockRestore();
    }
  },
);
it('does not issue a pin for a byte-identical mixed-EOL sibling in a shared edit', async () => {
  const chat = useChatFixture();
  try {
    const original = '\uFEFFone\r\ntwo\n';
    const { env, read, turn, tool, ledger } = codingLoopFixture(16, 'full', original);
    await read('bc');
    const write = (path: string, before: string, content: string) =>
      tool('workspace_edit', {
        expectedRevisionHash: env.current().workspace!.revisionHash,
        edits: [
          {
            op: 'write',
            path,
            expectedHash: createHash('sha256').update(before).digest('hex'),
            content,
          },
        ],
      });
    await turn([write('b.txt', original, original), write('c.txt', 'third', 'changed')], 1);
    expect(ledger().at(-1)?.resultStatus).toBe('OK');
    const pin = (path: string) =>
      tool('workspace_edit', {
        expectedRevisionHash: '@2',
        edits: [{ op: 'append', path, expectedHash: '@2', content: '!' }],
      });
    const prior = await turn([pin('b.txt')], 0);
    const receipts = prior
      .filter((r) => r.type === 'function_call_output')
      .slice(-2)
      .map((r) => JSON.parse(r.output!));
    expect(receipts).toEqual([
      expect.objectContaining({
        status: 'OK',
        nextRevisionHash: '@2',
        updated: ['c.txt'],
        atomicEdit: expect.stringMatching(/^v3\./),
      }),
      { status: 'OK', sameTransactionAs: 'projectToolObservations[2]' },
    ]);
    expect(ledger()).toHaveLength(3);
    await turn([pin('c.txt')], 1);
    expect(ledger().at(-1)?.resultStatus).toBe('OK');
    await read('bc');
    const finish = await turn([message('Rechecked both files.')], 0);
    const files = finish
      .filter((r) => r.type === 'function_call_output')
      .slice(-2)
      .map((r) => JSON.parse(r.output!).payload.text);
    expect(files).toEqual([original, 'changed!']);
  } finally {
    chat.mockRestore();
  }
});

it('proves an unchanged sibling against an observed file and pins only changed targets', async () => {
  const chat = useChatFixture();
  try {
    const { env, read, turn, tool, ledger } = codingLoopFixture(16, 'full');
    await read('bc');
    const write = (path: string, before: string, content: string) => ({
      op: 'write',
      path,
      expectedHash: createHash('sha256').update(before).digest('hex'),
      content,
    });
    await turn(
      [
        tool('workspace_edit', {
          expectedRevisionHash: env.current().workspace!.revisionHash,
          edits: [write('b.txt', 'second', 'second'), write('c.txt', 'third', 'changed')],
        }),
      ],
      1,
    );
    expect(ledger().at(-1)?.resultStatus).toBe('OK');
    const issued = await turn(
      [
        tool('workspace_edit', {
          expectedRevisionHash: '@2',
          edits: [{ op: 'append', path: 'b.txt', expectedHash: '@2', content: 'no' }],
        }),
      ],
      0,
    );
    expect(JSON.parse(issued[0]!.content!).codingTranscript).toBe('coding-transcript-v1');
    const output = issued.filter((r) => r.type === 'function_call_output').at(-1)!;
    expect(JSON.parse(output.output!)).toEqual({
      status: 'OK',
      nextRevisionHash: '@2',
      updated: ['c.txt'],
    });
    expect(ledger()).toHaveLength(3);
    const next = await turn([message('Rechecked the changed target.')], 0);
    expect(
      JSON.parse(next.filter((r) => r.type === 'function_call_output').at(-1)!.output!).status,
    ).toBe('INVALID_ARGUMENTS');
  } finally {
    chat.mockRestore();
  }
});

it.each(['leading refusal', 'atomic', 'one call', 'overlap'] as const)(
  'keeps one observed transaction bound to native call ids after %s',
  async (kind) => {
    const chat = useChatFixture();
    try {
      const { env, ledger, tool, turn } = codingLoopFixture(16, 'full');
      const head = env.current().workspace!.revisionHash;
      const replacement = (oldText: string) => ({
        op: 'replace',
        path: 'b.txt',
        expectedHash: createHash('sha256').update('second').digest('hex'),
        oldText,
        newText: oldText.toUpperCase(),
      });
      const edit = (...edits: unknown[]) =>
        tool('workspace_edit', { expectedRevisionHash: head, edits });
      const one = kind === 'one call';
      const refused = kind === 'leading refusal';
      const conflict = kind === 'overlap';
      const start = await turn(
        refused
          ? [
              tool('workspace_read', { path: 'b.txt', offsetBytes: -1, maxBytes: 1024 }),
              tool('workspace_read', { path: 'c.txt', offsetBytes: 0, maxBytes: 1024 }),
            ]
          : one
            ? [edit(replacement('se'), replacement('nd'))]
            : [edit(replacement('se')), edit(replacement(conflict ? 'eco' : 'nd'))],
        1,
      );
      expect(JSON.parse(start[0]!.content!).codingTranscript).toBe('coding-transcript-v1');
      expect(ledger()).toHaveLength(1);
      expect(env.current().workspace!.revisionHash === head).toBe(conflict || refused);
      const finish = [message('Reviewed the receipt.')];
      const next = await turn(finish, 0);
      expect(JSON.parse(next[0]!.content!).codingTranscript).toBe('coding-transcript-v1');
      const results = next.filter((r) => r.type === 'function_call_output');
      expect(results.map((r) => r.call_id)).toEqual(one ? ['call-1'] : ['call-1', 'call-2']);
      const first = JSON.parse(results[0]!.output!);
      if (refused) {
        expect(first.status).toBe('INVALID_ARGUMENTS');
        expect(JSON.parse(results[1]!.output!).payload.path).toBe('c.txt');
      } else {
        expect(first.status).toBe(conflict ? 'CONFLICT' : 'OK');
        if (conflict) {
          expect(first.code).toBe('WORKSPACE_PATCH_CONFLICT');
          expect(first.nextRevisionHash).toBeUndefined();
        } else expect(first.nextRevisionHash).toBe('@0');
        if (!one)
          expect(JSON.parse(results[1]!.output!)).toEqual({
            status: first.status,
            sameTransactionAs: 'projectToolObservations[0]',
          });
      }
      expect(env.current().toolBudget.callsAllocated).toBe(1);
      expect(env.current().run?.reason).toBe('DELIVERED');
    } finally {
      chat.mockRestore();
    }
  },
);

it('replays two atomic observations, rotates pins and rejects a stale file without a new release', async () => {
  const chat = useChatFixture();
  try {
    const { env, ledger, tool, turn } = codingLoopFixture(16, 'full');
    const digest = (s: string) => createHash('sha256').update(s).digest('hex');
    const head = () => env.current().workspace!.revisionHash;
    const change = (
      expectedRevisionHash: string,
      expectedHash: string,
      oldText: string,
      newText: string,
    ) =>
      tool('workspace_edit', {
        expectedRevisionHash,
        edits: [{ op: 'replace', path: 'b.txt', expectedHash, oldText, newText }],
      });
    await turn(
      [change(head(), digest('second'), 'se', 'SE'), change(head(), digest('second'), 'nd', 'ND')],
      1,
    );
    const middle = head();
    const previous = await turn(
      [change('@0', '@0', 'SE', 'first'), change('@0', '@0', 'ND', 'last')],
      1,
    );
    expect(ledger()).toHaveLength(2);
    expect(ledger()[1]!.call).toMatchObject({
      arguments: {
        expectedRevisionHash: middle,
        edits: [{ op: 'patch', expectedHash: digest('SEcoND') }],
      },
    });
    expect(head()).not.toBe(middle);
    const final = head();
    const next = await turn([change('@1', '@0', 'first', 'bad')], 0);
    expect(JSON.parse(next[0]!.content!).codingTranscript).toBe('coding-transcript-v1');
    expect(next.slice(0, previous.length)).toEqual(previous);
    const results = next.filter((r) => r.type === 'function_call_output');
    expect(results.map((r) => r.call_id)).toEqual(['call-1', 'call-2', 'call-3', 'call-4']);
    expect(
      results.map((r) => {
        const parsed = JSON.parse(r.output!);
        return parsed.nextRevisionHash ?? parsed.sameTransactionAs;
      }),
    ).toEqual(['@0', 'projectToolObservations[0]', '@1', 'projectToolObservations[1]']);
    const answer = await turn([message('Checked the latest revision.')], 0);
    expect(JSON.parse(answer[0]!.content!).codingTranscript).toBe('coding-transcript-v1');
    const last = answer.filter((r) => r.type === 'function_call_output').at(-1)!;
    expect(last.call_id).toBe('call-5');
    expect(JSON.parse(last.output!).status).toBe('INVALID_ARGUMENTS');
    expect(ledger()).toHaveLength(2);
    expect(head()).toBe(final);
    expect(env.current().toolBudget.callsAllocated).toBe(2);
  } finally {
    chat.mockRestore();
  }
});

it('does not veto the valid remainder of a partially malformed read proposal', async () => {
  const { ledger, edit, read, turn, tool } = codingLoopFixture();
  await edit();
  await read('a');
  const input = { path: 'a.txt', offsetBytes: 0, maxBytes: 4096 };
  await turn(
    [tool('workspace_read', input), tool('workspace_read', { ...input, offsetBytes: -1 })],
    1,
  );
  expect(ledger().at(-1)).toMatchObject({ state: 'SUCCEEDED', reason: null, attempt: 1 });
  // The previous wire still included a rejected call. Its accepted subset is
  // not a clean round of evidence for an immediate retry of that call.
  await read('a', 0);
  expect(ledger().at(-1)).toMatchObject({ state: 'QUEUED', reason: null, attempt: 0 });
});

it('uses schema defaults for both the prior read and the recovery proposal', async () => {
  const { env, ledger, edit, read, turn, tool } = codingLoopFixture();
  await edit();
  await turn([tool('workspace_read', { path: 'a.txt' })], 1);
  await read('a', 0, PROJECT_LIMITS.readBytes);
  expect(ledger().at(-1)?.reason).toBe('READ_ALREADY_VISIBLE');
  await turn([tool('workspace_read', { path: 'a.txt', offsetBytes: 0 })], 0);
  expect(ledger().at(-1)?.reason).toBe('READ_LOOP_STALLED');
  expect(env.release().released).toBe(false);
});

it('breaks a loop of growing read limits after two proven whole-file reads', async () => {
  const { env, ledger, edit, read } = codingLoopFixture();
  await edit();
  await read('a', 1, 8);
  await read('a', 1, 16);
  const before = env.current().toolBudget;
  await read('a', 0, 32);
  expect(ledger().at(-1)).toMatchObject({
    state: 'FAILED',
    reason: 'READ_ALREADY_VISIBLE',
    attempt: 0,
  });
  await read('a', 0, 64);
  expect(ledger().at(-1)?.reason).toBe('READ_LOOP_STALLED');
  expect(env.current().toolBudget).toEqual(before);
  expect(env.current().run?.reason).toBe('READ_LOOP_STALLED');
});

it('preserves a single focused reread, interrupts a split loop and admits an entire mixed batch', async () => {
  const { env, ledger, edit, read, turn } = codingLoopFixture();
  await edit();
  await read('ab');
  await read('a');
  await read('b', 0);
  expect(ledger().at(-1)?.reason).toBe('READ_ALREADY_VISIBLE');
  await read('abc');
  expect(
    ledger()
      .slice(-3)
      .map((r) => r.state),
  ).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED']);
  const finished = await turn([message('Completed the review.')], 0);
  expect(JSON.stringify(finished)).not.toContain('readRecovery');
  expect(env.current().run?.reason).toBe('DELIVERED');
});

it('allows edits during recovery, rechecks the new head and caps automatic recoveries per run', async () => {
  const { env, ledger, edit, read } = codingLoopFixture();
  for (const file of ['a.txt', 'd.txt', 'e.txt']) {
    await edit(file);
    await read('a');
    await read('a', 0);
  }
  expect(
    ledger()
      .filter((r) => r.reason)
      .map((r) => r.reason),
  ).toEqual(['READ_ALREADY_VISIBLE', 'READ_ALREADY_VISIBLE', 'READ_LOOP_STALLED']);
  expect(env.current().run?.reason).toBe('READ_LOOP_STALLED');
  expect(env.current().toolBudget.callsAllocated).toBe(6);
});

it('preserves reads before edits, changed arguments, partial reads, and ordinary step exhaustion', async () => {
  const { env, ledger, edit, read } = codingLoopFixture(7);
  await read('b');
  await read('b');
  await edit();
  await read('a', 1, 2);
  await read('a', 1, 2);
  await read('a', 1, 4096);
  await read('a', 0, 4096);
  expect(
    ledger()
      .slice(0, 6)
      .every((r) => r.state === 'SUCCEEDED'),
  ).toBe(true);
  expect(ledger().at(-1)?.reason).toBe('READ_ALREADY_VISIBLE');
  expect(env.current().run?.reason).toBe('STEP_LIMIT');
});

it.each([
  { trace: 'reordered batches', compacted: false, pages: [[0, 8, 0], [8, 0, 0], [0, 8, 0], [16]] },
  {
    trace: 'eight-page cycle',
    compacted: true,
    pages: [...Array.from({ length: 24 }, (_, i) => [(i % 8) * 8]), [64]],
  },
])(
  'sends read-cycle advice on the native wire without merging outputs for $trace',
  async ({ pages, compacted }) => {
    const { env, perform, client } = fixture();
    addBranchProject(env, {
      'facts.txt': 'ABCDEFGHI'
        .split('')
        .map((c) => c.repeat(8))
        .join(''),
    });
    env.start(env.taskId, pages.length + 2);
    const bodies: Array<{
      instructions: string;
      input: Array<{ type: string; call_id?: string; output?: string }>;
    }> = [];
    for (let i = 0; i <= pages.length; i++) {
      const reads = pages[i];
      const reply = reads
        ? reads.map((offsetBytes, j) => ({
            type: 'function_call',
            id: `item-${i}-${j}`,
            call_id: `call-${i}-${j}`,
            name: 'project_read',
            status: 'completed',
            arguments: JSON.stringify({ path: 'facts.txt', offsetBytes, maxBytes: 8 }),
          }))
        : [message('Completed the source review.')];
      await perform(env.issue().execution!, async (_url, init) => {
        bodies.push(JSON.parse(String(init!.body)));
        return openai(reply);
      });
      if (reads) {
        const issued = reads.map(() => env.release());
        expect(issued.every((r) => r.released)).toBe(true);
        await runReleasedToolBatch(client, env.directory, issued);
      }
    }
    // The last tool step reads a new page, so advice should appear exactly once.
    const advised = pages.length - 1;
    expect(bodies.map((body) => body.instructions.includes('READ_CYCLE'))).toEqual(
      Array.from({ length: pages.length + 1 }, (_, i) => i === advised),
    );
    // Compaction can retire complete earlier exchanges. Every newly settled
    // batch must reach the next request intact, even at a compaction boundary.
    const seen: string[] = [];
    for (const [i, row] of pages.entries()) {
      const input = bodies[i + 1]!.input;
      const calls = input.filter((item) => item.type === 'function_call');
      const outputs = input.filter((item) => item.type === 'function_call_output');
      const ids = outputs.map((item) => item.call_id);
      const latest = row.map((_, j) => `call-${i}-${j}`);
      seen.push(...latest);
      expect(ids).toEqual(calls.map((item) => item.call_id));
      expect(ids.slice(-latest.length)).toEqual(latest);
      expect(ids).toEqual(seen.slice(-ids.length));
      expect(outputs.every((item) => JSON.parse(item.output!).status === 'OK')).toBe(true);
      if (!compacted) expect(ids).toEqual(seen);
    }
    expect(env.store.events().some((e) => e.type === 'compaction/end')).toBe(compacted);
    const result = env.current();
    expect(result.run?.reason).toBe('DELIVERED');
    // The public view only shows the latest twenty. Check every receipt on disk.
    const ledger = orderedTaskTools(env.store, env.taskId);
    expect(ledger).toHaveLength(seen.length);
    expect(result.toolBudget.callsAllocated).toBe(seen.length);
    expect(new Set(ledger.map((r) => r.receiptArtifactHash)).size).toBe(seen.length);
    for (const r of ledger) {
      expect(r.state).toBe('SUCCEEDED');
      expect(JSON.parse(env.artifacts.read(r.receiptArtifactHash!).toString('utf8'))).toMatchObject(
        {
          requestId: r.id,
          attemptId: r.attemptId,
          resultArtifactHash: r.resultArtifactHash,
        },
      );
    }
    expect(result.messages.every((m) => !m.excerpt.includes('READ_CYCLE'))).toBe(true);
  },
);
function throttle(
  after = '0',
  status = 429,
  error: unknown = { type: 'rate_limit_error', message: 'temporary' },
) {
  return Response.json({ error }, { status, headers: { 'Retry-After': after } });
}

it.each([400, 413, 'stream', 'failed'] as const)(
  'identifies a context refusal (%s) without replaying or guessing missing usage',
  async (kind) => {
    const { env, issue, perform } = fixture();
    const op = issue();
    const error = {
      code: 'context_length_exceeded',
      type: 'invalid_request_error',
      message: 'private parameters offline-secret',
    };
    let calls = 0;
    const { view, events } = await perform(op, async () => {
      calls++;
      if (kind === 'stream') return sse({ type: 'error', error });
      if (kind === 'failed')
        return sse({
          type: 'response.failed',
          response: {
            model: 'offline-model',
            status: 'failed',
            output: [],
            error,
            usage: { input_tokens: 42, output_tokens: 0, total_tokens: 42 },
          },
        });
      return throttle('0', kind, error);
    });
    const http = typeof kind === 'number' ? kind : null;
    expect(calls).toBe(1);
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: http, retryable: false },
    });
    expect(JSON.stringify(events)).not.toContain('offline-secret');
    expect(view.run?.state).toBe('STOPPED');
    expect(view.toolRequests).toEqual([]);
    expect(view.messages.at(-1)?.excerpt).toContain('模型的上下文窗口已满');
    expect(view.messages.at(-1)?.excerpt).not.toContain('private parameters');
    expect(env.store.getRecord('model-result', op.operationId)).toMatchObject({
      terminal: kind === 'failed',
      contextWindowExceeded: true,
      hasErrors: true,
      failure: { code: 'CONTEXT_WINDOW_EXCEEDED', status: http },
      nativeUsage: kind === 'failed' ? { input_tokens: 42 } : null,
      billing: { status: kind === 'stream' ? 'UNKNOWN' : 'UNPRICED' },
    });
    expect(view.view.operations.find((row) => row.id === op.operationId)?.status).toBe(
      kind === 'stream' ? 'UNKNOWN' : 'FAILED',
    );
  },
);

it('keeps cancellation authoritative if the caller stops during a context error', async () => {
  const { env, issue, perform } = fixture();
  const op = issue();
  const stop = new AbortController();
  const { view } = await perform(
    op,
    async () => throttle('0', 400, { code: 'context_length_exceeded' }),
    stop,
    (event) => {
      if (event.type === 'error' && event.error.code === 'CONTEXT_WINDOW_EXCEEDED') stop.abort();
    },
  );
  const result = env.store.getRecord('model-result', op.operationId);
  expect(result).toMatchObject({ failure: { code: 'CANCELLED' }, billing: { status: 'UNKNOWN' } });
  expect(result).not.toHaveProperty('contextWindowExceeded');
  expect(view.toolRequests).toEqual([]);
});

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

it('explains a stale sibling on the next native turn and requires a fresh proposal before writing', async () => {
  const { env, perform, client } = fixture();
  addBranchProject(env);
  env.engine.userEnableWorkspace({
    taskId: env.taskId,
    expectedRevision: env.engine.view(env.taskId).task.revision,
  });
  env.start();
  const original = env.current().workspace!.revisionHash;
  const edit = (id: string, path: string, revision: string) => ({
    type: 'function_call',
    id: 'item-' + id,
    call_id: id,
    name: 'workspace_edit',
    status: 'completed',
    arguments: JSON.stringify({
      expectedRevisionHash: revision,
      edits: [{ op: 'create', path, expectedHash: null, content: 'created' }],
    }),
  });
  const executeNext = async () => {
    const release = env.release();
    expect(release.released).toBe(true);
    await runReleasedToolBatch(client, env.directory, [release]);
  };
  await perform(env.issue().execution!, async () =>
    openai([edit('first', 'one.txt', original), edit('second', 'two.txt', original)]),
  );
  await executeNext();
  const next = env.current().workspace!.revisionHash;
  expect(next).not.toBe(original);
  expect(env.release().released).toBe(false);
  expect(env.current().toolBudget.callsAllocated).toBe(1);
  const [applied, refused] = orderedTaskTools(env.store, env.taskId);
  expect(applied!.state).toBe('SUCCEEDED');
  expect(refused).toMatchObject({
    state: 'STALE',
    reason: 'BATCH_WORKSPACE_CHANGED_NOT_EXECUTED',
    revisionHash: original,
    attempt: 0,
    attemptId: null,
    receiptArtifactHash: null,
    resultArtifactHash: null,
    writtenBytesReserved: 0,
  });
  expect(env.store.events()).toContainEqual(
    expect.objectContaining({
      type: 'UserToolStateChanged',
      payload: expect.objectContaining({
        detail: { requestId: refused!.id, reason: 'BATCH_WORKSPACE_CHANGED_NOT_EXECUTED' },
      }),
    }),
  );
  const captured: { type: string; call_id: string; output: string }[] = [];
  await perform(env.issue().execution!, async (_url, init) => {
    captured.push(...JSON.parse(String(init!.body)).input);
    return openai([edit('retry', 'two.txt', next)]);
  });
  const outputs = captured.filter((item) => item.type === 'function_call_output');
  expect(outputs.map(({ call_id }) => call_id)).toEqual(['first', 'second']);
  expect(JSON.parse(outputs[0]!.output).status).toBe('OK');
  expect(JSON.parse(outputs[1]!.output)).toEqual({
    status: 'STALE',
    reason: 'BATCH_WORKSPACE_CHANGED_NOT_EXECUTED',
  });
  await executeNext();
  expect(orderedTaskTools(env.store, env.taskId).map((r) => r.state)).toEqual([
    'SUCCEEDED',
    'STALE',
    'SUCCEEDED',
  ]);
  expect(env.current().toolBudget.callsAllocated).toBe(2);
  await perform(env.issue().execution!, async () => openai([message('Done.')]));
  expect(env.current().run?.reason).toBe('DELIVERED');
});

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

it.each([529, 503])(
  'recovers one explicit pre-stream overload (%i) with one operation and a visible wait',
  async (status) => {
    const { perform, issue, requests } = fixture(false);
    const op = issue('anthropic');
    const calls: unknown[] = [];
    const { view, events, preview } = await perform(op, async (url, init) => {
      calls.push([String(url), init?.body, Object.fromEntries(new Headers(init?.headers))]);
      if (calls.length === 1)
        return Response.json(
          {
            type: 'error',
            error: { type: 'overloaded_error', message: 'Overloaded' },
            request_id: 'offline',
          },
          { status, headers: { 'Retry-After': '0', 'x-should-retry': 'true' } },
        );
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
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(requests).toEqual(['model.release', 'resources.command', 'model.result']);
    expect(events.filter((e) => e.type === 'rate-limit-wait')).toMatchObject([
      { reason: 'overload', attempt: 1 },
    ]);
    expect(preview.read({})?.rateLimitWait).toBeUndefined();
    expect(view.run?.reason).toBe('DELIVERED');
    expect(view.toolRequests).toEqual([]);
    expect(JSON.stringify(events)).not.toContain('offline-secret');
  },
);

it.each([529, 503])(
  'settles an explicit overload %i when cancelled before the next POST',
  async (status) => {
    const { env, issue, perform, requests } = fixture(false);
    const op = issue('anthropic'),
      stop = new AbortController();
    let calls = 0;
    const { view } = await perform(
      op,
      async () => {
        calls++;
        return Response.json(
          { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
          { status, headers: { 'Retry-After': '1', 'x-should-retry': 'true' } },
        );
      },
      stop,
      (event) => {
        if (event.type === 'rate-limit-wait') stop.abort();
      },
    );
    expect(calls).toBe(1);
    expect(requests).toEqual(['model.release', 'model.result']);
    expect(view.toolRequests).toEqual([]);
    expect(env.store.getRecord('model-result', op.operationId)).toMatchObject({
      terminal: false,
      hasErrors: true,
      requestRejected: true,
      failure: { code: 'SERVER_ERROR', status },
      billing: { status: 'UNPRICED' },
    });
    expect(view.view.operations.find((r) => r.id === op.operationId)?.status).toBe('FAILED');
  },
);

it.each([529, 503])(
  'keeps a second ambiguous HTTP %i after an overload unresolved',
  async (status) => {
    const { env, issue, perform } = fixture(false);
    const op = issue('anthropic');
    let calls = 0;
    const { view } = await perform(op, async () => {
      if (++calls === 1)
        return Response.json(
          { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
          { status, headers: { 'Retry-After': '0', 'x-should-retry': 'true' } },
        );
      return Response.json({ error: 'Unable to determine execution' }, { status });
    });
    expect(calls).toBe(2);
    expect(view.toolRequests).toEqual([]);
    expect(env.store.getRecord('model-result', op.operationId)).not.toHaveProperty(
      'requestRejected',
    );
    expect(view.view.operations.find((r) => r.id === op.operationId)?.status).toBe('UNKNOWN');
  },
);

it('consumes just one physical retry permit on a legacy connection even after rebuilding the authority', () => {
  const { env, issue, quota, resources } = fixture(false);
  const op = issue();
  const { view } = env.engine.modelRelease({
    id: randomUUID(),
    taskId: op.taskId,
    operationId: op.operationId,
    ownerEpoch: env.owner.epoch,
  });
  const request = {
    operationId: op.operationId,
    requestArtifactHash: op.requestArtifactHash,
    revision: view.task.revision,
  };
  const retry = (authority: typeof quota) =>
    env.store.transaction(() => authority.retry(request, env.owner.epoch));
  expect(retry(quota)).toBe(true);
  expect(retry(new ResourceQuotaAuthority(env.store, resources))).toBe(false);
  const stored = env.store.getRecord<ModelExecutionRecord>('model-execution', op.operationId)!;
  expect(stored.requestArtifactHash).toEqual(op.requestArtifactHash);
  expect(stored.request).toEqual(op.request);
  expect(env.store.listRecords('resource-release')).toHaveLength(0);
});
