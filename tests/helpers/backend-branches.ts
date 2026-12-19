import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Engine } from '../../packages/kernel/src/engine.js';
import { openStore, ArtifactStore } from '../../packages/storage/src/index.js';
import { canonicalJson } from '../../packages/contracts/src/index.js';
import type { DomainMode } from '../../packages/contracts/src/modes.js';
import { estimateReservation } from '../../packages/providers/src/billing.js';
import type { UserNextTurnResult, WorkProposal } from '../../packages/contracts/src/user-task.js';

export function branchFixture(
  budget = 500,
  native = false,
  mode: DomainMode = 'general',
  goal = 'Inspect the supplied source.',
) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-backend-branches-'));
  const store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    ownerId = randomUUID();
  const owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) };
  const engine = new Engine(store, artifacts, owner);
  store.putRecord('connection', 'model', {
    id: 'model',
    revision: 1,
    label: 'Offline branch fixture',
    provider: 'openai',
    model: 'offline-model',
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const rate = { numerator: 0, denominator: 1 };
  const input = {
    mode,
    goal,
    connectionId: 'model',
    connectionRevision: 1,
    budgetMicroUsd: budget,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'price',
      revision: 1,
      provider: 'openai',
      model: 'offline-model',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: native ? 'native-client-tools-v1' : 'text-single-standard-no-tools-v1',
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 100,
      provenance: { kind: 'user-configured', reference: 'Offline fixed-price fixture' },
    },
  };
  const taskId = randomUUID();
  engine.userCreate(taskId, input);
  const current = (id = taskId) => engine.userGet({ taskId: id })!;
  const start = (id = taskId, maxSteps = 8) =>
    engine.userStart({ taskId: id, expectedRevision: engine.view(id).task.revision, maxSteps });
  const issue = (id = taskId) =>
    engine.userNextTurn({
      id: randomUUID(),
      taskId: id,
      ownerEpoch: engine.view(id).task.ownerEpoch,
      runId: current(id).run!.id,
    });
  const settle = (
    issued: UserNextTurnResult,
    proposal: WorkProposal,
    reason: 'complete' | 'truncated' = 'complete',
  ) => {
    const execution = issued.execution!,
      id = execution.taskId;
    engine.modelRelease({
      id: randomUUID(),
      taskId: id,
      ownerEpoch: engine.view(id).task.ownerEpoch,
      operationId: execution.operationId,
    });
    return finish(issued, proposal, reason);
  };
  const finish = (
    issued: UserNextTurnResult,
    proposal: WorkProposal,
    reason: 'complete' | 'truncated' = 'complete',
  ) => {
    const execution = issued.execution!,
      id = execution.taskId;
    const candidate = artifacts.put(canonicalJson(proposal)),
      stream = artifacts.put('Offline fixture evidence');
    return engine.modelResult(
      {
        id: randomUUID(),
        taskId: id,
        ownerEpoch: engine.view(id).task.ownerEpoch,
        operationId: execution.operationId,
        streamArtifactHash: stream.hash,
        candidateArtifactHash: candidate.hash,
      },
      {
        reason,
        terminal: true,
        hasErrors: false,
        candidateArtifactHash: candidate.hash,
        responseArtifactHash: candidate.hash,
        streamArtifactHash: stream.hash,
        billing: {
          status: 'KNOWN',
          costMicroUsd: 10,
          source: 'reported-usage-price-estimate',
          profileHash: estimateReservation(execution.priceProfile).profileHash,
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
  };
  const release = (id = taskId) =>
    engine.userToolNext({
      id: randomUUID(),
      taskId: id,
      ownerEpoch: engine.view(id).task.ownerEpoch,
    });
  const cancel = (id = taskId) => {
    const v = engine.view(id);
    return engine.command({
      id: randomUUID(),
      protocolVersion: 1,
      type: 'task.cancel',
      payload: { taskId: id, expectedRevision: v.task.revision, ownerEpoch: v.task.ownerEpoch },
    });
  };
  const close = () => {
    store.close();
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-backend-branches-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return {
    engine,
    store,
    artifacts,
    directory,
    taskId,
    input,
    current,
    start,
    issue,
    settle,
    finish,
    release,
    cancel,
    close,
    owner,
  };
}
export function proposal(
  kind: WorkProposal['kind'] = 'candidate',
  message = 'Observed source facts',
): WorkProposal {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
  };
}
export function delegate(budgetLimit = 100): WorkProposal {
  return {
    ...proposal('tool', 'Delegate one read-only inspection.'),
    tool: {
      name: 'agent.delegate',
      arguments: {
        goal: 'Read supplied facts and report uncertainty.',
        budgetLimit,
        maxSteps: 2,
        timeoutMs: 120000,
      },
    },
  };
}
export function addBranchProject(
  e: ReturnType<typeof branchFixture>,
  extraFiles: Record<string, string | Buffer> = {},
) {
  const entries = Object.entries({
    'facts.txt': 'source-token: read-only project content\n',
    ...extraFiles,
  })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, text]) => {
      const artifact = e.artifacts.put(text);
      return { path, artifactHash: artifact.hash, size: artifact.size };
    });
  const totalBytes = entries.reduce((total, entry) => total + entry.size, 0);
  const createdAt = new Date().toISOString();
  const manifest = e.artifacts.put(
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
  e.engine.projectRegister({
    id: 'source',
    label: 'Read-only source',
    manifestHash: manifest.hash,
    createdAt,
    fileCount: entries.length,
    totalBytes,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  });
  e.engine.userBindProject({
    taskId: e.taskId,
    expectedRevision: e.engine.view(e.taskId).task.revision,
    snapshotId: 'source',
  });
}
