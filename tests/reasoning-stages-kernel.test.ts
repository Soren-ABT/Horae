import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { WorkProposal, UserNextTurnResult } from '../packages/contracts/src/user-task.js';
import type { ClusterNextResult } from '../packages/contracts/src/cluster.js';
import { estimateReservation } from '../packages/providers/src/billing.js';

const envs: Array<{ directory: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-reasoning-stage-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup(profile: 'SINGLE' | 'DELEGATED' | 'ULTRA' = 'SINGLE', budget = 500, steps = 24) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-reasoning-stage-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60000) },
    engine = new Engine(store, artifacts, owner),
    taskId = randomUUID();
  envs.push({ directory, store });
  function model(id: string, provider: 'openai' | 'anthropic' | 'google', fee: number) {
    store.putRecord('connection', id, {
      id,
      label: 'Offline ' + id,
      provider,
      model: 'offline-' + id,
      revision: 1,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    });
    const z = { numerator: 0, denominator: 1 };
    return {
      connectionId: id,
      connectionRevision: 1,
      maxOutputTokens: 1000,
      priceProfile: {
        id: 'price-' + id,
        revision: 1,
        provider,
        model: 'offline-' + id,
        usageProfile: {
          openai: 'openai-responses-text-v1',
          anthropic: 'anthropic-messages-text-v1',
          google: 'google-generate-content-text-v1',
        }[provider],
        currency: 'USD',
        unit: 'microUSD',
        requestShape: 'text-single-standard-no-tools-v1',
        rates: { input: z, output: z, cachedInput: z, cacheWriteShort: z, cacheWriteLong: z },
        fixedRequestMicroUsd: fee,
        inputTokenCeiling: 100000,
        outputTokenCeiling: 1000,
        provenance: {
          kind: 'user-configured',
          reference: 'Synthetic source Engine fixture only, no SDK/API billing',
        },
      },
    };
  }
  const root = model('root', 'openai', 10),
    solver = model('solver', 'google', 11),
    critic = model('critic', 'anthropic', 13),
    synthesis = model('synthesis', 'openai', 17);
  engine.userCreate(taskId, {
    ...root,
    mode: 'research',
    goal: 'Preserve the root while a local argument is reviewed and synthesized.',
    hardConstraints: [{ id: 'truth', text: 'No role is an independent proof checker.' }],
    acceptanceCriteria: [{ id: 'complete', text: 'Deliver the root result.' }],
    budgetMicroUsd: budget,
  });
  if (profile === 'ULTRA' || profile === 'DELEGATED')
    engine.userClusterConfigure({
      taskId,
      expectedRevision: engine.view(taskId).task.revision,
      strategy: profile,
      roles: [
        {
          id: 'worker',
          label: 'Retained root worker',
          model: root,
          allowedTools: [],
          writePaths: [],
          canSpawn: false,
        },
      ],
      maxActive: 2,
      maxTurnsPerScope: 8,
      providerConcurrency: { openai: 1, anthropic: 1, google: 1 },
      protectedRootTurns: 1,
      reason: 'Existing root cluster; local reasoning must not reconfigure it.',
    });
  engine.userStart({
    taskId,
    expectedRevision: engine.view(taskId).task.revision,
    maxSteps: steps,
  });
  return {
    directory,
    store,
    artifacts,
    engine,
    taskId,
    root,
    solver,
    critic,
    synthesis,
    unitId: randomUUID(),
  };
}
type Env = ReturnType<typeof setup>;
const user = (e: Env) => e.engine.userGet({ taskId: e.taskId })!;
const unit = (e: Env) => e.engine.userReasoningGet({ taskId: e.taskId, workUnitId: e.unitId });
function start(e: Env, rounds = 1, extra: Record<string, unknown> = {}) {
  const u = user(e);
  return e.engine.userReasoningStart({
    taskId: e.taskId,
    workUnitId: e.unitId,
    expectedRevision: u.view.task.revision,
    expectedRunId: u.run!.id,
    expectedOwnerEpoch: u.view.task.ownerEpoch,
    question: 'Review a concrete local derivation and preserve justified minority routes.',
    maxCalls: 16,
    execution: {
      kind: 'SEQUENTIAL_REVIEW',
      solver: e.solver,
      critic: e.critic,
      synthesis: e.synthesis,
      rounds,
      reason: 'Explicitly selected local recipients for this one work unit.',
    },
    ...extra,
  });
}
function next(e: Env) {
  const u = user(e);
  return e.engine.userNextTurn({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: u.view.task.ownerEpoch,
    runId: u.run!.id,
  });
}
function proposal(
  kind: WorkProposal['kind'] = 'progress',
  extra: Record<string, unknown> = {},
): WorkProposal {
  return {
    version: 1,
    kind,
    message: 'Explicit offline public stage ' + kind,
    frontier: {
      summary: 'A bounded local stage.',
      nextSteps: [],
      unresolved: ['User judgement remains.'],
    },
    ...extra,
  } as WorkProposal;
}
function candidate(extra: Record<string, unknown> = {}): WorkProposal {
  return proposal('candidate', {
    reasoningReport: {
      result: 'RESOLVED_IN_SCOPE',
      claims: [{ id: 'claim', text: 'The finite case follows under the stated premise.' }],
      assumptions: ['The object is finite.'],
      unresolved: [],
    },
    ...extra,
  });
}
function release(e: Env, n: UserNextTurnResult | ClusterNextResult) {
  return e.engine.modelRelease({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: user(e).view.task.ownerEpoch,
    operationId: n.execution!.operationId,
  });
}
function settle(
  e: Env,
  n: UserNextTurnResult | ClusterNextResult,
  body: WorkProposal,
  unknown = false,
) {
  const ex = n.execution!,
    a = e.artifacts.put(canonicalJson(body)),
    stream = e.artifacts.put('Source Engine synthetic ModelResultFacts only; no SDK or network.');
  return e.engine.modelResult(
    {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: user(e).view.task.ownerEpoch,
      operationId: ex.operationId,
      candidateArtifactHash: a.hash,
      streamArtifactHash: stream.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: a.hash,
      responseArtifactHash: a.hash,
      streamArtifactHash: stream.hash,
      billing: unknown
        ? {
            status: 'UNKNOWN',
            costMicroUsd: null,
            reason: 'USAGE_MISSING',
            profileHash: ex.priceProfileHash,
          }
        : {
            status: 'KNOWN',
            costMicroUsd: ex.priceProfile.fixedRequestMicroUsd,
            source: 'reported-usage-price-estimate',
            profileHash: estimateReservation(ex.priceProfile).profileHash,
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
}
describe('single-model operation for historical local review settings', () => {
  it.each(['SINGLE', 'DELEGATED', 'ULTRA'] as const)(
    'runs only the saved solver with a %s root',
    (profile) => {
      const e = setup(profile);
      const root = user(e).root.modelBinding;
      start(e, 4, { maxCalls: 1 });
      expect(unit(e).unit.executionPlan).toBeUndefined();
      expect(unit(e).unit.executionState).toBeUndefined();
      const issued = next(e);
      expect(issued.execution?.binding.connectionId).toBe('solver');
      expect(issued.turn?.reasoning?.execution).toBeUndefined();
      release(e, issued);
      settle(e, issued, candidate());
      expect(unit(e).unit.callsAllocated).toBe(1);
      expect(unit(e).unit.state).toBe('RETURNED');
      expect(unit(e).usage.spent).toBe(11);
      expect(user(e).root.modelBinding).toEqual(root);
    },
  );
});
