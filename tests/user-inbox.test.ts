import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import type { SubmitUserMessageInput } from '../packages/contracts/src/user-task.js';
import { readSessionRunResult } from '../packages/kernel/src/session-read.js';
import { readSessionSubmission } from '../packages/kernel/src/session-submission-read.js';
import type { UserInboxRecord } from '../packages/kernel/src/user-inbox.js';

const envs: Array<{ directory: string; store: Store; artifacts: ArtifactStore }> = [];
afterEach(() => {
  for (const env of envs.splice(0)) {
    env.artifacts.close();
    env.store.close();
    if (
      dirname(resolve(env.directory)) !== resolve(tmpdir()) ||
      !basename(env.directory).startsWith('horae-user-inbox-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup(budget = 100) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-user-inbox-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    ownerId = randomUUID(),
    epoch = store.claimOwner(ownerId, Date.now(), 60000);
  const env = {
    directory,
    store,
    artifacts,
    ownerId,
    epoch,
    engine: new Engine(store, artifacts, { id: ownerId, epoch }),
    taskId: randomUUID(),
  };
  envs.push(env);
  store.putRecord('connection', 'model', {
    id: 'model',
    label: 'Offline metadata',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const rate = { numerator: 0, denominator: 1 };
  env.engine.userCreate(env.taskId, {
    mode: 'general',
    goal: 'Preserve the current root and all explicit user instructions.',
    connectionId: 'model',
    connectionRevision: 1,
    budgetMicroUsd: budget,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'offline-price',
      revision: 1,
      provider: 'openai',
      model: 'offline-model',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 10000,
      outputTokenCeiling: 100,
      provenance: { kind: 'user-configured', reference: 'Explicit offline test fixed fee' },
    },
  });
  return env;
}
type Env = ReturnType<typeof setup>;
const current = (env: Env) => env.engine.userGet({ taskId: env.taskId })!;
function submission(
  env: Env,
  intent: SubmitUserMessageInput['intent'],
  message = 'A new explicit instruction.',
  runPolicy?: { maxSteps: number },
): SubmitUserMessageInput {
  const value = current(env);
  return {
    taskId: env.taskId,
    submissionId: randomUUID(),
    intent,
    message,
    expectedInputVersion: value.view.task.inputVersion,
    expectedContractVersion: value.view.task.contractVersion,
    expectedAuthorizationVersion: value.view.task.authorizationVersion,
    expectedOwnerEpoch: value.view.task.ownerEpoch,
    expectedRunId: value.state.runId,
    ...(runPolicy ? { runPolicy } : {}),
  };
}
function start(env: Env) {
  const value = current(env);
  return env.engine.userStart({
    taskId: env.taskId,
    expectedRevision: value.view.task.revision,
    maxSteps: 1,
  });
}
function issue(env: Env) {
  const value = current(env);
  return env.engine.userNextTurn({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: value.view.task.ownerEpoch,
    runId: value.run!.id,
  });
}

describe('atomic task input submission and durable inbox', () => {
  it('reads a pending receipt and its approval, pause or reconciliation barrier from its own session', () => {
    const env = setup();
    start(env);
    const input = submission(env, 'QUEUE', 'Follow up', { maxSteps: 3 });
    env.engine.userSubmitMessage(input);
    const lookup = { taskId: env.taskId, submissionId: input.submissionId };
    expect(readSessionSubmission(env.store, lookup)).toMatchObject({
      requestId: input.submissionId,
      status: 'QUEUED',
      waitingFor: null,
      maxSteps: 3,
    });
    const run = current(env).run!;
    env.store.putRecord('user-run', run.id, {
      ...run,
      state: 'PAUSED',
      reason: 'WAITING_APPROVAL',
    });
    expect(readSessionSubmission(env.store, lookup)?.waitingFor).toBe('APPROVAL');
    env.store.putRecord('user-run', run.id, {
      ...run,
      state: 'STOPPED',
      reason: 'USER_INTERRUPTED',
    });
    expect(readSessionSubmission(env.store, lookup)?.waitingFor).toBe('RESUME');
    const task = current(env).view.task;
    env.store.putRecord('task', env.taskId, { ...task, stopReason: 'UNKNOWN_EFFECT_OR_BILL' });
    expect(readSessionSubmission(env.store, lookup)?.waitingFor).toBe('RECONCILIATION');
    expect(readSessionSubmission(env.store, { ...lookup, taskId: 'another' })).toBeNull();

    const record = env.store.getRecord<UserInboxRecord>('user-inbox', input.submissionId)!;
    env.store.putRecord('user-inbox', 'other-key', record);
    const otherKey = { ...lookup, submissionId: 'other-key' };
    expect(readSessionSubmission(env.store, otherKey)).toBeNull();
    expect(env.engine.userSubmissionGet(otherKey)).toBeNull();
    env.store.putRecord('user-inbox', input.submissionId, {
      ...record,
      receipt: { ...record.receipt, taskId: 'foreign' },
    });
    expect(() => env.engine.userSubmitMessage(input)).toThrow(
      expect.objectContaining({ code: 'SUBMISSION_ID_CONFLICT' }),
    );
  });
  it('stores only bounded inbox metadata and rejects a missing input original without blocking stop or receipts', () => {
    const env = setup();
    start(env);
    const input = submission(env, 'QUEUE', 'A'.repeat(3000), { maxSteps: 1 }),
      queued = env.engine.userSubmitMessage(input);
    const stored = env.store.getRecord<{ request: Record<string, unknown>; messageBytes: number }>(
      'user-inbox',
      input.submissionId,
    )!;
    expect(stored.request).not.toHaveProperty('message');
    expect(stored.messageBytes).toBe(3000);
    expect(queued.receipt.messageExcerpt).toHaveLength(512);
    expect(queued.receipt.messageTruncated).toBe(true);
    expect(
      env.engine.userInboxGet({ taskId: env.taskId, afterSequence: queued.receipt.sequence }),
    ).toMatchObject({
      items: [],
      pending: [
        {
          submissionId: queued.receipt.submissionId,
          messageExcerpt: queued.receipt.messageExcerpt,
          messageTruncated: true,
        },
      ],
    });
    unlinkSync(env.artifacts.pathFor(queued.receipt.messageArtifactHash));
    expect(env.engine.userInboxGet({ taskId: env.taskId }).items[0]!.status).toBe('QUEUED');
    const result = env.engine.userInboxApply({ taskId: env.taskId });
    expect(result?.receipt.status).toBe('REJECTED');
    expect(result?.receipt.reason).toBe('SUBMISSION_ARTIFACT_INVALID');
    expect(env.engine.userInboxGet({ taskId: env.taskId }).pending).toEqual([]);
    expect(current(env).totalMessages).toBe(0);
    const value = current(env);
    expect(
      env.engine.userStop({
        taskId: env.taskId,
        expectedRunId: value.state.runId,
        expectedOwnerEpoch: value.view.task.ownerEpoch,
        action: 'CANCEL',
      }).task.status,
    ).toBe('CANCELLED');
    expect(
      env.engine.userSubmissionGet({ taskId: env.taskId, submissionId: input.submissionId })!
        .receipt.status,
    ).toBe('REJECTED');
  });
  it('applies one message and one bounded authorization atomically and retries the same receipt', () => {
    const env = setup(),
      input = submission(env, 'ADVANCE', 'First explicit instruction.', { maxSteps: 2 });
    const first = env.engine.userSubmitMessage(input),
      again = env.engine.userSubmitMessage(input);
    expect(first.receipt.status).toBe('APPLIED');
    expect(again).toEqual(first);
    expect(current(env).totalMessages).toBe(1);
    expect(current(env).run?.maxSteps).toBe(2);
    expect(env.store.listRecords('user-run')).toHaveLength(1);
    expect(first.view.operations).toEqual([]);
    expect(first.view.budget.spent).toBe(0);
    expect(() =>
      env.engine.userSubmitMessage({ ...input, message: 'Changed identity payload' }),
    ).toThrow(/another payload/);
    const busy = env.engine.userSubmitMessage(submission(env, 'SAVE'));
    expect(busy.receipt.status).toBe('REJECTED');
    expect(busy.receipt.reason).toBe('SUBMISSION_REQUIRES_QUEUE_OR_INTERRUPT');
    expect(current(env).totalMessages).toBe(1);
  });
  it('rolls back the message if the same transaction cannot authorize its bounded run', () => {
    const env = setup(0),
      input = submission(env, 'ADVANCE', 'Cannot be half-applied.', { maxSteps: 1 });
    const result = env.engine.userSubmitMessage(input);
    expect(result.receipt.status).toBe('REJECTED');
    expect(result.receipt.reason).toBe('BUDGET_EXCEEDED');
    expect(current(env).totalMessages).toBe(0);
    expect(current(env).state.runId).toBeNull();
    expect(current(env).view.task.inputVersion).toBe(1);
    expect(env.engine.userSubmitMessage(input).receipt).toEqual(result.receipt);
  });
  it('keeps queued text out of an issued turn and does not cross an unknown effect boundary', () => {
    const env = setup();
    start(env);
    const issued = issue(env),
      before = current(env),
      input = submission(env, 'QUEUE', 'Instruction after the current turn.', { maxSteps: 1 });
    const queued = env.engine.userSubmitMessage(input);
    expect(queued.receipt.status).toBe('QUEUED');
    expect(queued.view.task.revision).toBe(before.view.task.revision);
    expect(current(env).totalMessages).toBe(0);
    expect(current(env).view.task.inputVersion).toBe(before.view.task.inputVersion);
    const packet = JSON.parse(
      env.artifacts.read(issued.turn!.contextArtifactHash).toString('utf8'),
    );
    expect(packet.prompt).not.toContain(input.message);
    env.engine.modelRelease({
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: before.view.task.ownerEpoch,
      operationId: issued.turn!.operationId,
    });
    env.engine.modelUnknown({
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: before.view.task.ownerEpoch,
      operationId: issued.turn!.operationId,
      reasonCode: 'NETWORK_FAILURE',
    });
    expect(env.engine.userInboxApply({ taskId: env.taskId })).toBeNull();
    expect(current(env).view.budget.unknown).toBe(10);
    expect(current(env).totalMessages).toBe(0);
    const value = current(env);
    env.engine.userStop({
      taskId: env.taskId,
      expectedRunId: value.state.runId,
      expectedOwnerEpoch: value.view.task.ownerEpoch,
      action: 'CANCEL',
    });
    expect(
      env.engine.userSubmissionGet({ taskId: env.taskId, submissionId: input.submissionId }).receipt
        .status,
    ).toBe('REJECTED');
  });
  it('preserves the public outcome of a run that yielded to queued input after its successor starts', () => {
    const env = setup();
    start(env);
    const runId = current(env).run!.id;
    const next = submission(env, 'QUEUE', 'Continue with the queued prompt.', { maxSteps: 2 });
    env.engine.userSubmitMessage(next);
    expect(env.engine.userInboxYield({ taskId: env.taskId, expectedRunId: runId }).yielded).toBe(
      true,
    );
    const read = () =>
      readSessionRunResult(env.store, env.artifacts, { taskId: env.taskId, runId }).run;
    expect(read()).toMatchObject({ outcome: 'CANCELLED', reason: 'INPUT_QUEUED' });
    expect(env.engine.userInboxApply({ taskId: env.taskId })?.receipt.status).toBe('APPLIED');
    expect(current(env).run!.id).not.toBe(runId);
    expect(read()).toMatchObject({ outcome: 'CANCELLED', reason: 'INPUT_QUEUED' });
  });
  it('chains ordinary queued predecessors without rebasing across a configuration or authority change', () => {
    const env = setup();
    start(env);
    const a = submission(env, 'QUEUE', 'First queued save.'),
      b = submission(env, 'QUEUE', 'Second queued advance.', { maxSteps: 1 });
    env.engine.userSubmitMessage(a);
    env.engine.userSubmitMessage(b);
    const first = env.engine.userInboxApply({ taskId: env.taskId });
    expect(first?.receipt.status).toBe('APPLIED');
    expect(first?.receipt.applied?.runId).toBeNull();
    const second = env.engine.userInboxApply({ taskId: env.taskId });
    expect(second?.receipt.status).toBe('APPLIED');
    expect(second?.receipt.applied?.runId).not.toBeNull();
    expect(
      current(env)
        .messages.filter((m) => m.role === 'user')
        .map((m) => m.excerpt),
    ).toEqual([a.message, b.message]);
    expect(current(env).view.task.inputVersion).toBe(3);
    const old = submission(env, 'QUEUE', 'Old authority queue');
    env.engine.userSubmitMessage(old);
    const value = current(env);
    env.engine.command({
      id: randomUUID(),
      protocolVersion: 1,
      type: 'task.authorize',
      payload: {
        taskId: env.taskId,
        ownerEpoch: value.view.task.ownerEpoch,
        expectedRevision: value.view.task.revision,
        allowedCapabilities: ['model.generate'],
      },
    });
    expect(env.engine.userInboxApply({ taskId: env.taskId })?.receipt.reason).toBe(
      'SUBMISSION_AUTHORITY_CHANGED',
    );
    expect(current(env).totalMessages).toBe(2);
  });
  it('recovers the same queued identity after restart but requires explicit resume across process pause', () => {
    const env = setup();
    start(env);
    const input = submission(env, 'QUEUE', 'Durable before application.', { maxSteps: 1 });
    env.engine.userSubmitMessage(input);
    env.store.releaseOwner(env.ownerId, env.epoch);
    env.store.close();
    env.store = openStore(env.directory);
    env.ownerId = randomUUID();
    env.epoch = env.store.claimOwner(env.ownerId, Date.now(), 60000);
    env.engine = new Engine(env.store, env.artifacts, { id: env.ownerId, epoch: env.epoch });
    env.engine.recoverUserRuns();
    expect(env.engine.userInboxApply({ taskId: env.taskId })).toBeNull();
    const value = current(env);
    const applied = env.engine.userInboxResume({
      taskId: env.taskId,
      expectedSubmissionId: input.submissionId,
      expectedRunId: value.state.runId,
      expectedOwnerEpoch: value.view.task.ownerEpoch,
    });
    expect(applied?.receipt.status).toBe('APPLIED');
    expect(env.engine.userSubmitMessage(input).receipt).toEqual(applied?.receipt);
    expect(current(env).totalMessages).toBe(1);
    expect(current(env).run?.runtimeOwnerEpoch).toBe(env.epoch);
  });
  it('fences old stop targets and explicitly interrupts an admitted turn before applying replacement input', () => {
    const env = setup();
    start(env);
    const old = current(env),
      turn = issue(env),
      input = submission(env, 'INTERRUPT', 'Explicit interruption replacement.', { maxSteps: 1 });
    const received = env.engine.userSubmitMessage(input);
    expect(received.receipt.status).toBe('QUEUED');
    expect(received.view.operations.find((op) => op.id === turn.turn!.operationId)?.status).toBe(
      'CANCELLED',
    );
    expect(env.engine.userInboxApply({ taskId: env.taskId })?.receipt.status).toBe('APPLIED');
    const value = current(env);
    expect(value.state.runId).not.toBe(old.state.runId);
    expect(
      readSessionRunResult(env.store, env.artifacts, { taskId: env.taskId, runId: old.state.runId })
        .run,
    ).toMatchObject({ outcome: 'CANCELLED', reason: 'USER_INPUT_INTERRUPT' });
    expect(() =>
      env.engine.userStop({
        taskId: env.taskId,
        expectedRunId: old.state.runId,
        expectedOwnerEpoch: old.view.task.ownerEpoch,
        action: 'CANCEL',
      }),
    ).toThrow(/obsolete/);
    expect(value.view.task.status).toBe('READY');
    expect(value.totalMessages).toBe(1);
  });
});
