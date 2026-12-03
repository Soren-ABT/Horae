import { randomUUID } from 'node:crypto';
import { branchFixture } from '../helpers/backend-branches.js';
import { canonicalJson, type ModelExecutionRecord } from '../../packages/contracts/src/index.js';
import type { WorkProposal } from '../../packages/contracts/src/user-task.js';
import { ModelResourceAuthority } from '../../packages/kernel/src/model-resources.js';
import { NavigationAuthority } from '../../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../../packages/kernel/src/approval-state.js';
import { createAndStartResourceTask } from '../../packages/kernel/src/task-resource-open.js';

/** Real source Engine scoped request; deterministic model facts, no external provider or UI. */
export function scopedRetentionFixture() {
  const f = branchFixture(),
    resources = new ModelResourceAuthority(f.store, f.artifacts),
    taskId = randomUUID();
  resources.saveApi(
    {
      version: 2,
      id: 'retention-api',
      revision: 1,
      label: 'Offline scoped retention',
      provider: 'openai',
      endpoint: 'https://offline.example/v1',
      credentialRef: randomUUID(),
      credentialGeneration: 1,
      quotaGroupId: 'retention-account',
      quota: { concurrency: 4 },
      enabled: true,
      deleted: false,
    },
    null,
  );
  resources.saveModel({
    id: 'retention-model',
    apiConnectionId: 'retention-api',
    model: 'offline',
    maxOutputTokens: 1000,
  });
  for (const role of ['COMMANDER', 'LARGE_EXECUTOR', 'REASONING'] as const)
    resources.savePool({
      role,
      expectedRevision: 0,
      members: [{ modelEntryId: 'retention-model' }],
      defaultModelEntryId: 'retention-model',
    });
  const opened = f.store.transaction(() =>
    createAndStartResourceTask(
      f.engine,
      new NavigationAuthority(f.store, f.artifacts, f.owner),
      {
        requestId: randomUUID(),
        taskId,
        goal: 'Retain the private scoped reasoning evidence.',
        strategy: 'ULTRA',
        autoReasoning: true,
      },
      new ApprovalAuthority(f.store, { task: (id) => f.engine.view(id).task }),
      resources,
    ),
  );
  const cluster = f.engine.userCluster({ taskId });
  f.engine.userClusterAction({
    id: randomUUID(),
    taskId,
    planId: cluster.plan!.id,
    ownerEpoch: f.engine.view(taskId).task.ownerEpoch,
    scopeId: 'root',
    scopeEpoch: cluster.plan!.revision,
    action: {
      kind: 'spawn',
      scopeId: 'retention-scope',
      roleId: 'large-executor',
      packet: {
        goal: 'Check one bounded premise.',
        criterionIds: ['human-delivery'],
        acceptance: ['Return explicit uncertainty.'],
        facts: ['Original private fact.'],
        obligations: [],
        artifactHashes: [],
      },
    },
  });
  const current = f.engine.userCluster({ taskId }),
    scope = current.scopes.find((value) => value.id === 'retention-scope')!;
  const issued = f.engine.clusterNext({
    id: randomUUID(),
    taskId,
    planId: current.plan!.id,
    ownerEpoch: f.engine.view(taskId).task.ownerEpoch,
    scopeId: scope.id,
    scopeEpoch: scope.epoch,
  });
  const packet = JSON.parse(
    issued
      .execution!.request.prompt.split('\nBEGIN_CLUSTER_PACKET\n')[1]!
      .split('\nEND_CLUSTER_PACKET')[0]!,
  );
  const finish = (execution: ModelExecutionRecord, proposal: WorkProposal) => {
    const credential = resources.credential(execution.config.id, execution.config.revision)!;
    f.engine.modelRelease({
      id: randomUUID(),
      taskId,
      ownerEpoch: f.engine.view(taskId).task.ownerEpoch,
      operationId: execution.operationId,
      credentialLease: {
        apiConnectionId: credential.apiConnectionId,
        credentialGeneration: credential.credentialGeneration,
        quotaGroupId: credential.quotaGroupId,
      },
    });
    const output = f.artifacts.put(canonicalJson(proposal)),
      stream = f.artifacts.put('Offline scoped retention model stream.');
    f.engine.modelResult(
      {
        id: randomUUID(),
        taskId,
        ownerEpoch: f.engine.view(taskId).task.ownerEpoch,
        operationId: execution.operationId,
        candidateArtifactHash: output.hash,
        streamArtifactHash: stream.hash,
      },
      {
        reason: 'complete',
        terminal: true,
        hasErrors: false,
        candidateArtifactHash: output.hash,
        responseArtifactHash: output.hash,
        streamArtifactHash: stream.hash,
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
  finish(issued.execution!, {
    version: 1,
    kind: 'request_reasoning',
    message: 'Check the premise.',
    frontier: { summary: 'Need a bounded advisory.', nextSteps: [], unresolved: ['premise'] },
    requestReasoning: {
      question: 'Does the premise suffice?',
      reason: 'One local check.',
      premiseVersion: packet.reasoningRequest.consumer.premiseVersion,
    },
  });
  f.engine.clusterObserve({ taskId, operationId: issued.execution!.operationId });
  const next = () =>
    f.engine.userNextTurn({
      id: randomUUID(),
      taskId,
      ownerEpoch: f.engine.view(taskId).task.ownerEpoch,
      runId: opened.runId,
    });
  return {
    ...f,
    taskId,
    finish,
    next,
    close: () => {
      f.artifacts.close();
      f.close();
    },
  };
}
