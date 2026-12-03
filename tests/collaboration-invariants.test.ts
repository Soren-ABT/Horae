import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelClient, command, type TaskView } from '../dist/packages/kernel/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type {
  UserTaskView,
  UserNextTurnResult,
  UserCollaborationStagesPage,
} from '../packages/contracts/src/user-task.js';
import { ArtifactStore, StreamSpool } from '../packages/storage/src/index.js';

const directories: string[] = [],
  clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-collab-invariants-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
const identity = (input: unknown) => ({
  id: randomUUID(),
  hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
});
async function mutate(client: KernelClient, method: string, input: unknown) {
  return (
    await client.request<{ result: TaskView }>(`control.user${method}`, {
      ...identity({ method, input }),
      input,
    })
  ).result;
}
function price(model: string, fixedRequestMicroUsd: number) {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: `fixed-${model}`,
    revision: 1,
    provider: 'openai',
    model,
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
    fixedRequestMicroUsd,
    inputTokenCeiling: 10000,
    outputTokenCeiling: 1000,
    provenance: {
      kind: 'user-configured',
      reference: 'Explicit synthetic rates; no provider price assertion',
    },
  };
}
async function setup(budget = 1000, workspace = false, rounds = 1) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-collab-invariants-'));
  directories.push(directory);
  const client = await KernelClient.open(directory);
  clients.push(client);
  for (const [id, model] of [
    ['solver', 'solver-model'],
    ['reviewer', 'review-model'],
  ])
    await client.request('connection.save', {
      expectedRevision: null,
      record: {
        id,
        label: id,
        provider: 'openai',
        model,
        revision: 1,
        credentialRef: randomUUID(),
        verification: 'UNTESTED',
        deleted: false,
      },
    });
  const file = await client.putArtifact('export const preserved = 1;\n');
  if (workspace) {
    const createdAt = new Date().toISOString();
    const manifest = await client.putArtifact(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt,
        consistency: 'per-file-capture',
        entries: [{ path: 'main.ts', artifactHash: file.hash, size: file.size }],
        totalBytes: file.size,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    );
    const summary = {
      id: 'project',
      label: 'Explicit text project',
      manifestHash: manifest.hash,
      createdAt,
      fileCount: 1,
      totalBytes: file.size,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    };
    await client.request('control.projectRegister', {
      ...identity(summary),
      input: { summary, sourceRoot: 'E:\\ExplicitlySelectedProject' },
    });
  }
  const taskId = randomUUID();
  const input = {
    mode: 'general',
    goal: 'Establish a finite graph claim and preserve the original candidate.',
    hardConstraints: [
      {
        id: 'evidence',
        text: 'Treat peer advice as unverified and retain the original candidate if criticism is unsupported.',
      },
    ],
    connectionId: 'solver',
    connectionRevision: 1,
    budgetMicroUsd: budget,
    maxOutputTokens: 1000,
    priceProfile: price('solver-model', 10),
    ...(workspace ? { projectSnapshotId: 'project' } : {}),
  };
  let view = (
    await client.request<{ result: TaskView }>('control.userCreate', {
      ...identity(input),
      taskId,
      input,
    })
  ).result;
  if (workspace)
    view = await mutate(client, 'EnableWorkspace', {
      taskId,
      expectedRevision: view.task.revision,
    });
  view = await mutate(client, 'CollaborationConfigure', {
    taskId,
    expectedRevision: view.task.revision,
    reviewer: {
      connectionId: 'reviewer',
      connectionRevision: 1,
      maxOutputTokens: 1000,
      priceProfile: price('review-model', 20),
    },
    rounds,
    reason: 'Explicitly authorized sequential review, without automatic acceptance.',
  });
  return { client, directory, taskId, view, file };
}
type Env = Awaited<ReturnType<typeof setup>>;
const get = (env: Env) =>
  env.client.request<UserTaskView>('control.userTask', { taskId: env.taskId });
async function start(env: Env, maxSteps = 1) {
  const current = await get(env);
  return mutate(env.client, 'Start', {
    taskId: env.taskId,
    expectedRevision: current.view.task.revision,
    maxSteps,
  });
}
async function next(env: Env) {
  const current = await get(env);
  return env.client.request<UserNextTurnResult>('user.nextTurn', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current.view.task.ownerEpoch,
    runId: current.run!.id,
  });
}
async function release(env: Env, issued: UserNextTurnResult) {
  const current = await get(env);
  return env.client.request('model.release', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current.view.task.ownerEpoch,
    operationId: issued.turn!.operationId,
  });
}
function proposal(kind = 'candidate', extra = {}) {
  return {
    version: 1,
    kind,
    message: 'A public candidate or bounded response.',
    frontier: {
      summary: 'Unverified working position',
      nextSteps: [],
      unresolved: ['Independent acceptance is still required.'],
    },
    ...extra,
  };
}
async function settle(
  env: Env,
  issued: UserNextTurnResult,
  body: unknown = proposal(),
  unknownBill = false,
) {
  const spool = StreamSpool.create(env.directory, issued.turn!.operationId, {
    limits: { maxTotalBytes: 4 * 1024 * 1024, maxEvents: 10000 },
  });
  spool.append({
    type: 'model-request',
    version: 1,
    operationId: issued.turn!.operationId,
    taskId: env.taskId,
    requestArtifactHash: issued.execution!.requestArtifactHash,
    priceProfileHash: issued.execution!.priceProfileHash,
  });
  spool.append({
    type: 'native',
    provider: 'openai',
    raw: {
      type: 'response.completed',
      response: {
        id: randomUUID(),
        status: 'completed',
        model: issued.execution!.binding.model,
        service_tier: 'default',
        usage: unknownBill
          ? null
          : {
              input_tokens: 1,
              input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              output_tokens: 1,
              total_tokens: 2,
            },
        output: [
          { type: 'message', content: [{ type: 'output_text', text: canonicalJson(body) }] },
        ],
      },
    },
  });
  const stream = spool.seal({ state: 'completed' }).artifact!;
  const current = await get(env);
  return env.client.request<TaskView>('model.result', {
    id: randomUUID(),
    taskId: env.taskId,
    ownerEpoch: current.view.task.ownerEpoch,
    operationId: issued.turn!.operationId,
    streamArtifactHash: stream.hash,
  });
}
async function solve(env: Env) {
  await start(env);
  const issued = await next(env);
  await release(env, issued);
  await settle(env, issued);
  return get(env);
}
function review(current: UserTaskView, wrongHash = false) {
  const target = current.collaboration!.state.candidate!;
  return proposal('review', {
    review: {
      candidateTurnId: target.turnId,
      candidateArtifactHash: wrongHash ? 'f'.repeat(64) : target.artifactHash,
      findings: [
        {
          id: 'unsupported-criticism',
          kind: 'QUESTION',
          message: 'Check whether the original candidate needs additional assumptions.',
        },
      ],
    },
  });
}
async function reopen(env: Env) {
  await env.client.close();
  clients.splice(clients.indexOf(env.client), 1);
  env.client = await KernelClient.open(env.directory);
  clients.push(env.client);
}
async function complete(env: Env) {
  const solved = await solve(env);
  await start(env);
  const reviewer = await next(env);
  await release(env, reviewer);
  await settle(env, reviewer, review(solved));
  const reviewed = await get(env);
  await start(env);
  const reviser = await next(env);
  await release(env, reviser);
  await settle(
    env,
    reviser,
    proposal('candidate', {
      reviewResponse: {
        reviewArtifactHash: reviewed.collaboration!.state.review!.artifactHash,
        responses: [
          {
            id: 'unsupported-criticism',
            disposition: 'RETAIN',
            reason:
              'The original position still requires independent acceptance; unsupported criticism does not force a change.',
          },
        ],
      },
    }),
  );
  return get(env);
}

describe('independent sequential collaboration failure invariants', () => {
  it.each(Array.from({ length: 8 }, (_, index) => index + 1))(
    'completes %i configured review rounds through real actor operations with exact shared fees',
    async (rounds) => {
      const budget = 10 + 30 * rounds,
        env = await setup(budget, false, rounds);
      let current = await solve(env);
      for (let round = 1; round <= rounds; round++) {
        expect(current.collaboration!.state).toMatchObject({ phase: 'REVIEW', round });
        await start(env);
        const reviewer = await next(env);
        expect(reviewer.execution!.binding.model).toBe('review-model');
        await release(env, reviewer);
        await settle(env, reviewer, review(current));
        current = await get(env);
        expect(current.collaboration!.state).toMatchObject({ phase: 'REVISE', round });
        const reviewHash = current.collaboration!.state.review!.artifactHash;
        await start(env);
        const reviser = await next(env);
        expect(reviser.execution!.binding.model).toBe('solver-model');
        await release(env, reviser);
        await settle(
          env,
          reviser,
          proposal('candidate', {
            reviewResponse: {
              reviewArtifactHash: reviewHash,
              responses: [
                {
                  id: 'unsupported-criticism',
                  disposition: 'RETAIN',
                  reason:
                    'Preserve the candidate pending independent evidence rather than changing it merely because a reviewer questioned it.',
                },
              ],
            },
          }),
        );
        current = await get(env);
      }
      expect(current.collaboration!.state).toMatchObject({ phase: 'COMPLETE', round: rounds });
      expect(current.view.operations).toHaveLength(1 + 2 * rounds);
      expect(current.view.budget).toEqual({
        limit: budget,
        spent: budget,
        reserved: 0,
        unknown: 0,
        available: 0,
      });
      /*
       * Chat delivery ends every configured round; the final candidate is never
       * parked for a human acceptance step. Candidate versions remain indexed for
       * evaluation and workspace integration, but they no longer expose review
       * authority or a pending state.candidate.
       */
      expect(current.view.task.status).toBe('READY');
      expect(current.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
      expect(current.state.candidate).toBeNull();
      expect(current.allowedActions.review).toBe(false);
      expect(current.reviews).toEqual([]);
      expect(current.view.evidence).toEqual([]);
      expect(current.candidatePortfolio.candidates).toHaveLength(1 + rounds);
      expect(current.messages.filter((message) => message.role === 'assistant').at(-1)?.kind).toBe(
        'answer',
      );
      if (rounds === 8) {
        expect(current.collaboration!.recentStages).toHaveLength(16);
        const first = await env.client.request<UserCollaborationStagesPage>(
          'control.userCollaborationStages',
          {
            taskId: env.taskId,
            planId: current.collaboration!.id,
            afterOrdinal: 0,
            limit: 16,
            generation: current.collaboration!.state.generation,
          },
        );
        expect(first.total).toBe(17);
        expect(first.stages.map((stage) => stage.ordinal)).toEqual(
          Array.from({ length: 16 }, (_, index) => index + 1),
        );
        expect(first.hasMore).toBe(true);
        expect(first.nextAfterOrdinal).toBe(16);
        const last = await env.client.request<UserCollaborationStagesPage>(
          'control.userCollaborationStages',
          {
            taskId: env.taskId,
            planId: current.collaboration!.id,
            afterOrdinal: first.nextAfterOrdinal!,
            limit: 16,
            generation: current.collaboration!.state.generation,
          },
        );
        expect(last.total).toBe(17);
        expect(last.stages.map((stage) => stage.ordinal)).toEqual([17]);
        expect(last.hasMore).toBe(false);
        expect(last.nextAfterOrdinal).toBeNull();
      }
    },
  );

  it('keeps a one-step run boundary between roles while protecting future calls without ghost spending', async () => {
    const env = await setup(40),
      initial = await get(env);
    expect(initial.view.operations).toHaveLength(0);
    expect(initial.view.budget).toMatchObject({
      limit: 40,
      spent: 0,
      reserved: 0,
      unknown: 0,
      available: 40,
    });
    const solved = await solve(env),
      candidate = solved.collaboration!.state.candidate!;
    expect(solved.collaboration!.state.phase).toBe('REVIEW');
    expect(solved.run?.state).toBe('STOPPED');
    expect(solved.allowedActions.review).toBe(false);
    expect(solved.view.budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0, available: 30 });
    await start(env);
    const reviewer = await next(env);
    expect(reviewer.execution!.binding.model).toBe('review-model');
    expect(reviewer.view.task.modelBinding.model).toBe('solver-model');
    expect(reviewer.view.budget).toMatchObject({ spent: 10, reserved: 20, available: 10 });
    expect(reviewer.execution!.request.prompt).toContain(candidate.artifactHash);
    await release(env, reviewer);
    await settle(env, reviewer, review(solved));
    const reviewed = await get(env),
      reviewRef = reviewed.collaboration!.state.review!;
    expect(reviewed.collaboration!.state.phase).toBe('REVISE');
    expect(reviewed.collaboration!.state.candidate).toEqual(candidate);
    expect(reviewed.allowedActions.review).toBe(false);
    await start(env);
    const reviser = await next(env);
    expect(reviser.execution!.binding.model).toBe('solver-model');
    expect(reviser.execution!.request.prompt).toContain(reviewRef.artifactHash);
    await release(env, reviser);
    await settle(
      env,
      reviser,
      proposal('candidate', {
        reviewResponse: {
          reviewArtifactHash: reviewRef.artifactHash,
          responses: [
            {
              id: 'unsupported-criticism',
              disposition: 'RETAIN',
              reason: 'No evidence justifies discarding the original candidate.',
            },
          ],
        },
      }),
    );
    const final = await get(env);
    expect(final.collaboration!.state.phase).toBe('COMPLETE');
    /*
     * The final revision is delivered, not accepted: no review action exists,
     * the task stays conversation-ready, and the candidate index is only
     * internal bookkeeping. This is the delivery boundary the old test asserted
     * through a human Review call.
     */
    expect(final.view.task.status).toBe('READY');
    expect(final.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(final.state.candidate).toBeNull();
    expect(final.allowedActions.review).toBe(false);
    expect(final.reviews).toEqual([]);
    expect(final.view.evidence).toHaveLength(0);
    expect(final.view.budget).toMatchObject({
      limit: 40,
      spent: 40,
      reserved: 0,
      unknown: 0,
      available: 0,
    });
    expect(
      final.collaboration!.recentStages.some(
        (stage) => stage.artifactHash === candidate.artifactHash,
      ),
    ).toBe(true);
    expect(
      final.candidatePortfolio.candidates.map((entry) => entry.candidate.artifactHash),
    ).toContain(candidate.artifactHash);
    expect(final.candidatePortfolio.candidates).toHaveLength(2);
  });

  it('refuses an underfunded first call instead of consuming the eventual revision allowance', async () => {
    const env = await setup(39);
    try {
      await start(env);
      const issued = await next(env);
      expect(issued.turn).toBeNull();
    } catch (error) {
      expect((error as { code: string }).code).toMatch(/BUDGET/);
    }
    const stopped = await get(env);
    expect(stopped.view.operations).toHaveLength(0);
    expect(stopped.view.budget).toMatchObject({
      limit: 39,
      spent: 0,
      reserved: 0,
      unknown: 0,
      available: 39,
    });
    expect(stopped.collaboration!.state.phase).toBe('SOLVE');
  });

  it('does not turn a valid-looking review with unknown billing into a revision stage', async () => {
    const env = await setup(),
      solved = await solve(env);
    await start(env, 3);
    const reviewer = await next(env);
    await release(env, reviewer);
    await settle(env, reviewer, review(solved), true);
    const unknown = await get(env);
    expect(unknown.view.budget).toMatchObject({ spent: 10, unknown: 20 });
    expect(unknown.collaboration!.state.phase).toBe('REVIEW');
    expect(unknown.collaboration!.state.review).toBeNull();
    expect(unknown.allowedActions.review).toBe(false);
    await reopen(env);
    const recovered = await get(env);
    expect(recovered.collaboration!.state).toEqual(unknown.collaboration!.state);
    expect(recovered.view.budget).toEqual(unknown.view.budget);
    await expect(start(env)).rejects.toMatchObject({ code: 'UNRESOLVED_OPERATION' });
  });

  it('keeps the already issued reviewer slot through restart and rejects a changed connection at release', async () => {
    const env = await setup();
    await solve(env);
    await start(env, 3);
    const issued = await next(env),
      original = issued.execution!;
    expect(original.binding.model).toBe('review-model');
    await reopen(env);
    let recovered = await get(env);
    expect(recovered.run?.state).toBe('PAUSED');
    await mutate(env.client, 'Resume', {
      taskId: env.taskId,
      expectedRevision: recovered.view.task.revision,
      runId: recovered.run!.id,
    });
    const same = await next(env);
    expect(same.turn!.operationId).toBe(issued.turn!.operationId);
    expect(same.execution).toEqual(original);
    await env.client.request('connection.save', {
      expectedRevision: 1,
      record: {
        id: 'reviewer',
        label: 'Changed reviewer',
        provider: 'openai',
        model: 'edited-model',
        revision: 2,
        credentialRef: randomUUID(),
        verification: 'UNTESTED',
        deleted: false,
      },
    });
    await expect(release(env, same)).rejects.toMatchObject({ code: 'CONFIG_CHANGED' });
    recovered = await get(env);
    expect(recovered.view.operations).toHaveLength(2);
    expect(
      recovered.view.operations.find((operation) => operation.id === issued.turn!.operationId)
        ?.status,
    ).toBe('ADMITTED');
    expect(recovered.collaboration!.reviewer.modelBinding).toEqual(original.binding);
    expect(recovered.collaboration!.state.phase).toBe('REVIEW');
  });

  it('rejects a review aimed at another candidate instead of advancing a well-formed but stale opinion', async () => {
    const env = await setup(),
      solved = await solve(env),
      target = solved.collaboration!.state.candidate;
    await start(env, 3);
    const issued = await next(env);
    await release(env, issued);
    await settle(env, issued, review(solved, true));
    const rejected = await get(env);
    expect(rejected.collaboration!.state.phase).toBe('REVIEW');
    expect(rejected.collaboration!.state.candidate).toEqual(target);
    expect(rejected.collaboration!.state.review).toBeNull();
    expect(rejected.state.candidate).toBeNull();
    expect(rejected.allowedActions.review).toBe(false);
    expect(rejected.view.task.status).not.toBe('ACCEPTED');
  });

  it('shrinks review tool authority even when the root task owns workspace edit rights', async () => {
    const env = await setup(1000, true),
      solved = await solve(env);
    expect(solved.view.task.allowedCapabilities).toContain('workspace.edit');
    await start(env, 3);
    const issued = await next(env);
    const manifest = JSON.parse(
      (
        await env.client.request<{ content: string }>(
          'artifact.read',
          issued.turn!.capabilityManifestHash,
        )
      ).content,
    );
    expect(manifest.allowedTools).toContain('workspace.read');
    expect(manifest.allowedTools).not.toContain('workspace.edit');
    expect(manifest.allowedTools).not.toContain('workspace.run');
    const head = solved.workspace!.revisionHash;
    await release(env, issued);
    await settle(
      env,
      issued,
      proposal('tool', {
        tool: {
          name: 'workspace.edit',
          arguments: {
            expectedRevisionHash: head,
            edits: [
              {
                op: 'write',
                path: 'main.ts',
                expectedHash: env.file.hash,
                content: 'export const forbidden = 2;\n',
              },
            ],
          },
        },
      }),
    );
    const denied = await get(env);
    expect(denied.workspace!.revisionHash).toBe(head);
    expect(denied.workspace!.writtenBytesUsed).toBe(0);
    expect(denied.collaboration!.state.phase).toBe('REVIEW');
    const releaseResult = await env.client.request<{ released: boolean }>('user.toolNext', {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: denied.view.task.ownerEpoch,
    });
    expect(releaseResult.released).toBe(false);
  });

  it('archives a late review after new user input without reviving its old generation', async () => {
    const env = await setup(),
      solved = await solve(env);
    await start(env, 3);
    const reviewer = await next(env);
    await release(env, reviewer);
    const before = await get(env);
    await mutate(env.client, 'Append', {
      taskId: env.taskId,
      expectedRevision: before.view.task.revision,
      message: 'New requirement: distinguish the connected and disconnected cases explicitly.',
    });
    await settle(env, reviewer, review(solved));
    const current = await get(env);
    expect(current.collaboration!.state.phase).toBe('SOLVE');
    expect(current.collaboration!.state.generation).toBeGreaterThan(
      solved.collaboration!.state.generation,
    );
    expect(current.collaboration!.state.review).toBeNull();
    expect(current.collaboration!.state.candidate).toBeNull();
    expect(current.view.budget.spent).toBe(30);
    expect(current.messages.at(-1)?.historical).toBe(true);
    expect(current.messages.at(-1)?.modelSource?.model).toBe('review-model');
    expect(current.state.candidate).toBeNull();
  });

  it('rejects release when configuration evidence is corrupt while still allowing task cancellation', async () => {
    const env = await setup();
    await start(env, 3);
    const issued = await next(env),
      before = await get(env);
    const path = new ArtifactStore(env.directory).pathFor(before.collaboration!.configArtifactHash);
    writeFileSync(path, 'Corrupted configuration evidence');
    await expect(
      env.client.request('model.release', {
        id: randomUUID(),
        taskId: env.taskId,
        ownerEpoch: before.view.task.ownerEpoch,
        operationId: issued.turn!.operationId,
      }),
    ).rejects.toThrow('ARTIFACT_CORRUPT');
    const cancelled = await env.client.command(
      command('task.cancel', {
        taskId: env.taskId,
        ownerEpoch: before.view.task.ownerEpoch,
        expectedRevision: before.view.task.revision,
      }),
    );
    expect(cancelled.task.status).toBe('CANCELLED');
    expect(
      cancelled.operations.find((operation) => operation.id === issued.turn!.operationId)?.status,
    ).toBe('CANCELLED');
    expect(cancelled.budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0 });
  });

  it('blocks new calls after missing configuration evidence without blocking user permission withdrawal', async () => {
    const env = await setup(1000, true);
    await start(env, 3);
    const before = await get(env),
      path = new ArtifactStore(env.directory).pathFor(before.collaboration!.configArtifactHash);
    unlinkSync(path);
    await expect(
      env.client.request('user.nextTurn', {
        id: randomUUID(),
        taskId: env.taskId,
        ownerEpoch: before.view.task.ownerEpoch,
        runId: before.run!.id,
      }),
    ).rejects.toThrow();
    const revoked = await mutate(env.client, 'RevokeWorkspace', {
      taskId: env.taskId,
      expectedRevision: before.view.task.revision,
      workspaceId: before.workspace!.id,
      expectedAuthorizationVersion: before.workspace!.authorizationVersion,
    });
    expect(revoked.task.allowedCapabilities).not.toContain('workspace.edit');
    expect(revoked.task.allowedCapabilities).not.toContain('workspace.run');
    expect(revoked.operations).toHaveLength(0);
    expect(revoked.budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0 });
  });

  it('delivers a completed collaboration without a human review receipt or acceptance path', async () => {
    const env = await setup(),
      final = await complete(env),
      delivered = final.candidatePortfolio.candidates.at(-1)!.candidate;
    /*
     * The old tests corrupted review evidence to prove final acceptance stayed
     * closed. Delivery no longer creates an acceptance step at all, so the same
     * invariant is asserted at its new boundary: a completed collaboration is
     * READY and delivered, with no current candidate and no human-review event.
     */
    expect(final.collaboration!.state.phase).toBe('COMPLETE');
    expect(final.view.task.status).toBe('READY');
    expect(final.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(final.state.candidate).toBeNull();
    expect(final.allowedActions.review).toBe(false);
    expect(final.reviews).toEqual([]);
    expect(final.view.evidence).toEqual([]);
    expect(final.candidatePortfolio.candidates).toHaveLength(2);
    await expect(
      mutate(env.client, 'Review', {
        taskId: env.taskId,
        expectedRevision: final.view.task.revision,
        turnId: delivered.turnId,
        artifactHash: delivered.artifactHash,
        decision: 'APPROVE',
      }),
    ).rejects.toMatchObject({ code: 'STALE_INPUT' });
    const events = (await env.client.events(env.taskId)) as Array<{ type: string }>;
    expect(events.some((event) => event.type === 'HumanReviewRecorded')).toBe(false);
    const cancelled = await env.client.command(
      command('task.cancel', {
        taskId: env.taskId,
        ownerEpoch: final.view.task.ownerEpoch,
        expectedRevision: final.view.task.revision,
      }),
    );
    expect(cancelled.task.status).toBe('CANCELLED');
    expect(cancelled.budget.spent).toBe(40);
  });
});
