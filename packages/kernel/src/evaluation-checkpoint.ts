import { resolve, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { canonicalJson, HoraeError, type Task, type Operation } from '../../contracts/src/index.js';
import { ArtifactStore, openStore, type Store } from '../../storage/src/index.js';
import type {
  UserTaskState,
  UserRunRecord,
  UserToolRequest,
} from '../../contracts/src/user-task.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import type { TaskMemoryEntry } from '../../contracts/src/context-runtime.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { checkpointMaterial } from './checkpoint-material.js';
import {
  EvaluationTreatmentSchema,
  type EvaluationTreatment,
} from '../../contracts/src/evaluation-research.js';

export interface MemoryCheckpoint {
  version?: 2 | 3;
  materialStateHash?: string;
  taskId: string;
  sourceDirectory: string;
  taskRevision: number;
  inputVersion: number;
  authorizationVersion: number;
  contractVersion: number;
  stateHash: string;
  operationIds: string[];
  toolIds: string[];
  jobIds: string[];
  memories: Array<{ id: string; version: string }>;
  eventCutoff: number;
}
export interface MemoryCheckpointClone {
  treatment?: EvaluationTreatment;
  treatmentHash?: string;
  cloneHash?: string;
  checkpointHash: string;
  policyHash: string;
  disabledMemoryIds: string[];
  prefix: MemoryCheckpoint;
}

function checkpointState(store: Store, taskId: string) {
  const task = store.getRecord<Task>('task', taskId),
    state = store.getRecord<UserTaskState>('user-state', taskId);
  const run = state?.runId ? store.getRecord<UserRunRecord>('user-run', state.runId) : null;
  const operations = store.recordsForTask<Operation>('operation', taskId);
  const tools = store.recordsForTask<UserToolRequest>('user-tool-request', taskId);
  const jobs = store.recordsForTask<ExecutionJob>('execution-job', taskId);
  if (
    task?.id !== taskId ||
    state?.taskId !== taskId ||
    run?.taskId !== taskId ||
    run.id !== state.runId ||
    !['PAUSED', 'STOPPED'].includes(run.state) ||
    ['ACCEPTED', 'CANCELLED'].includes(task.status) ||
    operations.some(
      (o) => o.actualCost === null || ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status),
    ) ||
    tools.some((t) => ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(t.state)) ||
    jobs.some((j) => j.state !== 'CLEANED')
  )
    throw new HoraeError(
      'EVAL_CHECKPOINT_UNSETTLED',
      'Checkpoint a paused or stopped task after all model, tool and execution work has settled',
    );
  const snapshot = {
    task,
    state,
    run,
    workspace: store.getRecord('user-workspace', taskId) ?? null,
    resources: store.getRecord('task-resources', taskId) ?? null,
    runtime: store.getRecord('task-runtime', taskId) ?? null,
    scopes: store.recordsForTask<{ taskId: string; id?: string }>('cluster-scope', taskId),
  };
  return { snapshot, operations, tools, jobs };
}

/** Freeze only a settled boundary. The actor serializes this call and the subsequent backup. */
export function captureMemoryCheckpoint(store: Store, artifacts: ArtifactStore, taskId: string) {
  const { snapshot, operations, tools, jobs } = checkpointState(store, taskId);
  const { task } = snapshot;
  const material = checkpointMaterial(store, taskId, snapshot.scopes, 3);
  const checkpoint: MemoryCheckpoint = {
    version: 3,
    materialStateHash: artifacts.put(canonicalJson(material)).hash,
    taskId,
    sourceDirectory: store.dataDir,
    taskRevision: task.revision,
    inputVersion: task.inputVersion,
    authorizationVersion: task.authorizationVersion,
    contractVersion: task.contractVersion,
    stateHash: artifacts.put(canonicalJson(snapshot)).hash,
    operationIds: operations.map((o) => o.id),
    toolIds: tools.map((t) => t.id),
    jobIds: jobs.map((j) => j.id),
    memories: store
      .recordsForTask<TaskMemoryEntry>('task-memory', taskId)
      .map((m) => ({ id: m.id, version: m.version })),
    eventCutoff: store.lastTaskEventSequence(taskId),
  };
  const hash = artifacts.put(canonicalJson(checkpoint)).hash;
  store.putRecord('memory-evaluation-checkpoint', hash, checkpoint);
  return { hash, checkpoint };
}

/** Call before opening a KernelClient on a completed isolated checkpoint backup. */
export function prepareMemoryCheckpointClone(
  dataDir: string,
  checkpointHash: string,
  policyHash: string,
  disabledMemoryIds: string[] = [],
  treatmentInput?: EvaluationTreatment,
) {
  return prepareCheckpoint(
    dataDir,
    checkpointHash,
    policyHash,
    disabledMemoryIds,
    treatmentInput,
    false,
  );
}
/** Original continuation is the third control; it keeps its native history while clones reset it. */
export function prepareMemoryCheckpointContinuation(
  dataDir: string,
  checkpointHash: string,
  policyHash: string,
) {
  return prepareCheckpoint(
    dataDir,
    checkpointHash,
    policyHash,
    [],
    {
      version: 1,
      arm: 'ORIGINAL',
      scope: { kind: 'ALL' },
      boundary: 'SETTLED_CHECKPOINT',
      reread: 'ALLOW_ORIGINAL',
      targets: [],
    },
    true,
  );
}
function prepareCheckpoint(
  dataDir: string,
  checkpointHash: string,
  policyHash: string,
  disabledMemoryIds: string[],
  treatmentInput: EvaluationTreatment | undefined,
  original: boolean,
) {
  const directory = resolve(dataDir);
  if (!original) JSON.parse(readFileSync(join(directory, 'backup-manifest.json'), 'utf8'));
  const store = openStore(directory);
  try {
    const artifacts = new ArtifactStore(directory);
    try {
      return store.transaction(() => {
        const checkpoint = store.getRecord<MemoryCheckpoint>(
          'memory-evaluation-checkpoint',
          checkpointHash,
        );
        if (
          !checkpoint ||
          (original
            ? resolve(checkpoint.sourceDirectory) !== directory
            : resolve(checkpoint.sourceDirectory) === directory) ||
          canonicalJson(checkpoint) !== artifacts.read(checkpointHash).toString('utf8')
        )
          throw new HoraeError(
            'EVAL_CHECKPOINT_CLONE_REQUIRED',
            'Use a separate completed backup of a captured checkpoint',
          );
        const { snapshot } = checkpointState(store, checkpoint.taskId);
        if (
          canonicalJson(snapshot) !== artifacts.read(checkpoint.stateHash).toString('utf8') ||
          store.lastTaskEventSequence(checkpoint.taskId) !== checkpoint.eventCutoff ||
          (checkpoint.materialStateHash &&
            canonicalJson(
              checkpointMaterial(
                store,
                checkpoint.taskId,
                snapshot.scopes,
                checkpoint.version ?? 2,
              ),
            ) !== artifacts.read(checkpoint.materialStateHash).toString('utf8'))
        )
          throw new HoraeError(
            'EVAL_CHECKPOINT_CHANGED',
            'The clone no longer matches its frozen checkpoint',
          );
        const treatment = EvaluationTreatmentSchema.parse(
          treatmentInput ?? {
            version: 1,
            arm: disabledMemoryIds.length ? 'TREATMENT' : 'NOOP',
            scope: { kind: 'ALL' },
            boundary: 'SETTLED_CHECKPOINT',
            reread: 'ALLOW_ORIGINAL',
            targets: disabledMemoryIds.map((id) => ({
              kind: 'MEMORY',
              id,
              version: checkpoint.memories.find((m) => m.id === id)?.version,
            })),
          },
        );
        validateTreatmentTargets(store, artifacts, checkpoint, treatment);
        const treatmentHash = artifacts.put(canonicalJson({ checkpointHash, treatment })).hash;
        const cloneHash = artifacts.put(
          canonicalJson({ checkpointHash, policyHash, treatmentHash }),
        ).hash;
        const policy = new HarnessPolicyAuthority(store, artifacts).get(policyHash);
        const runtime = store.getRecord<{ architecture: 'SINGLE' | 'ULTRA' }>(
          'task-runtime',
          checkpoint.taskId,
        );
        if (
          !runtime ||
          !policy.manifest.architectures.includes(runtime.architecture) ||
          disabledMemoryIds.some((id) => !checkpoint.memories.some((m) => m.id === id))
        )
          throw new HoraeError(
            'EVAL_INTERVENTION_INVALID',
            'Intervene only on recorded memory IDs with an architecture-compatible policy',
          );
        const { run } = snapshot;
        // A new authorization freezes the experimental policy; the source run and its policy stay intact.
        const clone: MemoryCheckpointClone = {
          treatment,
          treatmentHash,
          cloneHash,
          checkpointHash,
          policyHash,
          disabledMemoryIds: [...new Set(disabledMemoryIds)].sort(),
          prefix: checkpoint,
        };
        store.putRecord('user-run', run.id, {
          ...run,
          state: 'STOPPED',
          reason: 'EVALUATION_CHECKPOINT',
        });
        store.putRecord('task-policy-selection', checkpoint.taskId, {
          hash: policyHash,
          allowExperimental: true,
        });
        store.putRecord('memory-evaluation-clone', checkpoint.taskId, clone);
        releaseCheckpointOwner(store, original);
        return clone;
      });
    } finally {
      artifacts.close();
    }
  } finally {
    store.close();
  }
}
function validateTreatmentTargets(
  store: Store,
  artifacts: ArtifactStore,
  checkpoint: MemoryCheckpoint,
  treatment: EvaluationTreatment,
) {
  const scope = treatment.scope;
  if (
    (scope.kind === 'WORKER' || scope.kind === 'HANDOFF') &&
    store.getRecord<{ taskId: string }>('cluster-scope', scope.scopeId)?.taskId !==
      checkpoint.taskId
  )
    throw new HoraeError('EVAL_INTERVENTION_INVALID', 'Use an existing scope in the captured task');
  if (scope.kind === 'HANDOFF') {
    const message = store.getRecord<{ taskId: string; to: string }>(
      'cluster-message',
      scope.handoffId,
    );
    if (
      message?.taskId !== checkpoint.taskId ||
      message.to !== scope.scopeId ||
      treatment.targets.some((t) => t.kind !== 'HANDOFF' || t.id !== scope.handoffId)
    )
      throw new HoraeError(
        'EVAL_INTERVENTION_INVALID',
        'Handoff treatment must address the captured message and its recipient',
      );
  }
  for (const target of treatment.targets) {
    const record =
      target.kind === 'MEMORY'
        ? store.getRecord<TaskMemoryEntry>('task-memory', target.id)
        : target.kind === 'EXPERIENCE'
          ? (store.getRecord<{ version: string }>('project-memory', target.id) ??
            store.getRecord<{ version: string }>('personal-memory', target.id))
          : target.kind === 'SOURCE'
            ? store.getRecord<{ ref: { version: string } }>('runtime-object', target.id)
            : store.getRecord<{ artifactHash: string }>('cluster-message', target.id);
    const version =
      record &&
      ('version' in record
        ? record.version
        : 'ref' in record
          ? record.ref.version
          : record.artifactHash);
    if (
      !record ||
      version !== target.version ||
      ('taskId' in record && record.taskId !== checkpoint.taskId) ||
      (target.kind === 'MEMORY' &&
        scope.kind !== 'ALL' &&
        (record as TaskMemoryEntry).scopeId !== (scope.kind === 'ROOT' ? null : scope.scopeId))
    )
      throw new HoraeError(
        'EVAL_INTERVENTION_INVALID',
        'Target must match the captured version and scope',
      );
    if (
      target.kind === 'HANDOFF' &&
      scope.kind !== 'ALL' &&
      (record as { to?: string }).to !== (scope.kind === 'ROOT' ? 'root' : scope.scopeId)
    )
      throw new HoraeError(
        'EVAL_INTERVENTION_INVALID',
        'Handoff target belongs to a different recipient',
      );
    if (target.replacementHash) artifacts.read(target.replacementHash);
  }
}
function releaseCheckpointOwner(store: Store, original: boolean) {
  const owner =
    !original &&
    (store.db.prepare("SELECT json FROM metadata WHERE key='writer-owner'").get() as
      { json: string } | undefined);
  if (owner) {
    const lease = JSON.parse(owner.json);
    if (lease.ownerId) store.releaseOwner(lease.ownerId, lease.epoch);
  }
}
