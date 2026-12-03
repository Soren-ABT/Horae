import { randomUUID } from 'node:crypto';
import { branchFixture } from './backend-branches.js';
import { ModelResourceAuthority } from '../../packages/kernel/src/model-resources.js';
import { createAndStartResourceTask } from '../../packages/kernel/src/task-resource-open.js';
import { NavigationAuthority } from '../../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../../packages/kernel/src/approval-state.js';
import { canonicalJson, type ModelExecutionRecord } from '../../packages/contracts/src/index.js';

export function retentionContextFixture() {
  const f = branchFixture(2000),
    resources = new ModelResourceAuthority(f.store, f.artifacts);
  resources.saveApi(
    {
      version: 2,
      id: 'retention-api',
      revision: 1,
      label: 'Offline retention',
      provider: 'openai',
      endpoint: 'https://offline.invalid/v1',
      credentialRef: randomUUID(),
      credentialGeneration: 1,
      quotaGroupId: 'offline',
      quota: { concurrency: 4 },
      enabled: true,
      deleted: false,
    },
    null,
  );
  for (const [id, role] of [
    ['executor', 'LARGE_EXECUTOR'],
    ['manager', 'CONTEXT'],
    ['embedding', 'EMBEDDING'],
  ] as const) {
    resources.saveModel({
      id,
      apiConnectionId: 'retention-api',
      model: id,
      maxOutputTokens: 4096,
      capabilities: {
        contextTokens: 262144,
        structuredText: true,
        ...(id === 'embedding'
          ? { embedding: { dimensions: 2, version: 'test-v1', normalization: 'L2' as const } }
          : {}),
      },
    });
    resources.savePool({
      role,
      expectedRevision: 0,
      members: [{ modelEntryId: id }],
      defaultModelEntryId: id,
    });
  }
  resources.savePreferences({
    expectedRevision: resources.catalog().preferences.revision,
    contextManagement: true,
  });
  const taskId = randomUUID();
  const opened = f.store.transaction(() =>
    createAndStartResourceTask(
      f.engine,
      new NavigationAuthority(f.store, f.artifacts, f.owner),
      {
        requestId: randomUUID(),
        taskId,
        goal: 'Retain exact source evidence',
        strategy: 'SINGLE',
        autoReasoning: false,
      },
      new ApprovalAuthority(f.store, { task: (id) => f.engine.view(id).task }),
      resources,
    ),
  );
  const task = () => f.engine.view(taskId).task;
  const next = () =>
    f.engine.userNextTurn({
      id: randomUUID(),
      taskId,
      runId: f.engine.userGet({ taskId })!.run!.id,
      ownerEpoch: task().ownerEpoch,
    });
  const finish = (execution: ModelExecutionRecord, reply: unknown) => {
    const lease = resources.credential(execution.config.id, execution.config.revision)!;
    f.engine.modelRelease({
      id: randomUUID(),
      taskId,
      ownerEpoch: task().ownerEpoch,
      operationId: execution.operationId,
      credentialLease: {
        apiConnectionId: lease.apiConnectionId,
        credentialGeneration: lease.credentialGeneration,
        quotaGroupId: lease.quotaGroupId,
      },
    });
    const candidate = f.artifacts.put(canonicalJson(reply)),
      stream = f.artifacts.put('Deterministic context fixture stream');
    return f.engine.modelResult(
      {
        id: randomUUID(),
        taskId,
        ownerEpoch: task().ownerEpoch,
        operationId: execution.operationId,
        streamArtifactHash: stream.hash,
        candidateArtifactHash: candidate.hash,
      },
      {
        terminal: true,
        reason: 'complete',
        hasErrors: false,
        streamArtifactHash: stream.hash,
        candidateArtifactHash: candidate.hash,
        responseArtifactHash: candidate.hash,
        billing: {
          status: 'UNPRICED',
          costMicroUsd: null,
          unit: 'modelCalls',
          reason: 'PRICE_NOT_CONFIGURED',
          profileHash: execution.priceProfileHash,
        },
      },
    );
  };
  return { ...f, taskId, resources, task, next, finish };
}
