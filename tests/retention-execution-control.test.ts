import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { EXECUTION_ENVIRONMENT } from '../packages/contracts/src/execution.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import {
  eventRetentionPolicy,
  receiptRetentionPolicy,
  recordRetentionPolicy,
} from '../packages/kernel/src/artifact-retention-policy.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((f) => f.close()));
function projectFixture() {
  const f = branchFixture(2000);
  fixtures.push(f);
  const source = f.artifacts.put('console.log("offline input")'),
    createdAt = new Date().toISOString();
  const manifest = f.artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt,
      consistency: 'per-file-capture',
      entries: [{ path: 'main.js', artifactHash: source.hash, size: source.size }],
      totalBytes: source.size,
      excludedCount: 0,
      partial: false,
      exclusions: [],
    }),
  );
  const summary = f.engine.projectRegister({
    id: 'source-snapshot',
    label: 'Actual source',
    manifestHash: manifest.hash,
    createdAt,
    fileCount: 1,
    totalBytes: source.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  });
  f.engine.userBindProject({
    taskId: f.taskId,
    expectedRevision: f.engine.view(f.taskId).task.revision,
    snapshotId: summary.id,
  });
  return { ...f, source, summary };
}
describe('execution control event and receipt protocols', () => {
  it('closes actual project, permission, export and navigation return values persisted as control receipts', () => {
    const f = projectFixture(),
      navigation = new NavigationAuthority(f.store, f.artifacts, f.owner);
    const project = navigation.projectCreate({
      id: 'navigation-project',
      name: 'Source organization',
      roots: [],
      primaryRootId: null,
    });
    const changed = navigation.projectUpdate({
      projectId: project.id,
      expectedRevision: project.revision,
      name: 'Revised organization',
    });
    const conversation = navigation.conversationUpdate({
      taskId: f.taskId,
      expectedRevision: 1,
      pinned: true,
      projectId: project.id,
    });
    const root = f.current().root;
    const preset = navigation.presetSave({
      id: 'saved-preset',
      name: 'Frozen source inspection',
      mode: 'general',
      primary: {
        connectionId: root.modelBinding.connectionId,
        connectionRevision: root.modelBinding.connectionRevision,
        priceProfile: root.priceProfile,
        maxOutputTokens: root.maxOutputTokens,
      },
      budgetMicroUsd: 2000,
      maxSteps: 8,
      collaboration: { kind: 'SINGLE' },
    });
    const preferences = navigation.preferencesUpdate({
      expectedRevision: 1,
      defaultPresetId: preset.id,
    });
    const permission = f.engine.userSetPermission({
      taskId: f.taskId,
      expectedRevision: 0,
      mode: 'auto',
    });
    const exported = f.engine.recordArtifactExport({
      taskId: f.taskId,
      artifactHash: f.source.hash,
      fileName: 'copied.js',
      bytes: f.source.size,
    });
    for (const value of [
      project,
      changed,
      conversation,
      preset,
      preferences,
      permission,
      exported,
      f.summary,
    ]) {
      expect(receiptRetentionPolicy(value).blockers).toEqual([]);
      f.store.putReceipt(
        randomUUID(),
        createHash('sha256').update(canonicalJson(value)).digest('hex'),
        value,
      );
    }
    f.engine.userRevokeProject({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
      expectedAuthorizationVersion: f.engine.view(f.taskId).task.authorizationVersion,
    });
    const report = planArtifactRetention(f.store, f.artifacts);
    expect(report.status, JSON.stringify(report.blockers)).toBe('READY');
    expect(report.retained.map((file) => file.hash)).toContain(f.source.hash);
    expect(() =>
      receiptRetentionPolicy({ ...project, futureArtifactHash: f.source.hash }),
    ).toThrow();
    expect(() =>
      recordRetentionPolicy('user-project-grant', f.taskId, {
        ...f.store.getRecord<Record<string, unknown>>('user-project-grant', f.taskId),
        policyVersion: 'project-readonly-v99',
      }),
    ).toThrow();
  });
  it('retains an actual historical execution-claim receipt without treating its old PREPARING state as current authority', () => {
    const f = projectFixture();
    f.engine.userEnableWorkspace({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
    });
    f.engine.executionEnvironmentRegister({
      status: 'AVAILABLE',
      reasonCode: 'READY',
      reason: 'Explicit deterministic probe fixture',
      checkedAt: new Date().toISOString(),
      environment: EXECUTION_ENVIRONMENT,
      engineVersion: 'fixture',
      apiVersion: '1.51',
    });
    f.engine.userEnableExecution({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
      environmentId: EXECUTION_ENVIRONMENT.id,
      environmentRevision: 1,
    });
    f.engine.userSetPermission({ taskId: f.taskId, expectedRevision: 0, mode: 'auto' });
    f.start();
    f.settle(f.issue(), {
      ...proposal('tool'),
      tool: {
        name: 'workspace.run',
        arguments: {
          expectedRevisionHash: f.current().workspace!.revisionHash,
          argv: ['node', '--version'],
          timeoutMs: 30000,
        },
      },
    });
    const tool = f.release(),
      jobId = tool.descriptor!.executionJobId!;
    const claim = f.engine.executionClaim({
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
      jobId,
    });
    expect(claim.released).toBe(true);
    expect(claim.job.state).toBe('PREPARING');
    expect(receiptRetentionPolicy(claim).blockers).toEqual([]);
    expect(recordRetentionPolicy('execution-job', claim.job.id, claim.job).blockers).toContain(
      'UNSETTLED_EXECUTION_JOB:PREPARING',
    );
    expect(receiptRetentionPolicy(claim).edges.map((edge) => edge.hash)).toContain(
      claim.descriptor.inputArchiveHash,
    );
  });
  it('validates every added event envelope and follows its explicitly addressed originals', () => {
    const envelope = (detail: unknown) => ({
      revision: 1,
      contractVersion: 1,
      inputVersion: 1,
      ownerEpoch: 1,
      authorizationVersion: 1,
      detail,
    });
    const hash = 'a'.repeat(64),
      details: Record<string, unknown> = {
        ArtifactExported: { artifactHash: hash, fileName: 'result.txt', bytes: 4 },
        ChangeSetReverted: {
          revisionHash: hash,
          revertedRevisionHash: 'b'.repeat(64),
          files: 1,
          reason: '',
        },
        ClusterDisabled: { reason: 'Stop team', closedTask: true },
        ObjectToolSettled: { requestId: 'tool', resultArtifactHash: hash },
        ObjectTransformReleased: { requestId: 'tool', jobId: 'job' },
        UserPermissionChanged: { preset: 'auto', sandbox: 'danger-full-access', approval: 'auto' },
        UserProjectBound: { snapshotId: 'snapshot', manifestHash: hash },
        UserProjectRevoked: { snapshotId: 'snapshot', priorDisclosureCannotBeRecalled: true },
        WorkCoordinationRejected: { operationId: 'operation', reason: 'Missing condition' },
        WorkDeadlineReached: { pendingActionsPreserved: true },
      };
    for (const [type, detail] of Object.entries(details))
      expect(eventRetentionPolicy(type, envelope(detail)).blockers).toEqual([]);
    expect(eventRetentionPolicy('ReviewGateRemoved', {}).blockers).toEqual([]);
    expect(() =>
      eventRetentionPolicy('ObjectToolSettled', envelope({ requestId: 'tool' })),
    ).toThrow();
    expect(() => eventRetentionPolicy('ReviewGateRemoved', { futureArtifactHash: hash })).toThrow();
    expect(
      eventRetentionPolicy('ChangeSetReverted', envelope(details.ChangeSetReverted)).edges,
    ).toHaveLength(2);
  });
});
