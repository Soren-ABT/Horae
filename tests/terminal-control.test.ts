import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import type { SubmitUserMessageInput } from '../packages/contracts/src/user-task.js';

const envs: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const env of envs.splice(0)) {
    env.store.close();
    if (
      dirname(resolve(env.directory)) !== resolve(tmpdir()) ||
      !basename(env.directory).startsWith('horae-terminal-control-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup(budget = 100) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-terminal-control-')),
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

function settle(env: Env, kind: 'candidate' | 'progress') {
  const issued = issue(env),
    execution = issued.execution!,
    ownerEpoch = current(env).view.task.ownerEpoch;
  env.engine.modelRelease({
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch,
    operationId: execution.operationId,
  });
  const proposal = env.artifacts.put(
      canonicalJson({
        version: 1,
        kind,
        message: 'Temporary independent actor test result, not an external model run.',
        frontier: { summary: 'Public result.', nextSteps: [], unresolved: [] },
      }),
    ),
    stream = env.artifacts.put('Explicit synthetic settlement facts for terminal-state tests.'),
    price = estimateReservation(execution.priceProfile);
  env.engine.modelResult(
    {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch,
      operationId: execution.operationId,
      streamArtifactHash: stream.hash,
      candidateArtifactHash: proposal.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: proposal.hash,
      responseArtifactHash: proposal.hash,
      streamArtifactHash: stream.hash,
      billing: {
        status: 'KNOWN',
        costMicroUsd: 10,
        profileHash: price.profileHash,
        source: 'reported-usage-price-estimate',
        unit: 'microUSD',
        tokens: {
          input: '1',
          output: '1',
          cachedInput: '0',
          cacheWriteShort: '0',
          cacheWriteLong: '0',
        },
        exceedsDeclaredTokenCeiling: false,
      },
    },
  );
  return current(env);
}
function closed(status: 'ACCEPTED' | 'CANCELLED') {
  const env = setup();
  start(env);
  const result = settle(env, 'candidate');
  if (status === 'ACCEPTED') {
    /*
     * Chat delivery ends in READY with no review gate. ACCEPTED remains a
     * legacy/retained-candidate state, so reach it through the independent
     * selection + review interface rather than through a chat turn. The
     * closed-task controls below still must not reopen it.
     */
    const candidate = result.candidatePortfolio!.candidates.find(
      (entry) => entry.candidate.scopeId === null,
    )!.candidate;
    const selected = env.engine.userSelectCandidate({
      taskId: env.taskId,
      expectedRevision: result.view.task.revision,
      candidateId: candidate.id,
      artifactHash: candidate.artifactHash,
      reason: 'Retain the delivered candidate explicitly for terminal-control coverage.',
    });
    env.engine.userReview({
      taskId: env.taskId,
      expectedRevision: selected.task.revision,
      turnId: candidate.turnId,
      artifactHash: candidate.artifactHash,
      decision: 'APPROVE',
    });
  } else
    env.engine.userStop({
      taskId: env.taskId,
      expectedRunId: result.run!.id,
      expectedOwnerEpoch: result.view.task.ownerEpoch,
      action: 'CANCEL',
    });
  return env;
}
const stopInput = (env: Env, action: 'PAUSE' | 'CANCEL' | 'INTERRUPT') => {
  const u = current(env);
  return {
    taskId: env.taskId,
    expectedRunId: u.run!.id,
    expectedOwnerEpoch: u.view.task.ownerEpoch,
    action,
  };
};
describe('closed-task controls preserve authoritative terminal state', () => {
  it.each(['ACCEPTED', 'CANCELLED'] as const)(
    'refuses an INTERRUPT carrying the current run and owner of %s',
    (status) => {
      const env = closed(status),
        before = current(env);
      expect(() => env.engine.userStop(stopInput(env, 'INTERRUPT'))).toThrow('closed task');
      expect(current(env)).toEqual(before);
    },
  );
  it.each([
    ['ACCEPTED', 'PAUSE'],
    ['ACCEPTED', 'CANCEL'],
    ['CANCELLED', 'PAUSE'],
    ['CANCELLED', 'CANCEL'],
  ] as const)('keeps %s unchanged for repeated %s controls', (status, action) => {
    const env = closed(status),
      before = current(env),
      input = stopInput(env, action);
    const first = env.engine.userStop(input),
      second = env.engine.userStop(input);
    expect(first).toEqual(second);
    expect(current(env)).toEqual(before);
    if (status === 'ACCEPTED') {
      expect(current(env).reviews.at(-1)!.decision).toBe('APPROVE');
      expect(current(env).state.candidate).toEqual(before.state.candidate);
    }
  });
  it('does not let an old stopped run interrupt or cancel a newer active run', () => {
    const env = setup();
    start(env);
    const old = settle(env, 'progress');
    expect(old.run!.state).toBe('STOPPED');
    const target = {
      taskId: env.taskId,
      expectedRunId: old.run!.id,
      expectedOwnerEpoch: old.view.task.ownerEpoch,
    };
    env.engine.userAppend({
      taskId: env.taskId,
      expectedRevision: old.view.task.revision,
      message: 'A new explicitly authorized input version.',
    });
    start(env);
    const before = current(env);
    expect(before.run!.id).not.toBe(old.run!.id);
    for (const action of ['INTERRUPT', 'CANCEL', 'PAUSE'] as const)
      expect(() => env.engine.userStop({ ...target, action })).toThrow('obsolete run or owner');
    expect(current(env)).toEqual(before);
    expect(current(env).run!.state).toBe('ACTIVE');
  });
  it('still interrupts a current nonterminal stopped run without creating another authorization', () => {
    const env = setup();
    start(env);
    const old = settle(env, 'progress');
    const result = env.engine.userStop(stopInput(env, 'INTERRUPT'));
    expect(result.task.status).toBe('READY');
    expect(result.task.stopReason).toBe('USER_INTERRUPTED');
    expect(current(env).run!.id).toBe(old.run!.id);
    expect(current(env).run!.maxSteps).toBe(1);
    expect(current(env).run!.stepsAllocated).toBe(1);
  });
  it('does not clear an accepted candidate or advance its accepted contract when disabling the cluster', () => {
    const env = closed('ACCEPTED'),
      before = current(env);
    expect(() =>
      env.engine.userClusterDisable({
        taskId: env.taskId,
        expectedRevision: before.view.task.revision,
        reason: 'No silent accepted-state rewrite.',
      }),
    ).toThrow('Accepted task state');
    expect(current(env)).toEqual(before);
  });
  it('retains terminal cancellation while allowing a metadata-only cluster disable', () => {
    const env = closed('CANCELLED'),
      before = current(env),
      after = env.engine.userClusterDisable({
        taskId: env.taskId,
        expectedRevision: before.view.task.revision,
        reason: 'Narrow scheduling without reopening.',
      });
    expect(after.task.status).toBe('CANCELLED');
    expect(after.task.contractVersion).toBe(before.view.task.contractVersion);
    expect(after.task.ownerEpoch).toBe(before.view.task.ownerEpoch);
    expect(after.budget).toEqual(before.view.budget);
    expect(current(env).state).toEqual(before.state);
  });
});
