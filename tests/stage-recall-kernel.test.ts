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
import { buildUserContext } from '../packages/kernel/src/user-context.js';
import type { StageHistoryEntry, StageRecallPage } from '../packages/kernel/src/stage-recall.js';

const directories: string[] = [],
  clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-stage-recall-')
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
  const directory = mkdtempSync(join(tmpdir(), 'horae-stage-recall-'));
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

async function packet(env: Env, issued: UserNextTurnResult) {
  const artifact = new ArtifactStore(env.directory).read(issued.turn!.contextArtifactHash);
  const context = JSON.parse(artifact.toString('utf8')) as {
    prompt: string;
    manifest: { stageSourceRefs: unknown[] };
  };
  return {
    ...(JSON.parse(
      context.prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
    ) as {
      stageHistory: StageHistoryEntry[];
      stageRecallPages: StageRecallPage[];
      historyPages: { stages: { total: number; nextOffset: number | null } };
      rootAuthority: {
        goal: string;
        hardConstraints: Array<{ id: string; text: string }>;
        acceptanceCriteria: Array<{ id: string; text: string }>;
      };
    }),
    manifest: context.manifest,
  };
}
async function requestRecall(
  env: Env,
  issued: UserNextTurnResult,
  stages: Array<{
    stageId: string;
    expectedArtifactHash: string;
    offsetBytes?: number;
    maxBytes?: number;
  }>,
) {
  await release(env, issued);
  return settle(env, issued, proposal('recall', { recallStages: stages }));
}
const request = (stage: StageHistoryEntry, offsetBytes = 0, maxBytes = 16384) => ({
  stageId: stage.id,
  expectedArtifactHash: stage.artifactHash,
  offsetBytes,
  maxBytes,
});
async function disable(env: Env) {
  const current = await get(env);
  return mutate(env.client, 'CollaborationDisable', {
    taskId: env.taskId,
    expectedRevision: current.view.task.revision,
    reason: 'Keep registered stages available as historical work.',
  });
}

describe('complete collaboration proposal recall through the real actor', () => {
  it('lets the model page all seventeen real stages and recall the final revision with its full dependency chain', async () => {
    const env = await setup(1000, false, 8);
    let current = await solve(env);
    for (let round = 1; round <= 8; round++) {
      await start(env);
      let issued = await next(env);
      await release(env, issued);
      await settle(env, issued, review(current));
      current = await get(env);
      await start(env);
      issued = await next(env);
      await release(env, issued);
      await settle(
        env,
        issued,
        proposal('candidate', {
          reviewResponse: {
            reviewArtifactHash: current.collaboration!.state.review!.artifactHash,
            responses: [
              {
                id: 'unsupported-criticism',
                disposition: 'RETAIN',
                reason: 'Keep unverified criticism separate from candidate authority.',
              },
            ],
          },
        }),
      );
      current = await get(env);
    }
    await disable(env);
    await start(env, 8);
    let issued = await next(env);
    const latest = await packet(env, issued);
    expect(latest.historyPages.stages).toMatchObject({ offset: 1, total: 17 });
    expect(latest.stageHistory[0]!.ordinal).toBe(2);
    await release(env, issued);
    await settle(env, issued, proposal('recall', { history: { kind: 'stages', offset: 0 } }));
    issued = await next(env);
    const oldest = await packet(env, issued);
    expect(oldest.historyPages.stages).toMatchObject({ offset: 0, total: 17, nextOffset: 16 });
    expect(oldest.stageHistory.map((stage) => stage.ordinal)).toEqual(
      Array.from({ length: 16 }, (_, i) => i + 1),
    );
    await release(env, issued);
    await settle(env, issued, proposal('recall', { history: { kind: 'stages', offset: 16 } }));
    issued = await next(env);
    const last = await packet(env, issued);
    expect(last.stageHistory.map((stage) => stage.ordinal)).toEqual([17]);
    expect(last.historyPages.stages.nextOffset).toBeNull();
    await requestRecall(env, issued, [request(last.stageHistory[0]!)]);
    issued = await next(env);
    const recalled = (await packet(env, issued)).stageRecallPages[0]!;
    expect(recalled.complete).toBe(true);
    expect(JSON.parse(recalled.content).reviewResponse.responses[0].disposition).toBe('RETAIN');
  });
  it('discovers and recalls complete candidates, criticisms and responses across old generation and configuration', async () => {
    const env = await setup();
    const done = await complete(env);
    await mutate(env.client, 'Append', {
      taskId: env.taskId,
      expectedRevision: done.view.task.revision,
      message: 'Preserve the earlier reasoning as historical work; investigate a new obligation.',
    });
    await solve(env);
    await disable(env);
    const reconfigured = await get(env);
    await mutate(env.client, 'CollaborationConfigure', {
      taskId: env.taskId,
      expectedRevision: reconfigured.view.task.revision,
      reviewer: {
        connectionId: 'reviewer',
        connectionRevision: 1,
        maxOutputTokens: 1000,
        priceProfile: price('review-model', 20),
      },
      rounds: 1,
      reason: 'A new configuration must not hide or promote older stages.',
    });
    await start(env, 8);
    let issued = await next(env);
    const index = await packet(env, issued);
    expect(index.historyPages.stages.total).toBe(4);
    expect(index.stageHistory.map((stage) => stage.generation)).toEqual([1, 1, 1, 2]);
    expect(
      index.stageHistory.every(
        (stage) => !stage.currentVersion && stage.recallEligibility === 'AUTHORIZED',
      ),
    ).toBe(true);
    await requestRecall(
      env,
      issued,
      index.stageHistory.map((stage) => request(stage, 0, 8192)),
    );
    issued = await next(env);
    const recalled = await packet(env, issued);
    expect(recalled.stageRecallPages).toHaveLength(4);
    expect(recalled.manifest.stageSourceRefs).toHaveLength(4);
    const originals = recalled.stageRecallPages.map((page) => {
      expect(page.complete).toBe(true);
      expect(page.source.currentVersion).toBe(false);
      expect(page.assurance).toBe('not-independent-verification-or-current-PASS');
      return JSON.parse(page.content) as ReturnType<typeof proposal> & {
        review?: unknown;
        reviewResponse?: unknown;
      };
    });
    expect(originals.map((item) => item.kind)).toEqual([
      'candidate',
      'review',
      'candidate',
      'candidate',
    ]);
    expect(originals[1]!.review).toMatchObject({ findings: [{ id: 'unsupported-criticism' }] });
    expect(originals[2]!.reviewResponse).toMatchObject({
      responses: [{ id: 'unsupported-criticism', disposition: 'RETAIN' }],
    });
    expect(originals[0]!.frontier.unresolved).toContain(
      'Independent acceptance is still required.',
    );
    expect((await get(env)).state.candidate).toBeNull();
    expect((await get(env)).view.task.status).not.toBe('ACCEPTED');
  });

  it('walks UTF-8 pages and reassembles the exact full proposal rather than a public message excerpt', async () => {
    const env = await setup();
    await start(env);
    let issued = await next(env);
    const original = proposal('candidate', {
      message: '边界😀'.repeat(2100),
      frontier: {
        summary: 'FULL-FRONTIER-ONLY',
        nextSteps: ['retain exact byte ranges'],
        unresolved: ['No automatic PASS'],
      },
    });
    await release(env, issued);
    await settle(env, issued, original);
    await disable(env);
    await start(env, 20);
    issued = await next(env);
    const source = (await packet(env, issued)).stageHistory[0]!;
    let offset = 0,
      combined = '',
      pages = 0;
    while (true) {
      await requestRecall(env, issued, [request(source, offset, 4097)]);
      issued = await next(env);
      const page = (await packet(env, issued)).stageRecallPages[0]!;
      expect(page.content).not.toContain('\ufffd');
      expect(Buffer.byteLength(page.content)).toBeLessThanOrEqual(4097);
      expect(page.complete).toBe(false);
      combined += page.content;
      pages++;
      if (page.nextOffsetBytes === null) break;
      expect(page.nextOffsetBytes).toBeGreaterThan(offset);
      offset = page.nextOffsetBytes;
    }
    expect(pages).toBeGreaterThan(3);
    expect(combined).toBe(canonicalJson(original));
    expect(createHash('sha256').update(combined).digest('hex')).toBe(source.artifactHash);
    expect(JSON.parse(combined).frontier.summary).toBe('FULL-FRONTIER-ONLY');
  });

  it.each(['other-task', 'wrong-hash'])(
    'rejects %s references without turning a hash into authority',
    async (fault) => {
      const owner = await setup();
      await solve(owner);
      await disable(owner);
      await start(owner, 4);
      let issued = await next(owner);
      const stage = (await packet(owner, issued)).stageHistory[0]!;
      const env = fault === 'other-task' ? await setup() : owner;
      if (env !== owner) {
        await start(env, 4);
        issued = await next(env);
      }
      await requestRecall(env, issued, [
        {
          ...request(stage),
          ...(fault === 'wrong-hash' ? { expectedArtifactHash: 'f'.repeat(64) } : {}),
        },
      ]);
      expect((await get(env)).view.task.stopReason).toBe('CONTEXT_REFERENCE_INVALID');
      expect((await get(env)).state.candidate).toBeNull();
    },
  );

  it('refuses a UTF-8 continuation offset before any new model admission', async () => {
    const env = await setup();
    await start(env);
    let issued = await next(env);
    const body = proposal('candidate', { message: '中文😀' });
    await release(env, issued);
    await settle(env, issued, body);
    await disable(env);
    await start(env, 4);
    issued = await next(env);
    const stage = (await packet(env, issued)).stageHistory[0]!;
    const offset = Buffer.from(canonicalJson(body)).indexOf(Buffer.from('中')) + 1;
    await requestRecall(env, issued, [request(stage, offset)]);
    const before = await get(env);
    const rejected = await next(env);
    expect(rejected.turn).toBeNull();
    expect(rejected.view.task.stopReason).toBe('STAGE_RECALL_REFERENCE_INVALID');
    expect((await get(env)).view.budget.spent).toBe(before.view.budget.spent);
  });

  it('keeps historical metadata but blocks new content disclosure after authorization revocation', async () => {
    const env = await setup(1000, true);
    await solve(env);
    await disable(env);
    await start(env, 4);
    const authorized = await next(env),
      oldStage = (await packet(env, authorized)).stageHistory[0]!;
    await requestRecall(env, authorized, [request(oldStage)]);
    expect((await get(env)).state.recallStages).toHaveLength(1);
    let current = await get(env);
    await mutate(env.client, 'RevokeWorkspace', {
      taskId: env.taskId,
      expectedRevision: current.view.task.revision,
      workspaceId: current.workspace!.id,
      expectedAuthorizationVersion: current.view.task.authorizationVersion,
    });
    await start(env, 4);
    const issued = await next(env);
    const afterRevocation = await packet(env, issued),
      stage = afterRevocation.stageHistory[0]!;
    expect(afterRevocation.stageRecallPages).toEqual([]);
    expect(stage.recallEligibility).toBe('AUTHORIZATION_CHANGED');
    await requestRecall(env, issued, [request(stage)]);
    current = await get(env);
    expect(current.view.task.stopReason).toBe('CONTEXT_REFERENCE_INVALID');
  });

  it('refuses a valid revision whose pinned review original was corrupted after the recall request', async () => {
    const env = await setup();
    await complete(env);
    await disable(env);
    await start(env, 4);
    let issued = await next(env);
    const stages = (await packet(env, issued)).stageHistory;
    await requestRecall(env, issued, [request(stages[2]!)]);
    writeFileSync(
      new ArtifactStore(env.directory).pathFor(stages[1]!.artifactHash),
      'corrupt required review',
    );
    const before = await get(env),
      rejected = await next(env);
    expect(rejected.turn).toBeNull();
    expect(rejected.view.task.stopReason).toBe('STAGE_RECALL_ARTIFACT_INVALID');
    expect((await get(env)).view.budget.spent).toBe(before.view.budget.spent);
  });

  it.each(['proposal', 'receipt', 'config'])(
    'blocks missing or corrupt %s originals after recall was queued, while metadata and cancellation remain usable',
    async (fault) => {
      const env = await setup();
      await solve(env);
      const old = (await get(env)).collaboration!;
      await disable(env);
      await start(env, 5);
      let issued = await next(env);
      const stage = (await packet(env, issued)).stageHistory[0]!;
      await requestRecall(env, issued, [request(stage)]);
      const target =
        fault === 'proposal'
          ? stage.artifactHash
          : fault === 'receipt'
            ? stage.stageArtifactHash
            : old.configArtifactHash;
      const artifacts = new ArtifactStore(env.directory);
      if (fault === 'receipt') unlinkSync(artifacts.pathFor(target));
      else writeFileSync(artifacts.pathFor(target), 'corrupt historical original');
      const before = await get(env);
      const rejected = await next(env);
      expect(rejected.turn).toBeNull();
      expect(rejected.view.task.stopReason).toBe('STAGE_RECALL_ARTIFACT_INVALID');
      expect((await get(env)).view.budget.spent).toBe(before.view.budget.spent);
      const metadata = await env.client.request<UserCollaborationStagesPage>(
        'control.userCollaborationStages',
        { taskId: env.taskId },
      );
      expect(metadata.total).toBe(1);
      const current = await get(env);
      const cancelled = await env.client.command(
        command('task.cancel', {
          taskId: env.taskId,
          ownerEpoch: current.view.task.ownerEpoch,
          expectedRevision: current.view.task.revision,
        }),
      );
      expect(cancelled.task.status).toBe('CANCELLED');
    },
  );

  it('keeps requested pages mandatory and rejects source or range tampering in deterministic context projection', async () => {
    const env = await setup();
    await solve(env);
    await disable(env);
    await start(env, 4);
    let issued = await next(env);
    const stage = (await packet(env, issued)).stageHistory[0]!;
    await requestRecall(env, issued, [request(stage)]);
    issued = await next(env);
    const body = await packet(env, issued),
      page = body.stageRecallPages[0]!;
    const input = {
      taskId: env.taskId,
      turnId: 'test-turn',
      turnOrdinal: 99,
      mode: 'general' as const,
      inputVersion: issued.turn!.inputVersion,
      contractVersion: issued.turn!.contractVersion,
      root: body.rootAuthority,
      messages: [],
      stageHistory: body.stageHistory,
      stageRecallPages: [page],
    };
    const withoutPages = buildUserContext({ ...input, stageRecallPages: [] });
    expect(() =>
      buildUserContext({ ...input, maxBytes: withoutPages.manifest.byteLength + 10 }),
    ).toThrow('nothing was silently dropped');
    expect(() =>
      buildUserContext({
        ...input,
        stageRecallPages: [{ ...page, content: page.content + 'tampered' }],
      }),
    ).toThrow('Stage recall page');
    expect(() =>
      buildUserContext({ ...input, stageHistory: [{ ...stage, taskId: 'another-task' }] }),
    ).toThrow('Stage history scope');
    const rendered = buildUserContext(input);
    expect(rendered.manifest.stageSourceRefs[0]!.artifactHash).toBe(stage.artifactHash);
  });
});
