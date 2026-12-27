import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelClient, command, type TaskView } from '../dist/packages/kernel/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { buildInstructionTemplate } from '../packages/kernel/src/root-instructions.js';
import type {
  UserTaskView,
  UserNextTurnResult,
  UserCollaborationStagesPage,
} from '../packages/contracts/src/user-task.js';
import { ArtifactStore, StreamSpool } from '../packages/storage/src/index.js';
import { executeReleasedProjectTool } from '../packages/kernel/src/project-runner.js';
import type { UserToolNextResult } from '../packages/contracts/src/user-task.js';
import { loadWorkspaceRevision } from '../packages/workspaces/src/index.js';
import { loadProjectManifest } from '../packages/projects/src/index.js';
import type { StageHistoryEntry, StageRecallPage } from '../packages/kernel/src/stage-recall.js';

it('preserves public continuation and distinguishes requested edits only in editable coding turns', () => {
  const input = { mode: 'coding', tools: ['workspace.edit'], toolRecovery: 'answer' } as const;
  const recovery = (opts: Parameters<typeof buildInstructionTemplate>[0]) =>
    buildInstructionTemplate(opts)
      .text.split('\n')
      .find((line) => line.startsWith('ANSWER_CONTINUATION:'));
  const normal = recovery({ ...input, mode: 'general' });
  expect(normal).toContain('Resume from its exact end');
  for (const change of [
    { tools: [] },
    { tools: ['workspace.read'] },
    { ongoingDiscussion: true },
    { ultraCommander: true },
  ])
    expect(recovery({ ...input, ...change })).toBe(normal);
  expect(recovery({ ...input, reasoning: true })).toBeUndefined();
  expect(recovery({ ...input, toolRecovery: 'write' })).toBeUndefined();
  const active = recovery(input)!;
  expect(active).toContain('continuationPoint.publicTail');
  expect(active).toContain('grants no permission');
  expect(active).toContain('Only for unfinished edits explicitly requested by the user');
  expect(active).toContain('Otherwise resume at the exact end');
  expect(Buffer.byteLength(active)).toBeLessThanOrEqual(Buffer.byteLength(normal!));
  const coding = {
    mode: 'coding',
    tools: ['workspace.edit', 'workspace.read', 'workspace.run'],
    repository: true,
  } as const;
  const shared = buildInstructionTemplate(coding);
  const withRecovery = buildInstructionTemplate({ ...coding, toolRecovery: 'answer' });
  expect(withRecovery.text).toBe(shared.text + '\n' + active);
  expect(withRecovery.modules.slice(0, -1)).toEqual(shared.modules);
  expect(withRecovery.modules.at(-1)?.id).toBe('answer-continuation');
  expect(withRecovery.templateHash).not.toEqual(shared.templateHash);
});

const directories: string[] = [],
  clients: KernelClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-root-instructions-kernel-')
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
async function setup(budget = 1000, workspace = false) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-root-instructions-kernel-'));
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
    const rootGuide = await client.putArtifact(
      'ROOT GUIDANCE: preserve explicit user root obligations.',
    );
    const childGuide = await client.putArtifact(
      'CHILD GUIDANCE: preserve the specialized src invariant before editing.',
    );
    const entries = [
      { path: 'AGENTS.md', artifactHash: rootGuide.hash, size: rootGuide.size },
      { path: 'src/AGENTS.md', artifactHash: childGuide.hash, size: childGuide.size },
      { path: 'src/main.ts', artifactHash: file.hash, size: file.size },
    ];
    const totalBytes = entries.reduce((sum, item) => sum + item.size, 0);
    const manifest = await client.putArtifact(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt,
        consistency: 'per-file-capture',
        entries,
        totalBytes,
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
      fileCount: 3,
      totalBytes,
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

describe('scoped project instructions before a real workspace edit', () => {
  it('withholds the first child edit, injects complete scoped guidance, then executes only a newly proposed edit', async () => {
    const env = await setup(1000, true);
    await start(env, 5);
    let issued = await next(env),
      current = await get(env);
    const initial = new ArtifactStore(env.directory)
      .read(issued.turn!.contextArtifactHash)
      .toString('utf8');
    expect(initial).toContain('ROOT GUIDANCE');
    expect(initial).not.toContain('CHILD GUIDANCE');
    const head = current.workspace!.revisionHash;
    const tool = {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: head,
        edits: [
          {
            op: 'replace',
            path: 'src/main.ts',
            expectedHash: env.file.hash,
            oldText: 'preserved = 1',
            newText: 'preserved = 2',
          },
        ],
      },
    };
    await release(env, issued);
    await settle(env, issued, proposal('tool', { tool }));
    current = await get(env);
    const gated = await env.client.request<UserToolNextResult>('user.toolNext', {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: current.view.task.ownerEpoch,
    });
    expect(gated.released).toBe(false);
    expect(gated.request!.reason).toBe('PROJECT_INSTRUCTIONS_REQUIRED');
    expect(gated.request!.state).toBe('FAILED');
    current = await get(env);
    expect(current.workspace!.revisionHash).toBe(head);
    expect(current.workspace!.writtenBytesReserved).toBe(0);
    issued = await next(env);
    const context = JSON.parse(
      new ArtifactStore(env.directory).read(issued.turn!.contextArtifactHash).toString('utf8'),
    );
    const body = JSON.parse(
      context.prompt.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET\n')[0],
    );
    expect(body.projectInstructions.map((item: { path: string }) => item.path)).toEqual([
      'AGENTS.md',
      'src/AGENTS.md',
    ]);
    expect(body.projectInstructions[1].content).toBe(
      'CHILD GUIDANCE: preserve the specialized src invariant before editing.',
    );
    expect(body.projectToolObservations[0].content).toContain('PROJECT_INSTRUCTIONS_REQUIRED');
    expect(context.manifest.instructions.projectSources[1]).toMatchObject({
      path: 'src/AGENTS.md',
      loaded: true,
      revisionHash: head,
    });
    await release(env, issued);
    await settle(
      env,
      issued,
      proposal('tool', {
        tool,
        message: 'Reconsidered the edit against the newly loaded complete child guidance.',
      }),
    );
    current = await get(env);
    const allowed = await env.client.request<UserToolNextResult>('user.toolNext', {
      id: randomUUID(),
      taskId: env.taskId,
      ownerEpoch: current.view.task.ownerEpoch,
    });
    expect(allowed.released).toBe(true);
    await executeReleasedProjectTool(env.client, env.directory, allowed);
    current = await get(env);
    expect(current.workspace!.revisionHash).not.toBe(head);
    const revision = loadWorkspaceRevision(env.directory, current.workspace!.revisionHash),
      manifest = loadProjectManifest(env.directory, revision.project);
    expect(manifest.entries.find((entry) => entry.path === 'src/main.ts')!.artifactHash).toBe(
      createHash('sha256').update('export const preserved = 2;\n').digest('hex'),
    );
    expect(current.state.candidate).toBeNull();
    expect(current.view.task.status).not.toBe('ACCEPTED');
  });
});
