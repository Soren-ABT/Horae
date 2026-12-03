import {
  replayIntent,
  replayRouting,
  replaySpeech,
  replayUse,
} from './helpers/discussion-replay.js';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import type { SecretProtector } from '../packages/control/src/vault.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import type { UserClusterView } from '../packages/contracts/src/cluster.js';
import type { UserReasoningView } from '../packages/contracts/src/reasoning-assist.js';

const envs: Array<{ directory: string; client: KernelClient; service: DesktopService }> = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const e of envs.splice(0)) {
    await e.service.stopActive().catch(() => {});
    await e.service.drain();
    await e.client.close();
    if (
      dirname(resolve(e.directory)) !== resolve(tmpdir()) ||
      !basename(e.directory).startsWith('horae-ultra-reasoning-sdk-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    async unprotectSecret(bytes) {
      const value = Buffer.from(bytes),
        cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
    },
  };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  releases.push(release);
  return { promise, release };
}
function proposal(kind: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind,
    message: 'Offline bounded result',
    frontier: { summary: 'Preserve the local obligation', nextSteps: [], unresolved: [] },
    ...extra,
  };
}
function response(model: string, value: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          id: randomUUID(),
          status: 'completed',
          model,
          output: [],
          service_tier: 'default',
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
      .map((f) => `data: ${JSON.stringify(f)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
function packet(prompt: string): Record<string, any> {
  const name = ['SCOPED_REASONING', 'CLUSTER', 'TASK'].find((name) =>
    prompt.includes(`\nBEGIN_${name}_PACKET\n`),
  );
  if (!name) return JSON.parse(prompt.slice(prompt.indexOf('\n\n') + 2));
  return JSON.parse(prompt.split(`\nBEGIN_${name}_PACKET\n`)[1]!.split(`\nEND_${name}_PACKET`)[0]!);
}

it('an Ultra worker receives its routed four-round bilateral result after the commander has yielded', async () => {
  const policySaved = gate(),
    workerCanRequest = gate();
  const reportText = 'Only a conditional boundary can be returned at this scope.';
  let rootCalls = 0,
    workerCalls = 0,
    delivered = 0;
  const e = await setup(async (model, p) => {
    if ('userMessage' in p) {
      expect(model).toBe('commander');
      return replayRouting('DIAGNOSE');
    }
    if (model === 'reasoner')
      return replaySpeech(p as Parameters<typeof replaySpeech>[0], reportText, [], 4);
    if (model === 'worker') {
      workerCalls++;
      if (p.dialogueReports?.length) {
        expect(p.scopeId).toBe('worker-a');
        expect(p.dialogueReports).toHaveLength(1);
        expect(p.dialogueReports[0].report).toMatchObject({
          intent: { purpose: 'DIAGNOSE', stageGoal: 'DECISION' },
          stage: { state: 'READY', proposal: { actionKind: 'APPLY' } },
        });
        expect(JSON.stringify(p.dialogueReports)).toContain(reportText);
        delivered++;
        return proposal('candidate', { dialogueUse: replayUse(p.dialogueReports[0]) });
      }
      await workerCanRequest.promise;
      return proposal('request_reasoning', {
        requestReasoning: {
          question: 'Under which conditions does the local boundary hold?',
          reason: 'The scope needs two conditional routes before returning a candidate.',
          premiseVersion: p.dialogueRequest.consumer.premiseVersion,
          dialogue: {
            purpose: 'EXPLORE',
            dependsOnResult: true,
            intent: replayIntent('EXPLORE'),
            alternatives: ['Serialize shared capacity', 'Partition independent capacity'],
          },
        },
      });
    }
    expect(p.dialogueReports ?? []).toHaveLength(0);
    if (++rootCalls === 1) {
      await policySaved.promise;
      return proposal('cluster', {
        cluster: {
          kind: 'spawn',
          scopeId: 'worker-a',
          roleId: 'large-executor',
          packet: {
            goal: 'Check the conditions',
            criterionIds: ['human-delivery'],
            acceptance: ['State the conditions'],
            facts: [],
            obligations: [],
            artifactHashes: [],
          },
        },
      });
    }
    if (rootCalls === 2)
      return proposal('cluster', {
        cluster: { kind: 'wait', scopeIds: ['worker-a'], mode: 'all', afterSequence: 0 },
      });
    return proposal('needs_input');
  });
  await e.start();
  await until(async () => rootCalls === 1);
  await e.service.handle('desktop.configureUserReasoningPolicy', {
    taskId: e.taskId,
    expectedRevision: (await e.state()).view.task.revision,
    mode: 'AUTO',
    reason: 'Authorize bounded bilateral reasoning for this offline worker.',
    dialogue: { enabled: true, maxDiscussionRounds: 6, maxCalls: 20, maxBudgetMicroUsd: 20 },
  });
  policySaved.release();
  await until(async () => workerCalls === 1 && !!(await e.cluster()).plan?.rootWaiting);
  await until(async () => !(e.service as any).jobs.has(e.taskId));
  expect(e.calls).not.toContain('reasoner');
  workerCanRequest.release();
  await until(async () => delivered === 1, 45000).catch(async () => {
    throw new Error(
      JSON.stringify({
        calls: e.calls,
        errors: e.errors,
        run: (await e.state()).run?.reason,
        scopes: (await e.cluster()).scopes.map((scope) => ({
          id: scope.id,
          state: scope.state,
          reasoningWait: scope.reasoningWait,
        })),
        triggers: await e.service.handle('desktop.getUserReasoningTriggers', { taskId: e.taskId }),
      }),
    );
  });
  await e.service.drain();
  expect(e.calls.filter((model) => model === 'reasoner')).toHaveLength(16);
  expect(
    await e.service.handle('desktop.getUserReasoningTriggers', { taskId: e.taskId }),
  ).toMatchObject({ triggers: [{ status: 'DIALOGUE_DELIVERED' }] });
  expect(e.errors).toEqual([]);
}, 60000);
async function until(check: () => Promise<boolean>, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('EXPECTED_REASONING_STATE_NOT_REACHED');
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function setup(
  handler: (model: string, p: Record<string, any>, signal?: AbortSignal | null) => Promise<unknown>,
) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-ultra-reasoning-sdk-')),
    client = await KernelClient.open(directory);
  const errors: string[] = [],
    calls: string[] = [];
  const service = new DesktopService(client, directory, () => {}, protector(), true, {
    modelRequestTimeoutMs: 10000,
    modelFetch: async (url, init) => {
      try {
        expect(String(url)).toBe('https://offline.example/v1/responses');
        const body = JSON.parse(String(init?.body));
        calls.push(body.model);
        return response(body.model, await handler(body.model, packet(body.input), init?.signal));
      } catch (e) {
        if (!(e instanceof Error && e.name === 'AbortError')) errors.push(String(e));
        throw e;
      }
    },
  });
  envs.push({ directory, client, service });
  await service.handle('desktop.saveApiConnection', {
    id: 'api',
    label: 'Offline',
    provider: 'openai',
    endpoint: 'https://offline.example/v1',
    apiKey: 'OFFLINE-FAKE-KEY',
    quota: { concurrency: 4 },
  });
  for (const model of ['commander', 'worker', 'reasoner', 'critic', 'synthesis'])
    await service.handle('desktop.saveModelEntry', {
      id: model,
      apiConnectionId: 'api',
      model,
      maxOutputTokens: 1000,
    });
  for (const [role, model] of [
    ['COMMANDER', 'commander'],
    ['LARGE_EXECUTOR', 'worker'],
    ['REASONING', 'reasoner'],
  ])
    await service.handle('desktop.saveRolePool', {
      role,
      expectedRevision: 0,
      members: (role === 'REASONING' ? ['reasoner', 'critic', 'synthesis'] : [model]).map(
        (modelEntryId) => ({ modelEntryId }),
      ),
      defaultModelEntryId: model,
    });
  const taskId = randomUUID();
  const start = () =>
    service.handle('desktop.createAndStartResourceTask', {
      requestId: randomUUID(),
      taskId,
      goal: 'Check and integrate the bounded contribution.',
      strategy: 'ULTRA',
      autoReasoning: true,
    });
  const cluster = () =>
    service.handle('desktop.userCluster', { taskId }) as Promise<UserClusterView>;
  const state = () => service.handle('desktop.userTask', { taskId }) as Promise<UserTaskView>;
  return { client, service, taskId, start, cluster, state, calls, errors };
}

it('the real supervisor wakes a waiting commander runner for scoped reasoning and returns the result only to its worker', async () => {
  const heldWorker = gate(),
    helperReturned = gate();
  let rootCalls = 0,
    workerCalls = 0;
  const e = await setup(async (model, p) => {
    if (model === 'reasoner') {
      expect(p.consumer.scopeId).toBe('worker-a');
      return proposal('candidate', {
        reasoningReport: {
          result: 'PARTIAL',
          claims: [{ id: 'c', text: 'Check the boundary independently.' }],
          assumptions: [],
          unresolved: ['boundary'],
        },
      });
    }
    if (model === 'worker' && p.advisory) {
      expect(p.consumer.scopeId).toBe('worker-a');
      helperReturned.release();
      return proposal('progress', {
        reasoningDisposition: {
          workUnitId: p.advisory.workUnitId,
          workUnitEpoch: p.advisory.workUnitEpoch,
          reportArtifactHash: p.advisory.reportArtifactHash,
          decision: 'USE_AS_HYPOTHESIS',
          reason: 'An independently unchecked hypothesis.',
        },
      });
    }
    if (model === 'worker') {
      if (++workerCalls === 1) {
        await heldWorker.promise;
        return proposal('request_reasoning', {
          requestReasoning: {
            question: 'Does the boundary condition hold?',
            reason: 'Need a bounded local lemma.',
            premiseVersion: p.reasoningRequest.consumer.premiseVersion,
          },
        });
      }
      return proposal('candidate');
    }
    rootCalls++;
    if (rootCalls === 1)
      return proposal('cluster', {
        cluster: {
          kind: 'spawn',
          scopeId: 'worker-a',
          roleId: 'large-executor',
          packet: {
            goal: 'Check one boundary',
            criterionIds: ['human-delivery'],
            acceptance: ['Return a checkable claim'],
            facts: ['Scope A only'],
            obligations: [],
            artifactHashes: [],
          },
        },
      });
    if (rootCalls === 2)
      return proposal('cluster', {
        cluster: { kind: 'wait', scopeIds: ['worker-a'], mode: 'all', afterSequence: 0 },
      });
    return proposal('needs_input');
  });
  await e.start();
  await until(async () => !!(await e.cluster()).plan?.rootWaiting && workerCalls === 1);
  await until(async () => !(e.service as any).jobs.has(e.taskId));
  expect(e.calls).not.toContain('reasoner');
  heldWorker.release();
  await until(async () =>
    (await e.state()).reasoningAdvisories.some((a) => a.status === 'DISPOSITIONED'),
  );
  await helperReturned.promise;
  const final = await e.state();
  expect(final.reasoningAdvisories[0]?.consumer?.scopeId).toBe('worker-a');
  expect(e.calls.filter((model) => model === 'reasoner')).toHaveLength(1);
  expect(
    final.turns.filter((t) => t.reasoningAdvisory?.consumer?.scopeId === 'worker-a'),
  ).toHaveLength(1);
  expect((await e.cluster()).scopes[0]?.reasoningWait).toBeUndefined();
  expect(e.errors).toEqual([]);
}, 20000);

it('the real service runs V2 pool solver, critic and synthesis through the existing checked-return protocol', async () => {
  const report = {
    result: 'RESOLVED_IN_SCOPE',
    claims: [{ id: 'c', text: 'Bounded offline claim' }],
    assumptions: ['Explicit domain'],
    unresolved: [],
  };
  const e = await setup(async (model, p) => {
    if (model === 'commander') return proposal('needs_input');
    if (model === 'critic')
      return proposal('review', {
        review: {
          candidateTurnId: p.reasoning.execution.candidate.turnId,
          candidateArtifactHash: p.reasoning.execution.candidate.artifactHash,
          findings: [{ id: 'f', kind: 'QUESTION', message: 'Keep the domain explicit.' }],
        },
      });
    if (model === 'synthesis')
      return proposal('candidate', {
        reasoningReport: report,
        reviewResponse: {
          reviewArtifactHash: p.reasoning.execution.review.artifactHash,
          responses: [{ id: 'f', disposition: 'RETAIN', reason: 'The domain stays explicit.' }],
        },
      });
    return proposal('candidate', { reasoningReport: report });
  });
  await e.start();
  await until(
    async () =>
      (await e.state()).run?.state === 'STOPPED' && !(e.service as any).jobs.has(e.taskId),
  );
  const before = await e.state(),
    workUnitId = randomUUID();
  await e.service.handle('desktop.startUserReasoning', {
    taskId: e.taskId,
    workUnitId,
    expectedRevision: before.view.task.revision,
    expectedRunId: before.run!.id,
    expectedOwnerEpoch: before.view.task.ownerEpoch,
    question: 'Check a bounded lemma.',
    maxCalls: 3,
    runPolicy: { maxSteps: 3 },
    execution: {
      kind: 'SEQUENTIAL_REVIEW',
      solver: { modelEntryId: 'reasoner' },
      critic: { modelEntryId: 'critic' },
      synthesis: { modelEntryId: 'synthesis' },
      rounds: 1,
      reason: 'Three explicit pool stages.',
    },
  });
  const unit = () =>
    e.service.handle('desktop.getUserReasoning', {
      taskId: e.taskId,
      workUnitId,
    }) as Promise<UserReasoningView>;
  await until(async () => (await unit()).unit.waitReason === 'CHECK');
  let current = await unit();
  expect(current.unit.executionState?.phase).toBe('COMPLETE');
  expect(e.calls).toEqual(['commander', 'reasoner', 'critic', 'synthesis']);
  await e.service.handle('desktop.checkUserReasoning', {
    taskId: e.taskId,
    workUnitId,
    expectedRevision: current.unit.revision,
    expectedEpoch: current.unit.epoch,
    candidateTurnId: current.unit.candidate!.turnId,
    candidateArtifactHash: current.unit.candidate!.artifactHash,
    status: 'PASS',
    reason: 'Explicit offline human check fixture.',
  });
  current = await unit();
  const returned = (await e.service.handle('desktop.handoffUserReasoning', {
    taskId: e.taskId,
    workUnitId,
    expectedRevision: current.unit.revision,
    expectedEpoch: current.unit.epoch,
    consumerTaskId: e.taskId,
    consumerScopeId: 'root',
    reason: 'Return the checked original.',
  })) as UserReasoningView;
  await e.service.handle('desktop.adoptUserReasoning', {
    taskId: e.taskId,
    handoffId: returned.handoffs[0]!.id,
    expectedRevision: returned.view.task.revision,
    decision: 'INCLUDE',
    reason: 'Consume in the original root.',
  });
  expect((await unit()).adoptions[0]?.decision).toBe('INCLUDE');
  expect((await e.state()).state.candidate).toEqual(before.state.candidate);
  expect(e.errors).toEqual([]);
}, 20000);

it('cancelling a scope revokes and aborts only its in-flight helper without replaying the request', async () => {
  const heldWorker = gate(),
    helperStarted = gate(),
    helperStopped = gate();
  let rootCalls = 0;
  const e = await setup(async (model, p, signal) => {
    if (model === 'reasoner') {
      helperStarted.release();
      await new Promise<void>((resolve, reject) => {
        releases.push(resolve);
        const abort = () => {
          helperStopped.release();
          reject(new DOMException('Offline cancellation', 'AbortError'));
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
      return proposal('candidate');
    }
    if (model === 'worker') {
      await heldWorker.promise;
      return proposal('request_reasoning', {
        requestReasoning: {
          question: 'Check the local premise.',
          reason: 'Bounded question.',
          premiseVersion: p.reasoningRequest.consumer.premiseVersion,
        },
      });
    }
    if (++rootCalls === 1)
      return proposal('cluster', {
        cluster: {
          kind: 'spawn',
          scopeId: 'worker-a',
          roleId: 'large-executor',
          packet: {
            goal: 'Check one boundary',
            criterionIds: ['human-delivery'],
            acceptance: ['Checkable claim'],
            facts: [],
            obligations: [],
            artifactHashes: [],
          },
        },
      });
    if (rootCalls === 2)
      return proposal('cluster', {
        cluster: { kind: 'wait', scopeIds: ['worker-a'], mode: 'all', afterSequence: 0 },
      });
    return proposal('needs_input');
  });
  await e.start();
  await until(
    async () => !!(await e.cluster()).plan?.rootWaiting && !(e.service as any).jobs.has(e.taskId),
  );
  heldWorker.release();
  await helperStarted.promise;
  const c = await e.cluster(),
    u = await e.state();
  await e.service.handle('desktop.userClusterAction', {
    id: randomUUID(),
    taskId: e.taskId,
    planId: c.plan!.id,
    ownerEpoch: u.view.task.ownerEpoch,
    scopeId: 'root',
    scopeEpoch: c.plan!.revision,
    action: { kind: 'cancel', target: 'worker-a', reason: 'Cancel only this consumer.' },
  });
  await Promise.race([
    helperStopped.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('HELPER_NOT_ABORTED')), 3000)),
  ]);
  await until(async () => !(e.service as any).jobs.has(e.taskId));
  const units = (await e.service.handle('desktop.listUserReasoning', { taskId: e.taskId })) as {
    units: Array<{ state: string }>;
  };
  expect(units.units[0]?.state).toBe('CANCELLED');
  expect(e.calls.filter((model) => model === 'reasoner')).toHaveLength(1);
  expect((await e.state()).state.candidate).toBeNull();
  expect(e.errors).toEqual([]);
}, 20000);
