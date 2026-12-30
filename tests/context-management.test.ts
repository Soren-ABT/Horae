import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { createAndStartResourceTask } from '../packages/kernel/src/task-resource-open.js';
import { ContextManagementAuthority } from '../packages/kernel/src/context-management.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import { canonicalJson, type ModelExecutionRecord } from '../packages/contracts/src/index.js';
import type { ContextJob } from '../packages/contracts/src/context-management.js';
import { BASELINE_POLICY } from '../packages/contracts/src/runtime-learning.js';
import { clusterScopeRunnable } from '../packages/kernel/src/cluster-runner.js';
import { ScopeHistoryAuthority } from '../packages/kernel/src/scope-history.js';
import {
  readContextRange,
  contextQuestion,
  contextTrigger,
} from '../packages/kernel/src/context-candidates.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { NativeSessionAuthority } from '../packages/kernel/src/native-session.js';
import type { RealModelBinding } from '../packages/contracts/src/model-execution.js';
import { createPdfKnowledgeGeneration } from '../packages/knowledge/src/pdf-generation.js';
import { getPdfProcessProfile } from '../packages/documents/src/profile.js';
import type { ReadingPlan } from '../packages/contracts/src/reading-plan.js';
import { ContextRetrievalAuthority } from '../packages/kernel/src/context-retrieval.js';
import { ReadingPlanAuthority } from '../packages/kernel/src/reading-plan.js';
import { ContextManagementState } from '../packages/kernel/src/context-management-state.js';
import { MemoryMaintenanceAuthority } from '../packages/kernel/src/memory-maintenance.js';
import { ManagerReplySchema } from '../packages/contracts/src/context-management.js';
import { TaskMemoryAuthority } from '../packages/kernel/src/context-runtime.js';
import { MemoryQueryAuthority } from '../packages/kernel/src/memory-query.js';
import { EvaluationTrialAuthority } from '../packages/kernel/src/evaluation-trials.js';
import { evaluationBuild } from '../packages/kernel/src/evaluation-protocol.js';
import { RuntimeEvaluationAuthority } from '../packages/kernel/src/runtime-evaluation.js';
import {
  captureMemoryCheckpoint,
  prepareMemoryCheckpointClone,
  prepareMemoryCheckpointContinuation,
} from '../packages/kernel/src/evaluation-checkpoint.js';
import {
  interveneContext,
  scopeTreatment,
} from '../packages/kernel/src/evaluation-intervention.js';
import { ProcedureAuthority } from '../packages/kernel/src/procedure-state.js';
import { projectTestProcedure } from '../packages/kernel/src/procedure-templates.js';
import { statisticsProcedure } from '../packages/kernel/src/procedure-templates.js';
import { ObjectAuthority } from '../packages/kernel/src/object-state.js';
import { EXECUTION_ENVIRONMENT } from '../packages/contracts/src/execution.js';
import { MemoryPolicyEvolutionAuthority } from '../packages/kernel/src/memory-policy-evolution.js';
import { ToolSurfaceAuthority } from '../packages/kernel/src/tool-surface.js';
import { ContextInspectionAuthority } from '../packages/kernel/src/context-inspection.js';
import { executionRoleFacts } from '../packages/kernel/src/role-calibration.js';
import { contextParts } from '../packages/kernel/src/context-candidates.js';
import { userToolContextSchema } from '../packages/kernel/src/user-context.js';
import { buildNativeConversation } from '../packages/providers/src/native-conversation.js';
import { CandidateAuthority } from '../packages/kernel/src/candidate-state.js';
import { interventionReport } from '../packages/kernel/src/evaluation-diagnostics.js';

const envs: Array<{ store: Store; dir: string }> = [];
afterEach(() => {
  for (const { store, dir } of envs.splice(0)) {
    store.close();
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('horae-context-manager-')
    )
      throw Error('CLEANUP_PATH');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
function setup(
  strategy: 'SINGLE' | 'ULTRA' = 'SINGLE',
  enabled = true,
  auxiliary = false,
  mode?: 'research' | 'general',
) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-context-manager-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  envs.push({ store, dir });
  const ownerId = randomUUID(),
    owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) };
  const engine = new Engine(store, artifacts, owner),
    resources = new ModelResourceAuthority(store, artifacts);
  resources.saveApi(
    {
      version: 2,
      id: 'api',
      revision: 1,
      label: 'Fixture',
      provider: 'openai',
      endpoint: 'https://offline.invalid/v1',
      credentialRef: randomUUID(),
      credentialGeneration: 1,
      quotaGroupId: 'fixture',
      quota: { concurrency: 4 },
      enabled: true,
      deleted: false,
    },
    null,
  );
  resources.saveModel({
    id: 'executor',
    apiConnectionId: 'api',
    model: 'executor',
    maxOutputTokens: 1000,
  });
  resources.saveModel({
    id: 'manager',
    apiConnectionId: 'api',
    model: 'manager',
    maxOutputTokens: 4096,
    capabilities: { contextTokens: 262144, structuredText: true, nativeTools: true },
  });
  for (const role of ['LARGE_EXECUTOR', 'COMMANDER', 'CONTEXT'] as const) {
    const modelEntryId = role === 'CONTEXT' ? 'manager' : 'executor';
    resources.savePool({
      role,
      expectedRevision: 0,
      members: [{ modelEntryId }],
      defaultModelEntryId: modelEntryId,
    });
  }
  resources.savePreferences({ expectedRevision: 0, contextManagement: enabled });
  if (auxiliary) {
    for (const role of ['EMBEDDING', 'VISION'] as const) {
      const id = role.toLowerCase();
      resources.saveModel({
        id,
        apiConnectionId: 'api',
        model: id,
        maxOutputTokens: 8192,
        capabilities: {
          contextTokens: 262144,
          structuredText: true,
          ...(role === 'EMBEDDING'
            ? { embedding: { dimensions: 2, version: 'fixture-v1', normalization: 'L2' as const } }
            : { vision: true }),
        },
      });
      resources.savePool({
        role,
        expectedRevision: 0,
        members: [{ modelEntryId: id }],
        defaultModelEntryId: id,
      });
    }
  }
  const taskId = randomUUID();
  const result = store.transaction(() =>
    createAndStartResourceTask(
      engine,
      new NavigationAuthority(store, artifacts, owner),
      {
        requestId: randomUUID(),
        taskId,
        goal: 'Preserve user obligations and deliver a checked result',
        strategy,
        ...(mode ? { mode } : {}),
        autoReasoning: false,
      },
      new ApprovalAuthority(store, { task: (id) => engine.view(id).task }),
      resources,
    ),
  );
  const manager = new ContextManagementAuthority(store, artifacts);
  const task = () => engine.view(taskId).task;
  const runId = store.getRecord<any>('user-state', taskId).runId as string;
  const nextRoot = () =>
    engine.userNextTurn({ id: randomUUID(), taskId, runId, ownerEpoch: task().ownerEpoch });
  const nextManager = (jobId: string) =>
    engine.contextNext({ taskId, jobId, ownerEpoch: task().ownerEpoch });
  return {
    dir,
    store,
    artifacts,
    resources,
    engine,
    taskId,
    task,
    runId,
    result,
    manager,
    nextRoot,
    nextManager,
  };
}
type Env = ReturnType<typeof setup>;
function batch2Policy(e: Env, patch: Record<string, unknown> = {}) {
  e.engine.userMemoryControl({
    taskId: e.taskId,
    expectedRevision: e.task().revision,
    action: { kind: 'CREATE_V6_POLICY' },
  });
  const policies = new HarnessPolicyAuthority(e.store, e.artifacts);
  const base = policies.list().find((p) => p.manifest.version === 6)!.manifest as any;
  const policy = policies.publish({
    ...base,
    manager: {
      ...base.manager,
      enabled: e.resources.snapshot(e.taskId)!.preferences.contextManagement,
    },
    delegation: { ...base.delegation, workPlans: false },
    ...patch,
  });
  // Trusted fixture installs its recipe before any solver request is issued.
  const runId = e.store.getRecord<any>('user-state', e.taskId).runId;
  const binding = e.store.getRecord<any>('runtime-run-policy', runId);
  e.store.putRecord('runtime-run-policy', runId, { ...binding, policyHash: policy.hash });
  return policy;
}
function batch2Worker(e: Env, scopeId: string) {
  const plan = e.engine.userCluster({ taskId: e.taskId }).plan!;
  const spawned = e.engine.userClusterAction({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: e.task().ownerEpoch,
    planId: plan.id,
    scopeId: 'root',
    scopeEpoch: plan.revision,
    action: {
      kind: 'spawn',
      scopeId,
      roleId: 'large-executor',
      dependencies: [],
      packet: {
        goal: 'Inspect supplied source evidence',
        criterionIds: ['human-delivery'],
        acceptance: ['Check exact source'],
        obligations: ['Preserve units'],
        facts: [],
        artifactHashes: [],
      },
    },
  });
  const scope = spawned.scopes.find((s) => s.id === scopeId)!;
  return {
    scope,
    next: () =>
      e.engine.clusterNext({
        id: randomUUID(),
        taskId: e.taskId,
        planId: plan.id,
        ownerEpoch: e.task().ownerEpoch,
        scopeId,
        scopeEpoch: scope.epoch,
      }),
  };
}
function memoryNote(e: Env, key = 'memory') {
  const source = e.artifacts.put('Original evidence for ' + key).hash;
  e.store.putRecord('runtime-context-view', key, {
    id: 'view-' + key,
    taskId: e.taskId,
    scopeId: null,
    operationId: key,
    inputVersion: e.task().inputVersion,
    contractVersion: e.task().contractVersion,
    authorizationVersion: e.task().authorizationVersion,
    sources: [
      {
        id: key,
        kind: 'message',
        artifactHash: source,
        contentHash: source,
        offsetBytes: 0,
        lengthBytes: e.artifacts.read(source).length,
        exposure: 'CONTENT',
      },
    ],
  });
  new TaskMemoryAuthority(e.store, e.artifacts).apply(e.task(), null, key, [
    {
      key,
      content: 'Original memory ' + key,
      kind: 'FACT',
      sources: [{ id: key, artifactHash: source }],
      expectedVersion: null,
      disposition: 'REMEMBER',
    },
  ]);
  return e.store
    .listRecords<import('../packages/contracts/src/context-runtime.js').TaskMemoryEntry>(
      'task-memory',
    )
    .find((m) => m.key === key)!;
}

describe('memory maintenance and semantic integration', () => {
  it('keeps a resumed management job bound to its issued operation and execution', () => {
    const e = setup();
    const { job, execution } = e.nextManager(e.nextRoot().contextJobId!);
    const operationId = execution!.operationId;
    const other = { ...job, id: 'other-job', consumer: { ...job.consumer, taskId: 'other-task' } };
    e.store.putRecord('context-job', other.id, other);
    e.store.putRecord('model-execution', operationId, {
      ...execution!,
      taskId: other.consumer.taskId,
      contextJobId: other.id,
    });
    const input = { taskId: e.taskId, ownerEpoch: e.task().ownerEpoch, jobId: job.id };
    e.engine.contextObserve(input);
    expect.soft(e.store.getRecord('context-job', other.id)).toEqual(other);
    const resumed = e.nextManager(job.id);
    expect.soft(resumed.execution).toBeNull();
    expect
      .soft(resumed.job)
      .toMatchObject({ state: 'RECOVERY_REQUIRED', reason: 'CONTEXT_OPERATION_MISMATCH' });
    expect(e.store.getRecord('model-execution', operationId)).toMatchObject({
      taskId: other.consumer.taskId,
    });
  });

  it('rejects a stored management job whose identifier differs from its storage key', () => {
    const e = setup();
    const original = e.manager.get(e.nextRoot().contextJobId!);
    e.store.putRecord('context-job', 'alias', original);
    expect(() =>
      e.engine.contextFail({
        taskId: e.taskId,
        ownerEpoch: e.task().ownerEpoch,
        jobId: 'alias',
        reason: 'CANCELLED',
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONTEXT_JOB_NOT_FOUND' }));
    expect(e.manager.get(original.id)).toEqual(original);
  });

  it('recovers the active reading consumer from its own queue without replacing the issued model call', () => {
    const e = setup();
    const { job, execution } = e.nextManager(e.nextRoot().contextJobId!);
    const key = `${e.taskId}:${e.runId}:root:${job.consumer.scopeEpoch}`;
    const state = e.store.getRecord<
      import('../packages/kernel/src/context-management-state.js').ConsumerState
    >('context-consumer', key)!;
    const other = {
      ...job,
      id: 'other-scope-job',
      consumer: { ...job.consumer, scopeId: 'separate-scope' },
    };
    e.store.putRecord('context-job', other.id, other);
    e.store.appendEvent({
      taskId: e.taskId,
      type: 'ContextManagementQueued',
      payload: { jobId: other.id, consumer: other.consumer },
    });
    for (const invalid of [other.id, 'missing-job', null]) {
      if (!invalid) e.store.deleteRecord('context-consumer', key);
      else
        e.store.putRecord('context-consumer', key, {
          ...state,
          jobId: invalid,
          publicationJobId: invalid,
        });
      const next = e.nextRoot();
      expect(next.contextJobId).toBe(job.id);
      expect(e.manager.get(job.id)).toEqual(job);
      expect(e.manager.get(other.id)).toEqual(other);
      const repaired = e.store.getRecord<typeof state>('context-consumer', key)!;
      expect(repaired.jobId).toBe(job.id);
      expect(repaired.publicationJobId).toBeUndefined();
    }
    expect(e.nextManager(job.id).execution?.operationId).toBe(execution!.operationId);
  });

  it.each([
    'missing receipt',
    'replaced source',
    'out-of-range receipt',
    'cyclic source',
    'other job',
    'other snapshot',
    'missing proposal',
  ] as const)('recovers a published summary with %s using the original context', (damage) => {
    const e = setup();
    const content = 'Original measured alpha';
    const source = e.artifacts.put(content);
    const task = e.task();
    const consumer = {
      taskId: task.id,
      runId: e.runId,
      scopeId: null,
      scopeEpoch: task.ownerEpoch,
    };
    const context = (goal: string) => ({
      prompt:
        'BEGIN_TASK_PACKET\n' +
        canonicalJson({ local: { goal }, messages: [{ id: 'alpha', text: content }] }) +
        '\nEND_TASK_PACKET',
      manifest: { sourceRefs: [{ id: 'alpha', artifactHash: source.hash }] },
    });
    const original = context('Read alpha');
    const first = e.nextManager(
      e.manager.prepare(task, consumer, original, [], 96000).contextJobId!,
    );
    settle(e, first.execution!, {
      version: 1,
      jobId: first.job.id,
      snapshotHash: first.job.snapshotHash,
      action: 'READ',
      reads: [
        {
          kind: 'SOURCE',
          blockId: 'message:alpha',
          expectedArtifactHash: source.hash,
          offsetBytes: 0,
          maxBytes: 4096,
          purpose: 'Read alpha',
        },
      ],
    });
    const second = e.nextManager(first.job.id);
    const body = 'Summary from the earlier reading';
    const proposal = {
      version: 1,
      jobId: first.job.id,
      snapshotHash: first.job.snapshotHash,
      action: 'PROPOSE',
      selection: [{ kind: 'SUMMARY', summaryId: 'alpha' }],
      summaries: [
        { summaryId: 'alpha', body, sourceReads: [second.job.reads[0]!.id], exactBlockIds: [] },
      ],
      gaps: [],
      memoryUpdates: [],
      compaction: { mode: 'KEEP' },
      reason: 'Keep the observation',
    };
    settle(e, second.execution!, proposal);
    const saved = e.manager.get(first.job.id);
    expect(saved.state).toBe('PUBLISHED');
    expect(e.manager.prepare(task, consumer, original, [], 96000).context.prompt).toContain(body);
    const block = saved.blocks.find((b) => b.blockId === 'message:alpha')!;
    if (damage === 'missing receipt') saved.reads = [];
    if (damage === 'replaced source') block.artifactHash = e.artifacts.put('Other source').hash;
    if (damage === 'out-of-range receipt') saved.reads[0]!.offsetBytes = source.size;
    if (damage === 'cyclic source')
      block.derivedFrom = [
        {
          id: block.blockId,
          artifactHash: block.artifactHash,
          offsetBytes: 0,
          lengthBytes: source.size,
        },
      ];
    if (damage === 'other job' || damage === 'other snapshot')
      saved.proposalHash = e.artifacts.put(
        canonicalJson({
          ...proposal,
          ...(damage === 'other job' ? { jobId: 'another-job' } : { snapshotHash: 'f'.repeat(64) }),
        }),
      ).hash;
    if (damage === 'missing proposal') saved.proposalHash = '0'.repeat(64);
    e.store.putRecord('context-job', saved.id, saved);
    const resumed = e.manager.prepare(task, consumer, original, [], 96000);
    expect.soft(resumed.context.prompt).toContain(content);
    expect.soft(resumed.context.prompt).not.toContain(body);
    const fresh = e.manager.prepare(task, consumer, context('Recheck alpha'), [], 96000);
    expect(e.manager.get(fresh.contextJobId!).blocks.map((b) => b.kind)).not.toContain('summary');
  });

  it('keeps the continuation and its original read when consecutive management jobs restate the same summary', () => {
    const e = setup();
    const task = e.task();
    const consumer = {
      taskId: task.id,
      runId: e.runId,
      scopeId: null,
      scopeEpoch: task.ownerEpoch,
    };
    const text = 'Measured 17 units.';
    const source = e.artifacts.put(text);
    const body = 'Measured amount is 17.';
    const context = (goal: string) => ({
      prompt:
        'BEGIN_TASK_PACKET\n' +
        canonicalJson({ local: { goal }, messages: [{ id: 'alpha', text }] }) +
        '\nEND_TASK_PACKET',
      manifest: { sourceRefs: [{ id: 'alpha', artifactHash: source.hash }] },
    });
    let inputId = 'message:alpha';
    let inputHash = source.hash;
    for (const goal of ['first', 'restate', 'verify']) {
      const base = context(goal);
      const id = e.manager.prepare(task, consumer, base, [], 96000).contextJobId!;
      const start = e.nextManager(id);
      if (goal !== 'first') {
        const carried = start.job.blocks.find(
          (block) => block.kind === 'summary' && block.artifactHash === inputHash,
        )!;
        inputId = carried.blockId;
        expect.soft(carried.derivedFrom?.map((ref) => ref.id)).not.toContain(inputId);
      }
      settle(e, start.execution!, {
        version: 1,
        jobId: id,
        snapshotHash: start.job.snapshotHash,
        action: 'READ',
        reads: [
          {
            kind: 'SOURCE',
            blockId: inputId,
            expectedArtifactHash: inputHash,
            offsetBytes: 0,
            maxBytes: 4096,
            purpose: 'Verify the observation',
          },
        ],
      });
      const next = e.nextManager(id);
      const ids = goal === 'restate' ? ['alias', 'continuation'] : ['continuation'];
      settle(e, next.execution!, {
        version: 1,
        jobId: id,
        snapshotHash: next.job.snapshotHash,
        action: 'PROPOSE',
        selection: ids.map((summaryId) => ({ kind: 'SUMMARY', summaryId })),
        summaries: ids.map((summaryId) => ({
          summaryId,
          body,
          sourceReads: [next.job.reads[0]!.id],
          exactBlockIds: [],
        })),
        gaps: [],
        memoryUpdates: [],
        compaction: {
          mode: 'REBASE',
          continuationSummaryId: 'continuation',
          restoreBlockIds: [inputId],
        },
        reason: 'Retain the same verified measurement',
      });
      expect(e.manager.get(id).state).toBe('PUBLISHED');
      const compiled = e.manager.prepare(task, consumer, base, [], 96000).context;
      expect
        .soft(
          contextParts(compiled).packet.managedContext.blocks.map(
            (block: { id: string }) => block.id,
          ),
        )
        .toContain('continuation');
      inputHash = e.artifacts.put(body).hash;
    }
  });

  it('matches a visual transcription to the same page image and producing operation', () => {
    const e = setup();
    const job = e.manager.get(e.nextRoot().contextJobId!);
    const artifact = e.artifacts.put('Identical headers on two PDF pages');
    const binding = {
      collectionId: 'book',
      documentIds: ['doc'],
      generationHash: '1'.repeat(64),
      catalogHash: '2'.repeat(64),
    };
    job.knowledgeBindings = [binding];
    const visual = {
      originalPdfHash: '3'.repeat(64),
      pageIndex: 0,
      imageHash: '4'.repeat(64),
      producerOperationId: 'first-render',
      verification: 'MODEL_TRANSCRIPTION',
      collectionId: binding.collectionId,
      documentId: 'doc',
      generationHash: binding.generationHash,
    };
    const block = {
      blockId: 'page-one',
      kind: 'visual-transcription',
      artifactHash: artifact.hash,
      label: 'First page',
      offsetBytes: 0,
      lengthBytes: artifact.size,
      required: false,
      visual,
    };
    job.blocks = [block];
    const page = {
      ...visual,
      id: 'first-page',
      blockId: block.blockId,
      artifactHash: artifact.hash,
      operationId: visual.producerOperationId,
      consumer: job.consumer,
      authorizationVersion: job.authorizationVersion,
    };
    e.store.putRecord('context-visual-page', page.id, page);
    const second = {
      ...page,
      id: 'second-page',
      blockId: 'page-two',
      pageIndex: 1,
      imageHash: '5'.repeat(64),
      operationId: 'second-render',
      producerOperationId: 'second-render',
    };
    e.store.putRecord('context-visual-page', second.id, second);
    const state = new ContextManagementState(e.store, e.artifacts);
    const validate = () =>
      state.validateSources(e.task(), job, {
        selection: [{ kind: 'SOURCE', blockId: block.blockId, representation: 'REFERENCE' }],
      });
    expect(validate).not.toThrow();
    for (const change of [
      { imageHash: second.imageHash },
      { producerOperationId: second.operationId },
    ]) {
      block.visual = { ...visual, ...change };
      expect(validate).toThrowError(
        expect.objectContaining({ code: 'CONTEXT_VISUAL_SOURCE_CHANGED' }),
      );
    }
  });

  it('settles only reading units owned by the job and actually exposed in its context', () => {
    const e = setup(),
      task = e.task();
    const consumer = { taskId: task.id, runId: e.runId, scopeId: null, scopeEpoch: 1 };
    const operationId = 'reading-model-op',
      artifactHash = e.artifacts.put('text').hash;
    const authority = new ReadingPlanAuthority(e.store, e.artifacts);
    const plan = (id: string, owner: typeof consumer) => ({
      id,
      consumer: owner,
      consumerKey: createHash('sha256')
        .update(canonicalJson([owner, task.authorizationVersion]))
        .digest('hex'),
      authorizationVersion: task.authorizationVersion,
      state: 'ACTIVE',
      revision: 1,
      collectionId: 'collection',
      generationHash: artifactHash,
      documentId: 'document',
      analyses: [],
      units: [
        {
          id: 'text',
          kind: 'TEXT',
          offsetBytes: 0,
          lengthBytes: 4,
          artifactHash,
          delivered: false,
        },
        { id: 'image', kind: 'VISION', pageIndex: 0, delivered: false },
      ],
    });
    const own = plan('own', consumer),
      foreign = plan('foreign', { ...consumer, taskId: 'another-task' });
    for (const row of [own, foreign]) e.store.putRecord('context-reading-plan', row.id, row);
    const job = {
      id: 'reading-job',
      consumer,
      operationId,
      generation: 1,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      knowledgeBindings: [{ collectionId: 'collection', generationHash: artifactHash }],
      readingUnit: { planId: foreign.id, unitId: 'text' },
      readingUnits: [
        { planId: foreign.id, unitId: 'text' },
        { planId: own.id, unitId: 'text' },
        { planId: own.id, unitId: 'image' },
      ],
    } as unknown as import('../packages/contracts/src/context-management.js').ContextJob;
    const view = {
      taskId: task.id,
      operationId,
      scopeId: null,
      generation: 1,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      sources: [{ artifactHash, offsetBytes: 0, lengthBytes: 4, exposure: 'CONTENT' }],
    };
    e.store.putRecord('runtime-context-view', operationId, { ...view, taskId: 'another-task' });
    e.store.putRecord('context-visual-page', 'other-image', {
      id: 'other-image',
      jobId: job.id,
      consumer: foreign.consumer,
      authorizationVersion: task.authorizationVersion,
      collectionId: 'collection',
      generationHash: artifactHash,
      documentId: 'document',
      pageIndex: 0,
      artifactHash,
    });
    authority.deliver(job, operationId);
    authority.pause({ ...job, readingUnits: undefined }, 'USER_PAUSED');
    expect.soft(e.store.getRecord('context-reading-plan', foreign.id)).toEqual(foreign);
    expect.soft(e.store.getRecord('context-reading-plan', own.id)).toEqual(own);
    e.store.putRecord('runtime-context-view', operationId, view);
    authority.deliver(job, operationId);
    expect(
      e.store
        .getRecord<ReadingPlan>('context-reading-plan', own.id)
        ?.units.map((unit) => unit.delivered),
    ).toEqual([true, false]);
    const stored = e.store.getRecord<ReadingPlan>('context-reading-plan', own.id)!;
    stored.units.push({ ...stored.units[0]!, id: 'another-text', delivered: false });
    e.store.putRecord('context-reading-plan', stored.id, stored);
    const legacyJob = {
      ...job,
      readingUnit: { planId: own.id, unitId: 'text' },
      readingUnits: undefined,
    };
    const analysis = {
      planId: own.id,
      unitId: 'another-text',
      status: 'ANALYZED' as const,
      note: 'Analysis of the exposed text.',
      terms: [],
      formulas: [],
      dependencies: [],
    };
    expect
      .soft(() => authority.analyze(legacyJob, operationId, [analysis]))
      .toThrowError(expect.objectContaining({ code: 'READING_UNIT_INVALID' }));
    expect.soft(e.store.getRecord('context-reading-plan', own.id)).toEqual(stored);
    expect
      .soft(authority.packet(legacyJob)[0]?.currentUnits.map((unit) => unit.id))
      .toEqual(['text']);
    expect(authority.analyze(legacyJob, operationId, [{ ...analysis, unitId: 'text' }])).toEqual([
      { unitId: 'text', status: 'RECORDED_MODEL_ANALYSIS' },
    ]);
    authority.pause({ ...job, readingUnit: undefined }, 'USER_PAUSED');
    expect
      .soft(e.store.getRecord<ReadingPlan>('context-reading-plan', own.id)?.reason)
      .toBe('USER_PAUSED');
    expect(e.store.getRecord('context-reading-plan', foreign.id)).toEqual(foreign);
  });
  it('reads only this task’s jobs and matches the full authorization of each reading plan', () => {
    const e = setup();
    const consumer = { taskId: e.taskId, runId: e.runId, scopeId: null, scopeEpoch: 1 };
    const authorizationVersion = e.task().authorizationVersion;
    const consumerKey = createHash('sha256')
      .update(canonicalJson([consumer, authorizationVersion]))
      .digest('hex');
    e.store.putRecord('context-job', 'old-unrelated', { state: 'PUBLISHED' });
    for (const [id, patch] of [
      ['own', {}],
      ['foreign', { consumer: { ...consumer, taskId: 'unrelated' } }],
      ['older', { authorizationVersion: authorizationVersion + 1 }],
    ] as const) {
      e.store.putRecord('context-reading-plan', id, {
        id,
        consumer,
        consumerKey,
        authorizationVersion,
        ...patch,
      });
    }
    const scan = vi.spyOn(e.store, 'listRecords');
    try {
      const plans = new ReadingPlanAuthority(e.store, e.artifacts);
      expect(plans.list(consumer, authorizationVersion).map((plan) => plan.id)).toEqual(['own']);
      expect(() => new ContextManagementState(e.store, e.artifacts).sync(e.task())).not.toThrow();
      expect(new MemoryMaintenanceAuthority(e.store, e.artifacts).jobs(e.taskId)).toEqual([]);
      expect(scan).not.toHaveBeenCalledWith('context-job');
      expect(scan).not.toHaveBeenCalledWith('context-reading-plan');
    } finally {
      scan.mockRestore();
    }
  });
  it('distinguishes recoverable originals from blocked originals and keeps replacement versions explicit', async () => {
    const e = setup('SINGLE', false),
      memory = memoryNote(e, 'recoverable');
    const source = new ObjectAuthority(e.store, e.artifacts).index(
      e.task(),
      null,
      'original-fact',
      memory.sources[0]!.artifactHash,
      'dataset',
      'original.txt',
    );
    e.engine.userPause({ taskId: e.taskId, expectedRevision: e.task().revision });
    const checkpoint = captureMemoryCheckpoint(e.store, e.artifacts, e.taskId),
      policy = new HarnessPolicyAuthority(e.store, e.artifacts).current(e.taskId).hash!;
    const replacementHash = e.artifacts.put(
      'Corrected memory from the experimental intervention',
    ).hash;
    for (const variant of ['ALLOW_ORIGINAL', 'BLOCK_ORIGINAL', 'REPLACE'] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'horae-context-manager-'));
      await e.store.backup(dir);
      const clone = prepareMemoryCheckpointClone(dir, checkpoint.hash, policy, [], {
        version: 1,
        arm: 'TREATMENT',
        scope: { kind: 'ROOT' },
        boundary: 'SETTLED_CHECKPOINT',
        reread: variant === 'BLOCK_ORIGINAL' ? 'BLOCK_ORIGINAL' : 'ALLOW_ORIGINAL',
        targets: [
          {
            kind: 'MEMORY',
            id: memory.id,
            version: memory.version,
            ...(variant === 'REPLACE' ? { replacementHash } : {}),
          },
        ],
      });
      const store = openStore(dir),
        artifacts = new ArtifactStore(dir);
      envs.push({ store, dir });
      const objects = new ObjectAuthority(store, artifacts);
      if (variant === 'BLOCK_ORIGINAL')
        expect(() => objects.get(e.task(), null, source.id, source.version)).toThrow('disables');
      else
        expect(
          objects.read(e.task(), null, {
            name: 'objects.read',
            arguments: {
              objectId: source.id,
              version: source.version,
              offsetBytes: 0,
              maxBytes: 8192,
            },
          }).payload.text,
        ).toContain('Original evidence');
      if (variant === 'REPLACE') {
        const authority = new TaskMemoryAuthority(store, artifacts),
          entry = authority.view(e.task(), null).entries[0]!;
        expect(entry.version).toBe(replacementHash);
        expect(entry.content).toContain('Corrected memory');
        expect(authority.readable(e.task(), null, memory.id, replacementHash)).toBe(true);
        expect(authority.readable(e.task(), null, memory.id, memory.version)).toBe(false);
      }
      expect(clone.treatmentHash).toBeTruthy();
    }
  });
  it.each(['SINGLE', 'ULTRA'] as const)(
    'freezes distinct %s treatments and preserves the original/noop controls through actual context issuance',
    async (architecture) => {
      const e = setup(architecture, false),
        a = memoryNote(e, 'first'),
        b = memoryNote(e, 'second');
      const issued = e.nextRoot();
      settle(e, issued.execution!, {
        version: 1,
        kind: 'progress',
        message: 'Use the remembered facts later',
        frontier: { summary: 'Continue', nextSteps: [], unresolved: [] },
      });
      e.engine.userPause({ taskId: e.taskId, expectedRevision: e.task().revision });
      const checkpoint = captureMemoryCheckpoint(e.store, e.artifacts, e.taskId),
        policy = new HarnessPolicyAuthority(e.store, e.artifacts).current(e.taskId).hash!;
      const copies = [];
      for (const ids of [[], [a.id], [b.id]]) {
        const dir = mkdtempSync(join(tmpdir(), 'horae-context-manager-'));
        await e.store.backup(dir);
        const clone = prepareMemoryCheckpointClone(dir, checkpoint.hash, policy, ids);
        const store = openStore(dir),
          artifacts = new ArtifactStore(dir);
        envs.push({ store, dir });
        copies.push({ clone, store, artifacts });
      }
      expect(new Set(copies.map((c) => c.clone.treatmentHash)).size).toBe(3);
      expect(
        new TaskMemoryAuthority(copies[0]!.store, copies[0]!.artifacts)
          .view(e.task(), null)
          .entries.map((m) => m.id),
      ).toEqual([a.id, b.id]);
      expect(
        new TaskMemoryAuthority(copies[1]!.store, copies[1]!.artifacts)
          .view(e.task(), null)
          .entries.map((m) => m.id),
      ).toEqual([b.id]);
      prepareMemoryCheckpointContinuation(e.dir, checkpoint.hash, policy);
      expect(scopeTreatment(e.store, e.taskId, null)?.treatment?.arm).toBe('ORIGINAL');
      const packet = {
        rootAuthority: { goal: 'Keep the actual user request' },
        taskMemory: { entries: [a, b] },
        messages: [
          { role: 'user', text: 'Preserve my commitment' },
          {
            id: issued.execution!.turnId,
            role: 'assistant',
            artifactHash: e.store.getRecord<any>('operation', issued.execution!.operationId)
              .artifactHash,
            operationId: issued.execution!.operationId,
            text: 'quoted secret',
          },
        ],
      };
      const original = {
        prompt: 'BEGIN_TASK_PACKET\n' + canonicalJson(packet) + '\nEND_TASK_PACKET',
        manifest: {},
      };
      const changed = interveneContext(
        copies[1]!.store,
        copies[1]!.artifacts,
        e.taskId,
        null,
        original,
      );
      expect(changed.prompt).not.toContain(a.content);
      expect(changed.prompt).toContain(b.content);
      expect(changed.prompt).not.toContain('quoted secret');
      expect(changed.prompt).toContain('Preserve my commitment');
      expect(
        interveneContext(copies[0]!.store, copies[0]!.artifacts, e.taskId, null, original).prompt,
      ).toBe(original.prompt);
      const owner = { id: randomUUID(), epoch: 0 };
      owner.epoch = copies[1]!.store.claimOwner(owner.id, Date.now(), 60000);
      const engine = new Engine(copies[1]!.store, copies[1]!.artifacts, owner);
      engine.userStart({
        taskId: e.taskId,
        expectedRevision: engine.view(e.taskId).task.revision,
        maxSteps: 5,
      });
      const runId = copies[1]!.store.getRecord<any>('user-state', e.taskId).runId;
      const cloneStore = copies[1]!.store,
        cloneArtifacts = copies[1]!.artifacts,
        trials = new EvaluationTrialAuthority(cloneStore, cloneArtifacts),
        evaluation = new RuntimeEvaluationAuthority(cloneStore, cloneArtifacts);
      const expectedHash = cloneArtifacts.put(canonicalJson({ answer: 42 })).hash,
        graderSpecHash = cloneArtifacts.put(canonicalJson({ kind: 'EXACT_JSON' })).hash;
      const c = {
        id: 'controlled',
        family: 'controlled',
        independentGroupId: 'development-source',
        split: 'DEVELOPMENT' as const,
        architecture,
        promptHash: cloneArtifacts.put(cloneStore.getRecord<any>('user-root', e.taskId).goal).hash,
        expectedHash,
        graderSpecHash,
        critical: true,
        initialStateHash: trials.initialState(e.taskId, true),
        checkpointHash: checkpoint.hash,
        treatmentHash: copies[1]!.clone.treatmentHash,
      };
      const pack = {
        version: 3 as const,
        id: 'controlled',
        purpose: 'MODEL_QUALITY' as const,
        grader: 'CANONICAL_JSON_EXACT_V1' as const,
        resourcesHash: trials.resourceIdentity(e.taskId, 3),
        limits: { calls: 5, elapsedMs: 20000 },
        cases: [
          c,
          {
            ...c,
            id: 'heldout',
            split: 'CONFIRMATION' as const,
            independentGroupId: 'heldout-source',
          },
        ],
        confirmationDesign: {
          phase: 'PILOT' as const,
          primaryMetric: 'ACTUAL_DELIVERY_PASS_RATE' as const,
          population: 'Mechanism test',
          independentUnit: 'Source',
          repetitions: 1,
          minimumImprovement: 0,
          method: 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3' as const,
          buildHash: evaluationBuild(cloneArtifacts),
          requiredChecks: ['fixture'],
          expectedDefaultsByArchitecture: { SINGLE: policy, ULTRA: policy },
        },
      };
      const packHash = evaluation.pack(pack),
        candidate = new HarnessPolicyAuthority(cloneStore, cloneArtifacts).publish({
          ...BASELINE_POLICY,
          name: 'Other control recipe',
        }).hash;
      evaluation.start({
        id: 'controlled',
        packHash,
        baselineHash: policy,
        candidateHashes: [candidate],
        protocolHash: expectedHash,
        maxCalls: 20,
        deadline: Date.now() + 60000,
      });
      const input = {
        id: 'controlled-trial',
        experimentId: 'controlled',
        caseId: c.id,
        policyHash: policy,
        taskId: e.taskId,
        runId,
        checkpointHash: checkpoint.hash,
      };
      expect(() => trials.bind({ ...input, treatmentHash: 'f'.repeat(64) }, pack)).toThrow(
        'exact checkpoint treatment',
      );
      const bound = evaluation.bindTrial('controlled', input);
      expect(bound.treatmentHash).toBe(c.treatmentHash);
      const next = engine.userNextTurn({
        id: randomUUID(),
        taskId: e.taskId,
        runId,
        ownerEpoch: engine.view(e.taskId).task.ownerEpoch,
      });
      expect(next.execution!.request.prompt).not.toContain(a.content);
      expect(next.execution!.request.prompt).toContain(b.content);
      settle(
        {
          ...e,
          engine,
          store: cloneStore,
          artifacts: cloneArtifacts,
          task: () => engine.view(e.taskId).task,
        } as Env,
        next.execution!,
        {
          version: 1,
          kind: 'candidate',
          message: JSON.stringify({ answer: 42 }),
          frontier: {
            summary: 'Completed the controlled continuation',
            nextSteps: [],
            unresolved: [],
          },
        },
      );
      trials.close(bound.id);
      const receipt = trials.settle(bound.id);
      expect(receipt.trial.cloneHash).toBe(copies[1]!.clone.cloneHash);
      expect(receipt.prefixCost!.modelCalls).toBe(1);
      expect(receipt.continuationCost!.modelCalls).toBe(1);
      expect(trials.grade(receipt.receiptHash, c)).toBe(true);
      const diagnostic = interventionReport(cloneStore, cloneArtifacts, 'controlled').report;
      expect(diagnostic).toMatchObject({
        started: 1,
        observed: 1,
        assignedTreatments: 1,
        triggered: 1,
      });
      expect(diagnostic.groups[0]!.controlsComplete).toBe(false);
      expect(diagnostic.groups[0]!).toMatchObject({ policyHash: policy, architecture });
      expect(diagnostic.groups[0]!.entries[0]!.trigger.memoryExposed).toBe(true);
      expect(diagnostic.triggerRateBoundsAmongPlanned!.upper).toBe(1);
    },
  );
  it('keeps worker-local removal out of root/sibling scopes and detects material changes before cloning', async () => {
    const e = setup('ULTRA', false),
      worker = batch2Worker(e, 'intervention-worker');
    const memory = memoryNote(e, 'scope-note');
    const local = { ...memory, id: 'local-note', scopeId: worker.scope.id };
    e.store.putRecord('task-memory', local.id, local);
    e.store.putRecord('task-memory-version', local.version, local);
    e.engine.userPause({ taskId: e.taskId, expectedRevision: e.task().revision });
    const checkpoint = captureMemoryCheckpoint(e.store, e.artifacts, e.taskId),
      dir = mkdtempSync(join(tmpdir(), 'horae-context-manager-'));
    await e.store.backup(dir);
    const policy = new HarnessPolicyAuthority(e.store, e.artifacts).current(e.taskId).hash!;
    prepareMemoryCheckpointClone(dir, checkpoint.hash, policy, [], {
      version: 1,
      arm: 'TREATMENT',
      scope: { kind: 'WORKER', scopeId: worker.scope.id },
      boundary: 'SETTLED_CHECKPOINT',
      reread: 'ALLOW_ORIGINAL',
      targets: [{ kind: 'MEMORY', id: local.id, version: local.version }],
    });
    const store = openStore(dir),
      artifacts = new ArtifactStore(dir);
    envs.push({ store, dir });
    expect(
      new TaskMemoryAuthority(store, artifacts).view(e.task(), worker.scope.id).entries,
    ).toEqual([]);
    expect(
      new TaskMemoryAuthority(store, artifacts)
        .view(e.task(), null)
        .entries.some((m) => m.id === memory.id),
    ).toBe(true);
    expect(scopeTreatment(store, e.taskId, 'sibling')).toBeNull();
    const corrupt = mkdtempSync(join(tmpdir(), 'horae-context-manager-'));
    await e.store.backup(corrupt);
    const changed = openStore(corrupt);
    changed.putRecord('task-memory', memory.id, { ...memory, content: 'changed after freeze' });
    changed.close();
    expect(() => prepareMemoryCheckpointClone(corrupt, checkpoint.hash, policy)).toThrow(
      'no longer matches',
    );
    envs.push({ store: openStore(corrupt), dir: corrupt });
  });
  it('binds handoff edits to the captured recipient and changes only the selected delivery', async () => {
    const e = setup('ULTRA', false),
      worker = batch2Worker(e, 'handoff-worker'),
      sibling = batch2Worker(e, 'handoff-sibling');
    for (let i = 0; i < 2; i++) {
      const plan = e.engine.userCluster({ taskId: e.taskId }).plan!;
      e.engine.userClusterAction({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.task().ownerEpoch,
        planId: plan.id,
        scopeId: 'root',
        scopeEpoch: plan.revision,
        action: {
          kind: 'send',
          messageId: 'handoff-' + i,
          to: worker.scope.id,
          messageType: 'FOLLOW_UP',
          message: 'Preserve the original unit constraint',
        },
      });
    }
    const messages = e.store
      .listRecords<{ id: string; to: string; type: string; artifactHash: string }>(
        'cluster-message',
      )
      .filter((m) => m.to === worker.scope.id && m.type === 'FOLLOW_UP');
    expect(messages).toHaveLength(2);
    const target = messages[0]!;
    expect(messages[1]!.artifactHash).toBe(target.artifactHash);
    e.engine.userPause({ taskId: e.taskId, expectedRevision: e.task().revision });
    const checkpoint = captureMemoryCheckpoint(e.store, e.artifacts, e.taskId),
      policy = new HarnessPolicyAuthority(e.store, e.artifacts).current(e.taskId).hash!,
      replacementHash = e.artifacts.put('Use the corrected metre constraint').hash;
    for (const replace of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'horae-context-manager-'));
      await e.store.backup(dir);
      const treatment = {
        version: 1 as const,
        arm: 'TREATMENT' as const,
        scope: { kind: 'HANDOFF' as const, scopeId: worker.scope.id, handoffId: target.id },
        boundary: 'SETTLED_CHECKPOINT' as const,
        reread: 'ALLOW_ORIGINAL' as const,
        targets: [
          {
            kind: 'HANDOFF' as const,
            id: target.id,
            version: target.artifactHash,
            ...(replace ? { replacementHash } : {}),
          },
        ],
      };
      expect(() =>
        prepareMemoryCheckpointClone(dir, checkpoint.hash, policy, [], {
          ...treatment,
          scope: { ...treatment.scope, scopeId: sibling.scope.id },
        }),
      ).toThrow('captured message and its recipient');
      prepareMemoryCheckpointClone(dir, checkpoint.hash, policy, [], treatment);
      const store = openStore(dir),
        artifacts = new ArtifactStore(dir);
      envs.push({ store, dir });
      const context = {
        prompt:
          'BEGIN_CLUSTER_PACKET\n' +
          canonicalJson({
            messages: messages.map((m) => ({
              ...m,
              message: e.artifacts.read(m.artifactHash).toString('utf8'),
            })),
          }) +
          '\nEND_CLUSTER_PACKET',
      };
      const changed = interveneContext(store, artifacts, e.taskId, worker.scope.id, context),
        packet = JSON.parse(changed.prompt.split('\n')[1]!);
      expect(packet.messages.find((m: any) => m.id === messages[1]!.id).message).toBe(
        'Preserve the original unit constraint',
      );
      expect(packet.messages.find((m: any) => m.id === target.id)?.message).toBe(
        replace ? 'Use the corrected metre constraint' : undefined,
      );
      expect(interveneContext(store, artifacts, e.taskId, null, context)).toBe(context);
      expect(interveneContext(store, artifacts, e.taskId, sibling.scope.id, context)).toBe(context);
    }
  });
  it('keeps policy search staged, fuses experimental changes, and leaves an active run frozen', () => {
    const e = setup(),
      policies = new HarnessPolicyAuthority(e.store, e.artifacts),
      old = policies.current(e.taskId).hash;
    e.engine.userMemoryControl({
      taskId: e.taskId,
      expectedRevision: e.task().revision,
      action: { kind: 'CREATE_V4_POLICY' },
    });
    const base = policies.list().find((p) => p.manifest.version === 4)!,
      evolution = new MemoryPolicyEvolutionAuthority(e.store, e.artifacts);
    expect(() => evolution.propose(base.hash, 'QUERY', { maxBytes: 8192 })).toThrow('outside');
    const query = evolution.propose(base.hash, 'QUERY', { query: 'HYBRID' }),
      selection = evolution.propose(base.hash, 'SELECTION', { maxBytes: 8192 });
    const fused = evolution.fuse(base.hash, [query.hash, selection.hash]);
    expect(fused.state).toBe('EXPERIMENTAL');
    expect(fused.manifest.memory.maxBytes).toBe(8192);
    expect(fused.manifest.version === 4 && fused.manifest.memoryLearning.query).toBe('HYBRID');
    expect(policies.current(e.taskId).hash).toBe(old);
    expect(() => evolution.profileDevelopment('missing', fused.hash)).toThrow('development');
  });
  it.each(['SINGLE', 'ULTRA'] as const)(
    'binds a %s trial to actual model issuance, settlement and selected output',
    async (architecture) => {
      const e = setup(architecture, false),
        evaluation = new RuntimeEvaluationAuthority(e.store, e.artifacts),
        trials = new EvaluationTrialAuthority(e.store, e.artifacts),
        policies = new HarnessPolicyAuthority(e.store, e.artifacts);
      const baseline = policies.current(e.taskId).hash!,
        candidate = policies.publish({
          ...BASELINE_POLICY,
          name: 'Alternative fixture policy',
        }).hash;
      const expected = e.artifacts.put(canonicalJson({ answer: 42 })).hash,
        prompt = e.artifacts.put(e.store.getRecord<any>('user-root', e.taskId).goal).hash;
      const object = new ObjectAuthority(e.store, e.artifacts).index(
        e.task(),
        null,
        'trial-source',
        expected,
        'dataset',
        'answer.json',
      );
      const c = {
        id: 'dev',
        family: 'development',
        split: 'DEVELOPMENT' as const,
        architecture,
        promptHash: prompt,
        expectedHash: expected,
        initialStateHash: trials.initialState(e.taskId, true),
        critical: true,
      };
      const packHash = evaluation.pack({
        version: 2,
        id: 'bound-trial',
        purpose: 'MECHANISM',
        grader: 'CANONICAL_JSON_EXACT_V1',
        resourcesHash: trials.resourceIdentity(e.taskId),
        harnessComparison: {
          version: 1,
          phase: 'PILOT',
          axis: 'TOOL_SURFACE',
          hypothesisHash: e.artifacts.put(
            'Freeze actual resources and all initial object and knowledge inputs',
          ).hash,
          armBindings: [
            {
              arm: 'baseline',
              policyHash: baseline,
              architecture,
              resourcesHash: trials.resourceIdentity(e.taskId),
            },
            {
              arm: 'candidate',
              policyHash: candidate,
              architecture,
              resourcesHash: trials.resourceIdentity(e.taskId),
            },
          ],
          pilotReceiptHashes: [],
        },
        cases: [c, { ...c, id: 'confirm', family: 'confirmation', split: 'CONFIRMATION' }],
        statistics: {
          method: 'PAIRED_FAMILY_BOOTSTRAP_95_V2',
          seed: 13,
          samples: 2000,
          repetitions: 1,
        },
        limits: { calls: 5, elapsedMs: 60000 },
      });
      evaluation.start({
        id: 'experiment',
        packHash,
        baselineHash: baseline,
        candidateHashes: [candidate],
        protocolHash: e.artifacts.put(
          canonicalJson({
            kind: 'protocol-regression',
            exitCode: 0,
            checks: ['real-kernel-fixture'],
          }),
        ).hash,
        maxCalls: 100,
        deadline: Date.now() + 60000,
      });
      evaluation.bindTrial('experiment', {
        id: 'trial',
        experimentId: 'experiment',
        caseId: 'dev',
        taskId: e.taskId,
        runId: e.runId,
        policyHash: baseline,
        checkpointHash: null,
      });
      expect(() =>
        trials.bind(
          {
            id: 'duplicate',
            experimentId: 'experiment',
            caseId: 'dev',
            taskId: e.taskId,
            runId: e.runId,
            policyHash: baseline,
            checkpointHash: null,
          },
          JSON.parse(e.artifacts.read(packHash).toString('utf8')),
        ),
      ).toThrow('one trial');
      const issued = e.nextRoot();
      expect(issued.execution).not.toBeNull();
      expect(() => trials.settle('trial')).toThrow('settle');
      expect(
        e.store
          .getRecord<any>('runtime-context-view', issued.execution!.operationId)
          .sources.some((s: any) => s.artifactHash === expected && s.exposure === 'CONTENT'),
      ).toBe(false);
      settle(e, issued.execution!, {
        version: 1,
        kind: 'tool',
        message: 'Read source content',
        frontier: {
          summary: 'Read before answering',
          nextSteps: ['Deliver answer'],
          unresolved: [],
        },
        tool: {
          name: 'objects.read',
          arguments: {
            objectId: object.id,
            version: object.version,
            offsetBytes: 0,
            maxBytes: 1024,
          },
        },
      });
      expect(
        e.engine.userToolNext({
          id: randomUUID(),
          taskId: e.taskId,
          ownerEpoch: e.task().ownerEpoch,
        }).request?.state,
      ).toBe('SUCCEEDED');
      const answer = e.nextRoot();
      settle(e, answer.execution!, {
        version: 1,
        kind: 'candidate',
        message: JSON.stringify({ answer: 42 }),
        frontier: { summary: 'Done', nextSteps: [], unresolved: [] },
      });
      // Chat delivery no longer leaves a candidate in task state: the run stops as
      // DELIVERED and the selected output is recovered from the candidate index.
      expect(e.task().status).toBe('READY');
      expect(e.store.getRecord<any>('user-state', e.taskId).candidate).toBeNull();
      expect(e.store.getRecord<any>('user-run', e.runId).reason).toBe('DELIVERED');
      const terminal = trials.close('trial');
      expect(terminal.selectedCandidateId).toBeTruthy();
      expect(terminal.outputHash).toBeTruthy();
      const receipt = trials.settle('trial');
      expect(receipt.terminalReason).toBe('DELIVERED');
      expect(receipt.models).toHaveLength(2);
      expect(receipt.cost.modelCalls).toBe(2);
      expect(receipt.diagnostics?.costUnit).toBe('modelCalls');
      expect(Object.values(receipt.diagnostics!.costsByRole).reduce((n, v) => n + v, 0)).toBe(2);
      expect(receipt.diagnostics?.nativeTokens).toEqual({});
      expect(
        receipt.models.find((m) => m.operationId === issued.execution!.operationId)?.requestHash,
      ).toBe(issued.execution!.requestArtifactHash);
      expect(trials.grade(receipt.receiptHash, c)).toBe(true);
      const evidenceCase = {
        ...c,
        graderSpecHash: e.artifacts.put(
          canonicalJson({ kind: 'EVIDENCE_BOUND', requiredHashes: [expected] }),
        ).hash,
      };
      expect(trials.grade(receipt.receiptHash, evidenceCase)).toBe(true);
      expect(
        trials.grade(receipt.receiptHash, {
          ...c,
          graderSpecHash: e.artifacts.put(
            canonicalJson({
              kind: 'EVIDENCE_BOUND',
              requiredHashes: [e.artifacts.put('Unread evidence').hash],
            }),
          ).hash,
        }),
      ).toBe(false);
      expect(trials.settle('trial').receiptHash).toBe(receipt.receiptHash);
      const forged = e.artifacts.put(
        canonicalJson({ ...receipt, cost: { ...receipt.cost, modelCalls: 0 } }),
      ).hash;
      expect(() => trials.receipt(forged)).toThrow('real bound and settled run');
      const backup = mkdtempSync(join(tmpdir(), 'horae-context-manager-'));
      await e.store.backup(backup);
      envs.push({ store: openStore(backup), dir: backup });
      expect(evaluation.importTrial('experiment', backup, 'trial').status).toBe('PASS');
      e.store.putRecord('evaluation-trial', 'trial', { ...receipt.trial, runId: 'collision' });
      expect(() => evaluation.importTrial('experiment', backup, 'trial')).toThrow('cannot replace');
      expect(e.store.getRecord<any>('evaluation-trial', 'trial').runId).toBe('collision');
    },
  );
  it('clones a settled checkpoint and changes retrieval only in the isolated copy', async () => {
    const e = setup('SINGLE', false),
      memory = memoryNote(e);
    const issued = e.nextRoot();
    settle(e, issued.execution!, {
      version: 1,
      kind: 'progress',
      message: 'Recorded a checkpoint boundary',
      frontier: { summary: 'Continue analysis', nextSteps: ['Recheck the result'], unresolved: [] },
    });
    e.engine.userPause({ taskId: e.taskId, expectedRevision: e.task().revision });
    const checkpoint = captureMemoryCheckpoint(e.store, e.artifacts, e.taskId),
      directory = mkdtempSync(join(tmpdir(), 'horae-context-manager-'));
    await e.store.backup(directory);
    const policy = new HarnessPolicyAuthority(e.store, e.artifacts).current(e.taskId).hash!;
    prepareMemoryCheckpointClone(directory, checkpoint.hash, policy, [memory.id]);
    const copied = openStore(directory),
      artifacts = new ArtifactStore(directory);
    envs.push({ store: copied, dir: directory });
    expect(new TaskMemoryAuthority(copied, artifacts).view(e.task(), null).entries).toEqual([]);
    expect(
      new TaskMemoryAuthority(e.store, e.artifacts).readable(
        e.task(),
        null,
        memory.id,
        memory.version,
      ),
    ).toBe(true);
    expect(
      copied.getRecord<any>('memory-evaluation-clone', e.taskId).prefix.operationIds,
    ).toContain(issued.execution!.operationId);
    expect(e.store.getRecord('memory-evaluation-clone', e.taskId)).toBeUndefined();
  });
  it('settles a procedure condition failure as a tool result without dispatching an execution', () => {
    const e = setup('SINGLE', false),
      memory = memoryNote(e),
      authority = new ProcedureAuthority(e.store, e.artifacts),
      environment = e.artifacts.put('node environment').hash;
    const definition = projectTestProcedure(environment, memory.sources[0]!.artifactHash, [
        'node',
        '--test',
      ]),
      procedure = authority.propose(e.task(), null, memory.operationId, [definition])[0]!;
    const task = e.task();
    task.allowedCapabilities.push('workspace.run', 'procedures.apply');
    e.store.putRecord('task', task.id, task);
    e.store.putRecord('user-execution-grant', e.taskId, {
      taskId: e.taskId,
      state: 'ACTIVE',
      environmentHash: environment,
      environment: EXECUTION_ENVIRONMENT,
      environmentId: EXECUTION_ENVIRONMENT.id,
      environmentRevision: 1,
      profile: EXECUTION_ENVIRONMENT.profile,
      authorizationVersion: task.authorizationVersion,
    });
    const issued = e.nextRoot();
    // Current capability requires workspace.run, supplied by the fixture grant below.
    const manifest = e.store.getRecord<any>('user-turn', issued.turn!.id);
    const cap = JSON.parse(e.artifacts.read(manifest.capabilityManifestHash).toString('utf8'));
    cap.allowedTools = [...new Set([...cap.allowedTools, 'workspace.run', 'procedures.apply'])];
    manifest.capabilityManifestHash = e.artifacts.put(canonicalJson(cap)).hash;
    e.store.putRecord('user-turn', manifest.id, manifest);
    settle(e, issued.execution!, {
      version: 1,
      kind: 'tool',
      message: 'Attempt project tests',
      frontier: { summary: 'Try the procedure', nextSteps: [], unresolved: [] },
      tool: {
        name: 'procedures.apply',
        arguments: {
          version: procedure.version,
          inputs: [],
          parameters: {},
          conditions: [{ name: 'testCommandReviewed', value: 'false' }],
          expectedItemIds: ['result'],
          timeoutMs: 1000,
        },
      },
    });
    const result = e.engine.userToolNext({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.task().ownerEpoch,
    });
    expect(result.request?.state).toBe('FAILED');
    expect(result.request?.resultStatus).toBe('INVALID_REQUEST');
    expect(result.request?.executionJobId).toBeFalsy();
    expect(e.artifacts.read(result.request!.resultArtifactHash!).toString('utf8')).toContain(
      'PROCEDURE_CONDITION_MISMATCH',
    );
  });
  it.each([false, true])(
    'consolidates after completion and preserves the closed run (new correction: %s)',
    (correction) => {
      const e = setup(),
        memory = memoryNote(e);
      e.engine.userMemoryControl({
        taskId: e.taskId,
        expectedRevision: e.task().revision,
        action: { kind: 'CREATE_V4_POLICY' },
      });
      const policy = new HarnessPolicyAuthority(e.store, e.artifacts)
        .list()
        .find((p) => p.manifest.version === 4)!;
      const binding = e.store.getRecord<any>('runtime-run-policy', e.runId);
      e.store.putRecord('runtime-run-policy', e.runId, { ...binding, policyHash: policy.hash });
      const closed = e.store.getRecord<any>('user-run', e.runId);
      closed.state = 'STOPPED';
      closed.reason = 'ACCEPTED';
      e.store.putRecord('user-run', e.runId, closed);
      e.store.putRecord('human-review', 'review', {
        id: 'review',
        taskId: e.taskId,
        decision: 'APPROVE',
        inputVersion: e.task().inputVersion + (correction ? 1 : 0),
        contractVersion: e.task().contractVersion,
        artifactHash: e.artifacts.put('Reviewed fixture output').hash,
      });
      e.store.putRecord('task', e.taskId, {
        ...e.task(),
        status: 'ACCEPTED',
        inputVersion: e.task().inputVersion + (correction ? 1 : 0),
      });
      if (correction)
        e.store.appendEvent({
          taskId: e.taskId,
          type: 'UserMessageAppended',
          payload: { message: 'Correct the previous memory' },
        });
      const job = e.engine.memoryMaintenanceNext({
        taskId: e.taskId,
        ownerEpoch: e.task().ownerEpoch,
      })!;
      expect(job.maintenance?.allocation).toBeGreaterThan(0);
      const first = e.nextManager(job.id);
      expect(first.execution).not.toBeNull();
      settle(e, first.execution!, {
        version: 1,
        jobId: job.id,
        snapshotHash: job.snapshotHash,
        action: 'READ',
        reads: job.blocks.map((b) => ({
          kind: 'SOURCE',
          blockId: b.blockId,
          expectedArtifactHash: b.artifactHash,
          offsetBytes: 0,
          maxBytes: 8192,
          purpose: 'Read exact memory and settled evidence',
        })),
      });
      const second = e.nextManager(job.id);
      expect(second.execution).not.toBeNull();
      const loaded = e.store.getRecord<any>('runtime-context-view', second.execution!.operationId);
      const ref = loaded.sources.find(
        (s: any) => s.artifactHash === memory.version && s.exposure === 'CONTENT',
      );
      settle(e, second.execution!, {
        version: 1,
        jobId: job.id,
        snapshotHash: job.snapshotHash,
        action: 'PROPOSE',
        selection: [],
        summaries: [],
        gaps: [],
        memoryUpdates: [
          {
            key: memory.key,
            content: 'Corrected memory with explicit scope',
            sources: [{ id: ref.id, artifactHash: ref.artifactHash }],
            expectedVersion: memory.version,
            disposition: 'REMEMBER',
            conditions: [{ name: 'mode', value: 'numeric' }],
          },
        ],
        compaction: { mode: 'KEEP' },
        reason: 'Incremental correction from the source',
      });
      expect(e.manager.get(job.id).state).toBe('PUBLISHED');
      expect(e.task().status).toBe('ACCEPTED');
      expect(e.store.getRecord<any>('user-run', e.runId).state).toBe('STOPPED');
      expect(e.store.getRecord<any>('task-memory', memory.id).content).toContain('Corrected');
      const latest = e.store.getRecord<any>('task-memory', memory.id);
      expect(
        new TaskMemoryAuthority(e.store, e.artifacts).readable(
          e.task(),
          null,
          latest.id,
          latest.version,
        ),
      ).toBe(true);
      expect(e.nextManager(job.id).job.state).toBe('PUBLISHED');
    },
  );
  it('creates a versioned procedure candidate from a source actually read by maintenance', () => {
    const e = setup(),
      memory = memoryNote(e);
    e.engine.userMemoryControl({
      taskId: e.taskId,
      expectedRevision: e.task().revision,
      action: { kind: 'CREATE_V4_POLICY' },
    });
    const policy = new HarnessPolicyAuthority(e.store, e.artifacts)
      .list()
      .find((p) => p.manifest.version === 4)!;
    const binding = e.store.getRecord<any>('runtime-run-policy', e.runId);
    e.store.putRecord('runtime-run-policy', e.runId, { ...binding, policyHash: policy.hash });
    const job = e.engine.memoryMaintenanceNext({
      taskId: e.taskId,
      ownerEpoch: e.task().ownerEpoch,
    })!;
    const first = e.nextManager(job.id);
    settle(e, first.execution!, {
      version: 1,
      jobId: job.id,
      snapshotHash: job.snapshotHash,
      action: 'READ',
      reads: job.blocks.map((b) => ({
        kind: 'SOURCE',
        blockId: b.blockId,
        expectedArtifactHash: b.artifactHash,
        offsetBytes: 0,
        maxBytes: 8192,
        purpose: 'Read process evidence',
      })),
    });
    const second = e.nextManager(job.id),
      definition = projectTestProcedure(
        e.artifacts.put('reviewed node environment').hash,
        memory.version,
        ['node', '--test'],
      );
    settle(e, second.execution!, {
      version: 1,
      jobId: job.id,
      snapshotHash: job.snapshotHash,
      action: 'PROPOSE',
      selection: [],
      summaries: [],
      gaps: [],
      memoryUpdates: [],
      procedureProposals: [definition],
      compaction: { mode: 'KEEP' },
      reason: 'Retain an executable candidate for later validation',
    });
    expect(e.manager.get(job.id).state).toBe('PUBLISHED');
    const receipt = e.store.getRecord<any>('context-publication', job.id).procedureReceipts[0];
    expect(receipt.state).toBe('CANDIDATE');
    expect(
      new ProcedureAuthority(e.store, e.artifacts).read(e.task(), null, receipt.version).status,
    ).toBe('OK');
    expect(e.store.listRecords('execution-job')).toEqual([]);
  });
  it('uses the real embedding auxiliary protocol for memory and caches the query result', () => {
    const e = setup('SINGLE', true, true),
      a = memoryNote(e, 'uncommon-relation'),
      b = memoryNote(e, 'recent-value');
    const issued = e.nextRoot(),
      job = e.manager.get(issued.contextJobId!);
    const search = {
      kind: 'MEMORY_QUERY' as const,
      mode: 'HYBRID' as const,
      query: 'uncommon',
      limit: 2,
      purpose: 'Find relationship',
    };
    const retrieval = new MemoryQueryAuthority(e.store, e.artifacts);
    const index = retrieval.prepare(e.task(), job, search)!;
    expect(index.kind).toBe('EMBED_INDEX');
    retrieval.accept(job, index, 'index-receipt', {
      vectors: index.request.embedding!.input.map((_, i) => (i === 0 ? [1, 0] : [0, 1])),
    });
    const query = retrieval.prepare(e.task(), job, search)!;
    expect(query.kind).toBe('EMBED_QUERY');
    retrieval.accept(job, query, 'query-receipt', { vectors: [[1, 0]] });
    expect(retrieval.prepare(e.task(), job, search)).toBeNull();
    expect(
      retrieval
        .result(e.task(), job, search)
        .map((m) => m.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
  });
});
function settle(e: Env, execution: ModelExecutionRecord, reply: unknown) {
  const lease = e.resources.credential(execution.config.id, execution.config.revision)!;
  if (
    e.engine.view(e.taskId).operations.find((o) => o.id === execution.operationId)?.status ===
    'ADMITTED'
  )
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.task().ownerEpoch,
      operationId: execution.operationId,
      credentialLease: {
        apiConnectionId: lease.apiConnectionId,
        credentialGeneration: lease.credentialGeneration,
        quotaGroupId: lease.quotaGroupId,
      },
    });
  const candidate = e.artifacts.put(canonicalJson(reply)),
    stream = e.artifacts.put('Offline fixture evidence');
  e.engine.modelResult(
    {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.task().ownerEpoch,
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
}
const noChange = (job: ContextJob) => ({
  version: 1,
  jobId: job.id,
  snapshotHash: job.snapshotHash,
  action: 'NO_CHANGE',
  reason: 'Current evidence is sufficient for the next step.',
});
const propose = (job: ContextJob, extra: Record<string, unknown> = {}) => ({
  version: 1,
  jobId: job.id,
  snapshotHash: job.snapshotHash,
  action: 'PROPOSE',
  selection: [],
  summaries: [],
  gaps: [],
  memoryUpdates: [],
  compaction: { mode: 'KEEP' },
  reason: 'Continue with recorded evidence',
  ...extra,
});
function bindText(e: Env, documents: Array<{ path: string; text: string }>) {
  const createdAt = new Date().toISOString(),
    catalog = getExpectedKnowledgeCatalog();
  const docs = documents.map((d) => {
    const a = e.artifacts.put(d.text);
    return {
      id: createHash('sha256').update(d.path).digest('hex'),
      path: d.path,
      title: d.path,
      artifactHash: a.hash,
      size: a.size,
      mediaType: 'text/plain',
      provenance: 'user-imported-text',
      extractor: 'utf8-identity-v1',
    };
  });
  const generationHash = e.artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'knowledge-generation',
      collectionId: 'papers',
      label: 'Papers',
      createdAt,
      previousGenerationHash: null,
      sourceManifestHash: e.artifacts.put('{}').hash,
      consistency: 'per-file-capture',
      indexVersion: 'unicode-block-bm25-v2',
      documents: docs,
      totalBytes: docs.reduce((n, d) => n + d.size, 0),
      excludedCount: 0,
      partial: false,
    }),
  ).hash;
  e.engine.knowledgeRegister({
    summary: {
      id: 'papers',
      label: 'Papers',
      generationHash,
      previousGenerationHash: null,
      createdAt,
      documentCount: docs.length,
      totalBytes: docs.reduce((n, d) => n + d.size, 0),
      excludedCount: 0,
      partial: false,
      profile: catalog.profile,
    },
    catalog,
  });
  const next = bindRegistered(e, 'papers', generationHash);
  return { ...next, docs, generationHash };
}
function bindRegistered(e: Env, collectionId: string, generationHash: string) {
  e.engine.userBindKnowledge({
    taskId: e.taskId,
    expectedRevision: e.task().revision,
    collectionId,
    generationHash,
  });
  e.engine.userStart({ taskId: e.taskId, expectedRevision: e.task().revision, maxSteps: 10 });
  const runId = e.engine.userGet({ taskId: e.taskId })!.run!.id;
  return {
    runId,
    next: () =>
      e.engine.userNextTurn({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.task().ownerEpoch,
        runId,
      }),
  };
}
function readyManager(e: Env, jobId: string) {
  for (let i = 0; i < 40; i++) {
    const next = e.nextManager(jobId);
    if (
      next.execution ||
      next.render ||
      ['FALLBACK', 'NO_CHANGE', 'PUBLISHED'].includes(next.job.state)
    )
      return next;
  }
  throw Error('CONTEXT_DID_NOT_ADVANCE');
}

describe('batch 2 tool and memory runtime', () => {
  it('changes the comparison initial state when indexed input changes despite identical prompt and environment', () => {
    const e = setup('SINGLE', false),
      trials = new EvaluationTrialAuthority(e.store, e.artifacts);
    const objects = new ObjectAuthority(e.store, e.artifacts);
    const original = trials.initialState(e.taskId),
      full = trials.initialState(e.taskId, true);
    const content = e.artifacts.put('{"values":[10,20]}').hash;
    objects.index(e.task(), null, 'input', content, 'dataset', 'values.json');
    expect(trials.initialState(e.taskId)).toBe(original);
    const changed = trials.initialState(e.taskId, true);
    expect(changed).not.toBe(full);
    expect(JSON.parse(e.artifacts.read(changed).toString('utf8')).objects).toContainEqual({
      scopeId: null,
      kind: 'dataset',
      label: 'values.json',
      version: content,
    });
  });
  it('keeps an explicitly selected v6 recipe out of an active run and freezes it in the next authorization', () => {
    const e = setup('SINGLE', false),
      policies = new HarnessPolicyAuthority(e.store, e.artifacts);
    const current = policies.current(e.taskId).hash;
    const legacyTask = e.task();
    legacyTask.allowedCapabilities = legacyTask.allowedCapabilities.filter(
      (n) => n !== 'context.inspect',
    );
    e.store.putRecord('task', e.taskId, legacyTask);
    e.engine.userMemoryControl({
      taskId: e.taskId,
      expectedRevision: e.task().revision,
      action: { kind: 'CREATE_V6_POLICY' },
    });
    const policy = policies.list().find((p) => p.manifest.version === 6)!;
    policies.select(e.taskId, policy.hash, true);
    expect(policies.current(e.taskId).hash).toBe(current);
    e.engine.userStop({
      taskId: e.taskId,
      expectedRunId: e.runId,
      expectedOwnerEpoch: e.task().ownerEpoch,
      action: 'INTERRUPT',
    });
    e.engine.userStart({ taskId: e.taskId, expectedRevision: e.task().revision, maxSteps: 5 });
    expect(policies.current(e.taskId).hash).toBe(policy.hash);
    expect(e.task().allowedCapabilities).toContain('context.inspect');
    expect(policies.baseline('SINGLE').hash).toBe(current);
  });
  it.each(['PAIRED', 'KEEP', 'REBASE'] as const)(
    'retains %s history through provider-native sessions without changing a saved exchange',
    (history) => {
      for (const provider of ['openai', 'anthropic', 'google'] as const) {
        const e = setup('SINGLE', false),
          base = batch2Policy(e).manifest as any;
        batch2Policy(e, { contextReuse: { ...base.contextReuse, history } });
        const native = new NativeSessionAuthority(e.store, e.artifacts);
        const binding = {
          provider,
          model: 'fixture',
          adapterProfile: 'native-client-tools-v1',
          revision: 1,
        } as RealModelBinding;
        const packet = { rootAuthority: { goal: 'Continue current work' } };
        const context = {
          prompt: 'Instructions\nBEGIN_TASK_PACKET\n' + canonicalJson(packet) + '\nEND_TASK_PACKET',
          manifest: {},
        };
        const prepare = (operationId: string) =>
          native.prepare({
            task: e.task(),
            scopeId: null,
            scopeEpoch: e.task().ownerEpoch,
            turnId: operationId,
            operationId,
            binding,
            prompt: context.prompt,
            contextArtifactHash: e.artifacts.put(canonicalJson(context)).hash,
            maxOutputTokens: 256,
            inputCeiling: 96000,
          });
        const first = prepare('history-first');
        const items =
          provider === 'openai'
            ? [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: 'Original trajectory marker' }],
                },
              ]
            : provider === 'anthropic'
              ? [{ type: 'text', text: 'Original trajectory marker' }]
              : [{ role: 'model', parts: [{ text: 'Original trajectory marker' }] }];
        const completion = e.artifacts.put(
          canonicalJson({ version: 1, provider, items, calls: [] }),
        ).hash;
        native.commit(
          {
            operationId: 'history-first',
            nativeSessionId: first.sessionId,
            binding,
            config: { provider },
          } as ModelExecutionRecord,
          completion,
        );
        const second = prepare('history-second');
        expect(
          canonicalJson(second.request.native!.body).includes('Original trajectory marker'),
        ).toBe(history !== 'REBASE');
        expect(e.artifacts.read(completion).toString('utf8')).toContain(
          'Original trajectory marker',
        );
      }
    },
  );
  it('ranks the whole visible procedure set before truncating and filters condition, tool and environment failures', () => {
    const e = setup('SINGLE', false),
      source = memoryNote(e);
    batch2Policy(e);
    const authority = new ProcedureAuthority(e.store, e.artifacts),
      environmentHash = e.artifacts.put('catalog environment').hash;
    e.store.putRecord('user-execution-grant', e.taskId, { state: 'ACTIVE', environmentHash });
    const versions = Array.from({ length: 24 }, (_, i) => {
      const definition = {
        ...projectTestProcedure(environmentHash, source.sources[0]!.artifactHash, [
          'node',
          '--test',
        ]),
        key: 'catalog-' + i,
        title: 'Repeated tests ' + i,
      };
      const version = authority.propose(e.task(), null, source.operationId, [definition])[0]!
        .version;
      // Selector fixture: publication/checker behavior itself is covered by independent-case tests.
      const p = e.store.getRecord<any>('procedure', version);
      e.store.putRecord('procedure', version, {
        ...p,
        state: 'PUBLISHED',
        validation: { level: 'INDEPENDENT_CASES_V1', checkerHash: environmentHash },
      });
      return version;
    }).sort();
    const target = versions[0]!;
    const query = {
      query: e.store.getRecord<any>('procedure', target).definition.key,
      purpose: 'METHOD' as const,
      conditions: [{ name: 'testCommandReviewed', value: 'true' }],
    };
    const allowed = ['procedures.apply', 'workspace.run'];
    expect(authority.cards(e.task(), null).some((p) => p.version === target)).toBe(false);
    const cards = authority.catalog(e.task(), null, query, allowed).cards;
    expect(cards[0]?.version).toBe(target);
    expect(cards[0]).not.toHaveProperty('code');
    expect(
      authority.catalog(
        e.task(),
        null,
        { ...query, conditions: [{ name: 'testCommandReviewed', value: 'false' }] },
        allowed,
      ).cards,
    ).toEqual([]);
    expect(authority.catalog(e.task(), null, query, ['procedures.apply']).cards).toEqual([]);
    e.store.putRecord('user-execution-grant', e.taskId, {
      state: 'ACTIVE',
      environmentHash: e.artifacts.put('changed environment').hash,
    });
    expect(authority.catalog(e.task(), null, query, allowed).cards).toEqual([]);
    expect(authority.catalog(e.task(), null, query, [], [target]).cards[0]?.version).toBe(target);
  });
  it.each(['INCREMENTAL', 'REBUILD', 'RESELECT', 'REOPEN'] as const)(
    'keeps %s management stable until a solver turn and applies its frozen reselection policy',
    (selection) => {
      const e = setup();
      const base = batch2Policy(e).manifest as any;
      batch2Policy(e, { contextReuse: { ...base.contextReuse, selection } });
      const queued = e.nextRoot();
      expect(e.nextRoot().contextJobId).toBe(queued.contextJobId);
      const managed = e.nextManager(queued.contextJobId!);
      settle(e, managed.execution!, noChange(managed.job));
      const first = e.nextRoot();
      expect(first.execution).not.toBeNull();
      const frontier = {
        summary: 'Continue',
        nextSteps: [e.store.getRecord<any>('user-root', e.taskId).goal],
        unresolved: [],
      };
      settle(e, first.execution!, {
        version: 1,
        kind: 'progress',
        message: 'Continue with the same decision',
        frontier,
      });
      const second = e.nextRoot();
      if (selection === 'INCREMENTAL') expect(second.execution).not.toBeNull();
      else {
        expect(second.contextJobId).toBeTruthy();
        expect(second.contextJobId).not.toBe(queued.contextJobId);
        const next = e.nextManager(second.contextJobId!);
        expect(next.job.selectionEpoch).toBeGreaterThan(managed.job.selectionEpoch!);
        settle(e, next.execution!, noChange(next.job));
        expect(e.nextRoot().execution).not.toBeNull();
      }
    },
  );
  it('reopens beyond an exhausted lexical top-k and reads a decisive footnote through SOURCE', () => {
    const e = setup(),
      library = bindText(e, [
        {
          path: '00-main.txt',
          text: 'latency latency latency 10 ms and 20 ms. The unfiltered mean is 15 ms.',
        },
        {
          path: '01-footnote.txt',
          text: 'Warmup observations are excluded. The observation with value 20 is warmup. The corrected mean is 10 ms.',
        },
      ]);
    const base = batch2Policy(e).manifest as any;
    batch2Policy(e, { contextReuse: { ...base.contextReuse, selection: 'REOPEN' } });
    let turn = e.nextManager(library.next().contextJobId!);
    const search = {
      kind: 'KNOWLEDGE_SEARCH',
      collectionId: 'papers',
      mode: 'LEXICAL',
      query: 'latency',
      limit: 1,
      purpose: 'Resolve excluded sample gap',
      gapId: 'warmup',
    };
    settle(e, turn.execution!, {
      version: 1,
      jobId: turn.job.id,
      snapshotHash: turn.job.snapshotHash,
      action: 'READ',
      reads: [search, search],
    });
    turn = readyManager(e, turn.job.id);
    expect(turn.job.reads.some((r) => r.content.includes('unfiltered mean'))).toBe(true);
    const feedback = JSON.parse(turn.job.feedback!);
    expect(feedback.search.broadenedDirectory).toBe(true);
    const footnote = feedback.search.directory.find(
      (b: any) => b.document.documentId === library.docs[1]!.id,
    );
    expect(footnote).toBeTruthy();
    expect(turn.job.reads.some((r) => r.content.includes('corrected mean'))).toBe(false);
    settle(e, turn.execution!, {
      version: 1,
      jobId: turn.job.id,
      snapshotHash: turn.job.snapshotHash,
      action: 'READ',
      reads: [
        {
          kind: 'SOURCE',
          blockId: footnote.blockId,
          expectedArtifactHash: footnote.artifactHash,
          purpose: 'Verify the exclusion rule',
          offsetBytes: footnote.offsetBytes,
          maxBytes: 4096,
        },
      ],
    });
    turn = readyManager(e, turn.job.id);
    expect(
      turn.job.reads.some((r) => r.content.includes('corrected mean is 10 ms')),
      canonicalJson({
        reason: turn.job.reason,
        state: turn.job.state,
        feedback: turn.job.feedback,
        reads: turn.job.reads.map((r) => r.content),
        footnote,
      }),
    ).toBe(true);
  });
  it('expands only future root surfaces and preserves grants, native schemas and operation identity', () => {
    const e = setup('SINGLE', false);
    const policy = batch2Policy(e, { toolSurface: { mode: 'DISCOVER', coreTools: [] } });
    const first = e.nextRoot(),
      surfaces = new ToolSurfaceAuthority(e.store, e.artifacts);
    const packet = contextParts(
      JSON.parse(e.artifacts.read(first.execution!.contextArtifactHash!).toString('utf8')),
    ).packet;
    expect(packet.toolSurface.advertisedTools).toEqual(['context.inspect', 'tools.discover']);
    expect(() => surfaces.assertIssued(first.execution!.operationId, 'objects.list')).toThrow(
      'Discover',
    );
    settle(e, first.execution!, {
      version: 1,
      kind: 'tool',
      message: 'Expand the object directory',
      frontier: { summary: 'Inspect objects', nextSteps: ['List objects'], unresolved: [] },
      tool: { name: 'tools.discover', arguments: { names: ['objects.list', 'workspace.run'] } },
    });
    const tool = e.engine.userToolNext({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.task().ownerEpoch,
    });
    expect(tool.request?.state).toBe('SUCCEEDED');
    const second = e.nextRoot();
    const expanded = contextParts(
      JSON.parse(e.artifacts.read(second.execution!.contextArtifactHash!).toString('utf8')),
    ).packet;
    expect(expanded.toolSurface.advertisedTools).toContain('objects.list');
    expect(expanded.toolSurface.advertisedTools).not.toContain('workspace.run');
    expect(expanded.toolSurface.capabilityHash).toBe(packet.toolSurface.capabilityHash);
    expect(expanded.toolSurface.surfaceHash).not.toBe(packet.toolSurface.surfaceHash);
    expect(() => surfaces.assertIssued(first.execution!.operationId, 'objects.list')).toThrow();
    expect(() =>
      surfaces.assertIssued(second.execution!.operationId, 'objects.list'),
    ).not.toThrow();
    const facts = executionRoleFacts(e.store, e.artifacts, e.task(), second.execution!);
    expect(facts.surfaceHash).toBe(expanded.toolSurface.surfaceHash);
    expect(facts.contextPolicyHash).toBe(policy.hash);
    for (const provider of ['openai', 'anthropic', 'google'] as const) {
      const body = buildNativeConversation({
        provider,
        prompt: 'Continue',
        instructions: 'Use issued tools',
        maxOutputTokens: 256,
        toolSchema: expanded.availableToolCallSchema,
        exchanges: [],
      });
      expect(JSON.stringify(body.native!.body)).toContain('objects.list');
      expect(JSON.stringify(body.native!.body)).not.toContain('workspace.run');
    }
    const narrowed = surfaces.prepare(
      { ...e.task(), authorizationVersion: e.task().authorizationVersion + 1 },
      null,
      ['tools.discover', 'context.inspect'],
    )!;
    expect(narrowed.advertisedTools).not.toContain('objects.list');
    const restored = new ToolSurfaceAuthority(e.store, e.artifacts).prepare(
      e.task(),
      null,
      packet.toolSurface.grantedTools,
    )!;
    expect(restored.advertisedTools).toContain('objects.list');
  });
  it('holds atomic grants equal for DIRECT, DISCOVER and PROGRAM and excludes worker execution effects at an Ultra root', () => {
    const e = setup('SINGLE', false),
      base = batch2Policy(e).manifest as any;
    const granted = [
      'tools.discover',
      'context.inspect',
      'objects.list',
      'objects.read',
      'objects.assess',
      'workspace.run',
    ];
    const surfaces = ['DIRECT', 'DISCOVER', 'PROGRAM'].map((mode) => {
      batch2Policy(e, { toolSurface: { mode, coreTools: [] } });
      return new ToolSurfaceAuthority(e.store, e.artifacts).prepare(e.task(), null, granted)!;
    });
    expect(new Set(surfaces.map((s) => s.capabilityHash)).size).toBe(1);
    expect(new Set(surfaces.map((s) => s.surfaceHash)).size).toBe(3);
    expect(surfaces[2]!.advertisedTools).toContain('workspace.run');
    expect(surfaces[2]!.advertisedTools).not.toContain('objects.read');
    expect(surfaces[2]!.grantedTools).toContain('objects.read');
    const ultra = setup('ULTRA', false);
    batch2Policy(ultra, { memoryLearning: base.memoryLearning });
    const issued = ultra.nextRoot();
    const packet = contextParts(
      JSON.parse(ultra.artifacts.read(issued.execution!.contextArtifactHash!).toString('utf8')),
    ).packet;
    expect(packet.toolSurface.grantedTools).not.toContain('procedures.apply');
    expect(packet.toolSurface.grantedTools).not.toContain('objects.transform');
    expect(packet.toolSurface.grantedTools).not.toContain('workspace.run');
  });
  it('keeps worker expansions private and exposes a caller-bound metadata-only context inspection', () => {
    const e = setup('ULTRA', false);
    batch2Policy(e, { toolSurface: { mode: 'DISCOVER', coreTools: [] } });
    const a = batch2Worker(e, 'batch2-a'),
      b = batch2Worker(e, 'batch2-b');
    const first = a.next();
    const packet = contextParts(
      JSON.parse(e.artifacts.read(first.execution!.contextArtifactHash!).toString('utf8')),
    ).packet;
    const surfaces = new ToolSurfaceAuthority(e.store, e.artifacts);
    surfaces.expand(e.task(), a.scope.id, a.scope.allowedTools, ['objects.list']);
    expect(surfaces.prepare(e.task(), a.scope.id, a.scope.allowedTools)!.advertisedTools).toContain(
      'objects.list',
    );
    expect(
      surfaces.prepare(e.task(), b.scope.id, b.scope.allowedTools)!.advertisedTools,
    ).not.toContain('objects.list');
    expect(() => surfaces.assertIssued(first.execution!.operationId, 'objects.list')).toThrow();
    const inspector = new ContextInspectionAuthority(e.store, e.artifacts);
    const result = inspector.inspect(e.task(), a.scope.id, first.execution!.operationId, 0, 16);
    expect(result.payload.sources.length).toBeLessThanOrEqual(16);
    expect(Buffer.byteLength(canonicalJson(result))).toBeLessThanOrEqual(8192);
    expect(result.payload.sources.every((s) => !('content' in s))).toBe(true);
    expect(() =>
      inspector.inspect(e.task(), b.scope.id, first.execution!.operationId, 0, 16),
    ).toThrow();
    expect(packet.toolSurface.grantedTools).toEqual([...new Set(a.scope.allowedTools)].sort());
    e.store.putRecord('cluster-scope', a.scope.id, {
      ...e.store.getRecord<any>('cluster-scope', a.scope.id),
      epoch: a.scope.epoch + 1,
    });
    expect(() =>
      inspector.inspect(e.task(), a.scope.id, first.execution!.operationId, 0, 16),
    ).toThrow('current');
  });
  it('delivers private worker proposal receipts, discovery results and exact procedure reads through the normal worker loop', () => {
    const e = setup('ULTRA', false);
    batch2Policy(e, { toolSurface: { mode: 'DISCOVER', coreTools: [] } });
    const worker = batch2Worker(e, 'private-procedure'),
      sibling = batch2Worker(e, 'other-procedure');
    const first = worker.next(),
      source = e.store.getRecord<any>('runtime-context-view', first.execution!.operationId)
        .sources[0];
    const definition = projectTestProcedure(
      e.artifacts.put('worker environment').hash,
      source.artifactHash,
      ['node', '--test'],
    );
    settle(e, first.execution!, {
      version: 1,
      kind: 'tool',
      message: 'Expand exact procedure read',
      frontier: {
        summary: 'Validate a private proposal',
        nextSteps: ['Read its version'],
        unresolved: [],
      },
      procedureProposals: [definition],
      tool: {
        name: 'tools.discover',
        arguments: { names: ['procedures.read', 'context.inspect'] },
      },
    });
    e.engine.clusterObserve({ taskId: e.taskId, operationId: first.execution!.operationId });
    const second = worker.next();
    const procedure = e.store.listRecords<any>('procedure')[0];
    expect(procedure.scopeId).toBe(worker.scope.id);
    const packet = contextParts(
      JSON.parse(e.artifacts.read(second.execution!.contextArtifactHash!).toString('utf8')),
    ).packet;
    expect(packet.procedures.receipts[0].version).toBe(procedure.version);
    expect(packet.toolSurface.advertisedTools).toContain('procedures.read');
    const authority = new ProcedureAuthority(e.store, e.artifacts);
    expect(
      authority.catalog(e.task(), null, { query: 'tests', purpose: 'METHOD' }, []).receipts,
    ).toEqual([]);
    expect(
      authority.catalog(
        e.task(),
        sibling.scope.id,
        { query: 'tests', purpose: 'METHOD' },
        [],
        [procedure.version],
      ).cards,
    ).toEqual([]);
    settle(e, second.execution!, {
      version: 1,
      kind: 'tool',
      message: 'Read the private candidate',
      frontier: { summary: 'Check applicability', nextSteps: ['Validate'], unresolved: [] },
      tool: { name: 'procedures.read', arguments: { version: procedure.version, maxBytes: 8192 } },
    });
    e.engine.clusterObserve({ taskId: e.taskId, operationId: second.execution!.operationId });
    const third = worker.next();
    expect(
      e.store.getRecord<any>('runtime-context-view', third.execution!.operationId).sources,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'procedure',
          artifactHash: procedure.version,
          exposure: 'CONTENT',
        }),
      ]),
    );
    settle(e, third.execution!, {
      version: 1,
      kind: 'candidate',
      message: 'A locally inspected method, still unvalidated',
      frontier: { summary: 'Return for root review', nextSteps: [], unresolved: [] },
    });
    e.engine.clusterObserve({ taskId: e.taskId, operationId: third.execution!.operationId });
    worker.next();
    const candidates = new CandidateAuthority(e.store, e.artifacts);
    expect(
      candidates
        .versions(e.taskId)
        .some((c) =>
          c.readSet.some((d) => d.kind === 'procedure' && d.version === procedure.version),
        ),
    ).toBe(true);
  });
  it('returns procedure proposal receipts through normal turns and only records body disclosure after read', () => {
    const e = setup('SINGLE', false);
    memoryNote(e, 'procedure-source');
    batch2Policy(e);
    const first = e.nextRoot();
    const view = e.store.getRecord<any>('runtime-context-view', first.execution!.operationId);
    const source = view.sources.find((s: any) => s.exposure === 'CONTENT');
    const definition = projectTestProcedure(
      e.artifacts.put('test environment').hash,
      source.artifactHash,
      ['node', '--test'],
    );
    settle(e, first.execution!, {
      version: 1,
      kind: 'progress',
      message: 'Propose a reusable test command',
      frontier: {
        summary: 'Validate candidate',
        nextSteps: ['Read the proposed version'],
        unresolved: [],
      },
      procedureProposals: [definition],
    });
    const procedure = e.store.listRecords<any>('procedure')[0];
    const second = e.nextRoot();
    const packet = contextParts(
      JSON.parse(e.artifacts.read(second.execution!.contextArtifactHash!).toString('utf8')),
    ).packet;
    expect(packet.procedures.receipts).toEqual([
      { version: procedure.version, codeHash: procedure.codeHash, state: 'CANDIDATE' },
    ]);
    const references = e.store
      .getRecord<any>('runtime-context-view', second.execution!.operationId)
      .sources.filter((s: any) => s.kind === 'procedure');
    expect(references.length).toBeGreaterThan(0);
    expect(references.every((s: any) => s.exposure === 'REFERENCE')).toBe(true);
    settle(e, second.execution!, {
      version: 1,
      kind: 'tool',
      message: 'Read the exact candidate version',
      frontier: { summary: 'Read first', nextSteps: ['Check applicability'], unresolved: [] },
      tool: { name: 'procedures.read', arguments: { version: procedure.version, maxBytes: 8192 } },
    });
    expect(
      e.engine.userToolNext({ id: randomUUID(), taskId: e.taskId, ownerEpoch: e.task().ownerEpoch })
        .request?.state,
    ).toBe('SUCCEEDED');
    const third = e.nextRoot();
    expect(
      e.store.getRecord<any>('runtime-context-view', third.execution!.operationId).sources,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'procedure',
          artifactHash: procedure.version,
          exposure: 'CONTENT',
        }),
      ]),
    );
    settle(e, third.execution!, {
      version: 1,
      kind: 'progress',
      message: 'Use normal tools for the changed conditions',
      frontier: {
        summary: 'Candidate remains unverified',
        nextSteps: ['Inspect current requirements'],
        unresolved: [],
      },
      procedureDeclines: [
        { version: procedure.version, reason: 'Current test command is not independently checked' },
      ],
    });
    expect(e.store.listRecords('procedure-decline')).toHaveLength(1);
    expect(() =>
      new ProcedureAuthority(e.store, e.artifacts).decline(
        e.task(),
        'other-worker',
        third.execution!.operationId,
        [{ version: procedure.version, reason: 'Not visible' }],
      ),
    ).toThrow();
  });
  it('shares READY vectors across workers with identical grants while keeping queries and narrow indexes private', () => {
    const e = setup('ULTRA', true, true);
    const library = bindText(e, [
      { path: '00-units.txt', text: 'Latency unit is ms.' },
      { path: '01-exclude.txt', text: 'The warmup record must be excluded.' },
    ]);
    const original = batch2Policy(e).manifest as any;
    batch2Policy(e, { contextReuse: { ...original.contextReuse, sharedKnowledge: true } });
    const a = batch2Worker(e, 'vector-a'),
      b = batch2Worker(e, 'vector-b');
    const jobA = e.nextManager(a.next().contextJobId!).job;
    const jobB = e.nextManager(b.next().contextJobId!).job;
    const retrieval = new ContextRetrievalAuthority(e.store, e.artifacts),
      binding = jobA.knowledgeBindings[0]!;
    const search = {
      kind: 'KNOWLEDGE_SEARCH' as const,
      collectionId: 'papers',
      mode: 'HYBRID' as const,
      query: 'unit',
      limit: 1,
      purpose: 'Find units',
    };
    let auxiliary = retrieval.prepare(e.task(), jobA, binding, search)!;
    while (auxiliary.kind === 'EMBED_INDEX') {
      retrieval.accept(jobA, auxiliary, randomUUID(), {
        vectors: auxiliary.request.embedding!.input.map(() => [1, 0]),
      });
      auxiliary = retrieval.prepare(e.task(), jobA, binding, search)!;
    }
    retrieval.accept(jobA, auxiliary, 'query-a', { vectors: [[1, 0]] });
    const searchB = { ...search, query: 'warmup excluded', purpose: 'Find exclusions' };
    const reused = retrieval.prepare(e.task(), jobB, binding, searchB)!;
    expect(reused.kind).toBe('EMBED_QUERY');
    expect(reused.metadata.indexId).toBe(auxiliary.metadata.indexId);
    expect(reused.metadata.resultKey).not.toBe(auxiliary.metadata.resultKey);
    expect(() => retrieval.result(jobB, binding, search)).toThrow('not completed');
    retrieval.accept(jobB, reused, 'query-b', { vectors: [[0, 1]] });
    expect(retrieval.result(jobA, binding, search).hits[0]!.documentId).toBe(library.docs[0]!.id);
    expect(retrieval.result(jobB, binding, searchB).hits[0]!.documentId).toBe(library.docs[1]!.id);
    const narrow = { ...binding, documentIds: [library.docs[0]!.id] };
    expect(retrieval.prepare(e.task(), jobB, narrow, searchB)!.kind).toBe('EMBED_INDEX');
    expect(
      e.store.getRecord<any>('runtime-context-view', jobB.operationId!)?.sources ?? [],
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          exposure: 'CONTENT',
          artifactHash: library.docs[0]!.artifactHash,
        }),
      ]),
    );
    const changed = { ...jobB, authorizationVersion: jobB.authorizationVersion + 1 };
    expect(() => retrieval.prepare(e.task(), changed, binding, searchB)).toThrow(
      'current consumer',
    );
  });
});

describe('event context manager integration', () => {
  it.each(['research', 'general'] as const)(
    'applies %s ranking to lexical and hybrid results on a v2 collection',
    (mode) => {
      const e = setup('SINGLE', true, true, mode);
      const library = bindText(e, [
        { path: 'other.txt', text: 'Separate note.' },
        { path: 'paper.txt', text: 'LoopTransformer信号分类' },
      ]);
      const job = e.nextManager(library.next().contextJobId!).job;
      const retrieval = new ContextRetrievalAuthority(e.store, e.artifacts);
      const binding = job.knowledgeBindings[0]!;
      const search = {
        kind: 'KNOWLEDGE_SEARCH' as const,
        collectionId: 'papers',
        mode: 'HYBRID' as const,
        query: 'LoopTransformer',
        limit: 2,
        purpose: 'Find passages',
      };
      const lexical = retrieval.result(job, binding, { ...search, mode: 'LEXICAL' });
      expect(lexical.hits).toHaveLength(mode === 'research' ? 1 : 0);
      const index = retrieval.prepare(e.task(), job, binding, search)!;
      retrieval.accept(job, index, 'indexed', {
        vectors: index.request.embedding!.input.map((text) =>
          text === 'Separate note.' ? [1, 0] : [0, 1],
        ),
      });
      const query = retrieval.prepare(e.task(), job, binding, search)!;
      retrieval.accept(job, query, 'queried', { vectors: [[1, 0]] });
      expect(retrieval.result(job, binding, search).hits[0]!.path).toBe(
        mode === 'research' ? 'paper.txt' : 'other.txt',
      );
    },
  );
  it('preflights paid batches, resumes only accepted rows and reuses one scoped query vector', () => {
    const e = setup('SINGLE', true, true);
    const chunks = Array.from({ length: 11 }, (_, i) => 'torque ' + i + '\n');
    const text = chunks.join('\n');
    const lib = bindText(e, [
      { path: 'a.txt', text },
      { path: 'alias.txt', text },
      { path: 'b.txt', text: chunks[0]! + '\nunique tail\n' },
    ]);
    const job = e.nextManager(lib.next().contextJobId!).job,
      binding = job.knowledgeBindings[0]!;
    const search = {
      kind: 'KNOWLEDGE_SEARCH' as const,
      mode: 'HYBRID' as const,
      collectionId: 'papers',
      purpose: 'Verify pressure',
      query: 'torque',
      limit: 3,
    };
    const get = () => new ContextRetrievalAuthority(e.store, e.artifacts);
    const task = e.task();
    expect(() =>
      get().prepare(
        { ...task, budgetUnit: 'modelCalls', budgetLimit: task.spent + 3 },
        job,
        binding,
        search,
      ),
    ).toThrow(/call budget/);
    expect(e.store.listRecords('context-semantic-index')).toHaveLength(0);
    const first = get().prepare(task, job, binding, search)!;
    expect(first.request.embedding!.input).toEqual(chunks.slice(0, 8));
    expect(get().prepare(task, job, binding, search)!.id).toBe(first.id);
    const corrupted = structuredClone(first);
    corrupted.request.embedding!.input[0] = 'foreign text';
    const vectors = first.request.embedding!.input.map(() => [1, 0]);
    expect(() => get().accept(job, corrupted, 'unissued', { vectors })).toThrow(/differs/);
    expect(e.store.listRecords('context-semantic-vector')).toHaveLength(0);
    get().accept(job, first, 'part-one', { vectors });
    get().accept(job, first, 'part-one', { vectors });
    const second = get().prepare(task, job, binding, search)!;
    expect(second.request.embedding!.input).toEqual([...chunks.slice(8), 'unique tail\n']);
    expect(() => get().accept(job, first, 'stale-copy', { vectors })).toThrow(/differs/);
    get().accept(job, second, 'part-two', {
      vectors: second.request.embedding!.input.map(() => [0, 1]),
    });
    const query = get().prepare(task, job, binding, search)!;
    expect(query.kind).toBe('EMBED_QUERY');
    expect(() => get().prepare(task, job, binding, { ...search, query: '!!!' })).toThrow(
      /searchable terms/,
    );
    get().accept(job, query, 'query', { vectors: [[0.6, 0.8]] });
    const [cached] = e.store.listRecords<{ result: unknown }>('context-hybrid-result');
    expect(Object.keys(cached!.result as object).sort()).toEqual(['queryVectorHash', 'version']);
    expect(e.store.listRecords('context-semantic-vector')).toHaveLength(12);
    const projected = get().result(job, binding, search, 3);
    expect(projected.hits).toHaveLength(3);
    expect(projected.totalMatches).toBeGreaterThan(3);
    expect(projected.hits).toEqual(get().result(job, binding, search).hits.slice(0, 3));
    expect(get().prepare(task, job, binding, search)).toBeNull();
    expect(get().prepare(task, job, binding, { ...search, query: 'unique' })!.kind).toBe(
      'EMBED_QUERY',
    );
    get().result(job, binding, { ...search, mode: 'LEXICAL' });
    expect(e.store.listRecords('context-lexical-result')).toHaveLength(0);
  });
  it.each(['MISSING', 'BAD_VECTOR', 'FAILED'] as const)(
    'returns original evidence with an explicit lexical fallback after %s',
    (condition) => {
      const e = setup('SINGLE', true, condition !== 'MISSING');
      const lib = bindText(e, [{ path: 'evidence.txt', text: 'torque at 37 Nm is documented.' }]);
      const first = e.nextManager(lib.next().contextJobId!);
      settle(e, first.execution!, {
        version: 1,
        jobId: first.job.id,
        snapshotHash: first.job.snapshotHash,
        action: 'READ',
        reads: [
          {
            kind: 'KNOWLEDGE_SEARCH',
            mode: 'HYBRID',
            collectionId: 'papers',
            query: 'torque',
            limit: 1,
            purpose: 'Read a verified measurement',
          },
        ],
      });
      if (condition !== 'MISSING') {
        const aux = readyManager(e, first.job.id).execution!;
        expect(aux.request.embedding!.input).toHaveLength(1);
        if (condition === 'BAD_VECTOR') settle(e, aux, { vectors: [[0, 0]] });
        else {
          const op = e.store.getRecord<any>('operation', aux.operationId);
          e.store.putRecord('operation', op.id, { ...op, status: 'FAILED' });
        }
      }
      const next = readyManager(e, first.job.id);
      const code = {
        MISSING: 'EMBEDDING_MODEL_REQUIRED',
        BAD_VECTOR: 'EMBEDDING_VECTOR_INVALID',
        FAILED: 'MODEL_FAILED',
      }[condition];
      expect(next.execution!.request.embedding).toBeUndefined();
      expect(next.execution!.request.prompt).toContain('37 Nm');
      expect(next.execution!.request.prompt).toContain(code);
      expect(next.execution!.request.prompt).toContain('fallbackReason');
      expect(e.store.listRecords('context-hybrid-result')).toHaveLength(0);
      expect(e.store.listRecords('context-semantic-vector')).toHaveLength(0);
      if (condition !== 'MISSING')
        expect(e.store.listRecords('context-semantic-index')).toMatchObject([
          { status: 'FAILED', cursor: 0 },
        ]);
    },
  );
  it('isolates semantic indexes by document grant, reuses valid results, and preserves them after a failed rebuild', () => {
    const e = setup('SINGLE', true, true);
    const library = bindText(e, [
      { path: 'allowed.txt', text: 'Authorized torque is 17 Nm.' },
      { path: 'other.txt', text: 'Private unreleased trial outcome.' },
    ]);
    const job = e.nextManager(library.next().contextJobId!).job;
    const retrieval = new ContextRetrievalAuthority(e.store, e.artifacts);
    const binding = job.knowledgeBindings[0]!;
    const search = {
      kind: 'KNOWLEDGE_SEARCH' as const,
      collectionId: 'papers',
      mode: 'HYBRID' as const,
      query: 'torque',
      limit: 2,
      purpose: 'Find calibration',
    };
    const index = retrieval.prepare(e.task(), job, binding, search)!;
    retrieval.accept(job, index, 'indexed', {
      vectors: index.request.embedding!.input.map(() => [1, 0]),
    });
    const query = retrieval.prepare(e.task(), job, binding, search)!;
    retrieval.accept(job, query, 'queried', { vectors: [[1, 0]] });
    expect(
      retrieval.result(job, binding, search).hits.find((h) => h.path === 'other.txt'),
    ).toMatchObject({
      excerpt: 'Private unreleased trial outcome.',
      excerptStartLine: 1,
      excerptEndLine: 1,
    });
    const ready = e.store.listRecords<any>('context-semantic-index')[0];
    expect(ready.status).toBe('READY');
    expect(
      retrieval.prepare(e.task(), { ...job, id: 'subsequent-job' }, binding, search),
    ).toBeNull();
    const narrowed = { ...binding, documentIds: [library.docs[0]!.id] };
    expect(() => retrieval.result(job, narrowed, search)).toThrow('not completed');
    const rebuild = retrieval.prepare(e.task(), job, narrowed, search)!;
    expect(rebuild.request.embedding!.input).toEqual(['Authorized torque is 17 Nm.']);
    expect(() => retrieval.accept(job, rebuild, 'invalid', { vectors: [[1, 0, 0]] })).toThrow();
    expect(e.store.getRecord('context-semantic-index', ready.id)).toEqual(ready);
    retrieval.accept(job, rebuild, 'narrow-index', { vectors: [[1, 0]] });
    const narrowQuery = retrieval.prepare(e.task(), job, narrowed, search)!;
    retrieval.accept(job, narrowQuery, 'narrow-query', { vectors: [[1, 0]] });
    expect(retrieval.result(job, narrowed, search).hits.map((h) => h.documentId)).toEqual([
      library.docs[0]!.id,
    ]);
    expect(e.store.listRecords('context-semantic-index')).toHaveLength(2);
  });
  it.each(['PAUSE', 'UNKNOWN'] as const)(
    'preserves the issued auxiliary operation across reload and handles %s without reissuing it',
    (boundary) => {
      const e = setup('SINGLE', true, true),
        library = bindText(e, [{ path: 'source.txt', text: 'Torque calibration is 17 Nm.' }]);
      const first = e.nextManager(library.next().contextJobId!);
      settle(e, first.execution!, {
        version: 1,
        jobId: first.job.id,
        snapshotHash: first.job.snapshotHash,
        action: 'READ',
        reads: [
          {
            kind: 'KNOWLEDGE_SEARCH',
            collectionId: 'papers',
            mode: 'HYBRID',
            query: 'torque',
            limit: 1,
            purpose: 'Read torque',
          },
        ],
      });
      const issued = readyManager(e, first.job.id);
      const reloaded = new ContextManagementAuthority(e.store, e.artifacts);
      expect(reloaded.get(first.job.id).operationId).toBe(issued.execution!.operationId);
      expect(e.nextManager(first.job.id).execution!.operationId).toBe(
        issued.execution!.operationId,
      );
      if (boundary === 'PAUSE') {
        e.engine.userPause({ taskId: e.taskId, expectedRevision: e.task().revision });
        expect(e.manager.get(first.job.id).state).toBe('STALE');
        expect(e.store.getRecord<any>('operation', issued.execution!.operationId)).toMatchObject({
          status: 'CANCELLED',
          actualCost: 0,
        });
      } else {
        const op = e.store.getRecord<any>('operation', issued.execution!.operationId);
        e.store.putRecord('operation', op.id, { ...op, status: 'UNKNOWN' });
        expect(e.nextManager(first.job.id).job.state).toBe('RECOVERY_REQUIRED');
      }
      expect(e.nextManager(first.job.id).execution).toBeNull();
      expect(e.manager.get(first.job.id).auxiliaryCalls).toBe(1);
      expect(e.store.getRecord<any>('user-run', library.runId).stepsAllocated).toBe(0);
    },
  );
  it('pauses unresolved reading, resumes it explicitly and rejects completion without delivered evidence', () => {
    const e = setup(),
      library = bindText(e, [
        {
          path: 'two.txt',
          text: 'First claim needs a missing condition.\n\nSecond claim follows from measurement.',
        },
      ]);
    const first = e.nextManager(library.next().contextJobId!);
    settle(
      e,
      first.execution!,
      propose(first.job, {
        readingPlans: [
          {
            action: 'START',
            collectionId: 'papers',
            documentId: library.docs[0]!.id,
            visual: 'AUTO',
            purpose: 'Read all claims',
          },
        ],
      }),
    );
    const reading = readyManager(e, library.next().contextJobId!);
    settle(
      e,
      reading.execution!,
      propose(reading.job, {
        unitAnalyses: reading.job.readingUnits!.map((r, i) => ({
          ...r,
          status: i === 0 ? 'UNRESOLVED' : 'ANALYZED',
          note: i === 0 ? 'Missing boundary condition' : 'Measurement explained',
          terms: [],
          formulas: [],
          dependencies: [],
        })),
      }),
    );
    let plan = e.store.listRecords<ReadingPlan>('context-reading-plan')[0]!;
    expect(plan.state).toBe('NEEDS_ATTENTION');
    const plans = new ReadingPlanAuthority(e.store, e.artifacts);
    plans.start(e.task(), reading.job, {
      action: 'STOP',
      planId: plan.id,
      reason: 'Await the condition',
    });
    expect(plans.list(reading.job.consumer, e.task().authorizationVersion)[0]!.state).toBe(
      'STOPPED',
    );
    plans.start(e.task(), reading.job, { action: 'RESUME', planId: plan.id });
    const retry = { ...reading.job, id: 'not-delivered', reads: [] };
    plans.prepare(retry);
    plans.analyze(retry, 'unissued-operation', [
      {
        planId: plan.id,
        unitId: retry.readingUnit!.unitId,
        status: 'ANALYZED',
        note: 'Unsupported completion',
        terms: [],
        formulas: [],
        dependencies: [],
      },
    ]);
    plan = e.store.listRecords<ReadingPlan>('context-reading-plan')[0]!;
    expect(plan).toMatchObject({ state: 'NEEDS_ATTENTION', reason: 'SOURCE_NOT_DELIVERED' });
    plans.start(e.task(), retry, { action: 'RESUME', planId: plan.id });
    plans.prepare({ ...retry, knowledgeBindings: [] });
    expect(e.store.listRecords<ReadingPlan>('context-reading-plan')[0]!.state).toBe('STALE');
    const denied = propose(first.job, {
      experienceProposals: [
        { action: 'ACCEPT', proposalId: 'invented', proposalHash: 'a'.repeat(64) },
      ],
    });
    expect(ManagerReplySchema.safeParse(denied).success).toBe(false);
  });
  it.each(['SINGLE', 'ULTRA'] as const)(
    'builds and reuses a charged semantic index for %s without consuming an executor step',
    (mode) => {
      const e = setup(mode, true, true);
      const library = bindText(e, [
        {
          path: 'automobile.txt',
          text: 'An automobile converts stored energy into motion. Torque is 17 Nm.',
        },
        { path: 'parking.txt', text: 'Car parking is prohibited on Mondays.' },
      ]);
      const first = e.nextManager(library.next().contextJobId!);
      settle(e, first.execution!, {
        version: 1,
        jobId: first.job.id,
        snapshotHash: first.job.snapshotHash,
        action: 'READ',
        reads: [
          {
            kind: 'KNOWLEDGE_SEARCH',
            collectionId: 'papers',
            mode: 'HYBRID',
            query: 'vehicle torque',
            limit: 2,
            purpose: 'Find the propulsion evidence',
          },
        ],
      });
      let embeddings = 0;
      for (;;) {
        const next = readyManager(e, first.job.id);
        expect(next.execution, next.job.feedback ?? '').not.toBeNull();
        if (!next.execution!.request.embedding) {
          expect(next.execution!.request.prompt).toContain('17 Nm');
          settle(e, next.execution!, noChange(next.job));
          break;
        }
        embeddings++;
        expect(next.execution!.binding.adapterProfile).toBe('embedding-v1');
        settle(e, next.execution!, {
          vectors: next.execution!.request.embedding.input.map((s) =>
            /automobile|torque/.test(s) ? [1, 0] : [0, 1],
          ),
        });
      }
      expect(embeddings).toBe(2);
      expect(e.store.listRecords<any>('context-semantic-index')).toEqual([
        expect.objectContaining({
          status: 'READY',
          blocks: 2,
          indexedBytes: library.docs.reduce((n, d) => n + d.size, 0),
        }),
      ]);
      expect(e.store.getRecord<any>('user-run', library.runId).stepsAllocated).toBe(0);
      expect(e.engine.view(e.taskId).budget.spent).toBe(4);
      expect(library.next().execution!.binding.model).toBe('executor');
    },
  );
  it('advances sequential paragraph analysis across jobs and exposes the complete report to the executor', () => {
    const e = setup();
    const library = bindText(e, [
      {
        path: 'long.txt',
        text: Array.from(
          { length: 19 },
          (_, i) =>
            `## Claim ${i}\n\nCondition ${i} requires temperature ${i + 10} C and reports a measured outcome.\n`,
        ).join('\n'),
      },
    ]);
    const first = e.nextManager(library.next().contextJobId!);
    settle(
      e,
      first.execution!,
      propose(first.job, {
        readingPlans: [
          {
            action: 'START',
            collectionId: 'papers',
            documentId: library.docs[0]!.id,
            visual: 'AUTO',
            purpose: 'Read every paragraph and its conditions',
          },
        ],
      }),
    );
    let jobs = 0;
    for (; jobs < 20; jobs++) {
      const next = library.next();
      if (next.execution) {
        expect(next.execution.request.prompt).toContain('COMPLETE');
        break;
      }
      const issued = readyManager(e, next.contextJobId!);
      expect(issued.execution, issued.job.feedback ?? '').not.toBeNull();
      const refs = issued.job.readingUnits!;
      expect(refs.length).toBeGreaterThan(0);
      settle(
        e,
        issued.execution!,
        propose(issued.job, {
          unitAnalyses: refs.map((ref) => ({
            ...ref,
            status: 'ANALYZED',
            note: 'Read the paragraph and preserved its condition.',
            terms: [{ name: 'T', definition: 'Temperature in Celsius' }],
            formulas: [],
            dependencies: [],
          })),
        }),
      );
    }
    expect(jobs).toBeGreaterThan(1);
    expect(jobs).toBeLessThan(20);
    const plan = e.store.listRecords<ReadingPlan>('context-reading-plan')[0]!;
    expect(plan.state).toBe('COMPLETE');
    expect(plan.units.every((u) => u.delivered && u.status === 'ANALYZED')).toBe(true);
    expect(plan.analyses).toHaveLength(plan.units.length);
    expect(e.store.getRecord<any>('user-run', library.runId).stepsAllocated).toBe(1);
  });
  it('passes a rendered scanned page to the frozen vision binding and preserves OCR uncertainty', () => {
    const e = setup('SINGLE', true, true),
      original = e.artifacts.put('%PDF-1.7\nscanned boundary fixture\n%%EOF');
    const result = createPdfKnowledgeGeneration(
      e.dir,
      [
        {
          originalHash: original.hash,
          originalSize: original.size,
          documentPath: 'scanned.pdf',
          parsed: {
            version: 1,
            originalHash: original.hash,
            originalSize: original.size,
            extractor: {
              id: 'pdfjs-dist',
              version: '6.4.299',
              profile: 'pdf-text-v1',
              profileHash: 'a'.repeat(64),
              resourceHash: 'b'.repeat(64),
              normalization: 'pdfjs-items-lf-v1',
            },
            pageCount: 1,
            pages: [{ pageIndex: 0, status: 'NO_TEXT', text: '', diagnostics: [] }],
            diagnostics: [],
          },
        },
      ],
      { id: 'pdfs', label: 'PDFs' },
    );
    e.engine.knowledgeRegister({ summary: result.summary, catalog: getExpectedKnowledgeCatalog() });
    const bound = bindRegistered(e, 'pdfs', result.summary.generationHash);
    const first = e.nextManager(bound.next().contextJobId!);
    settle(
      e,
      first.execution!,
      propose(first.job, {
        readingPlans: [
          {
            action: 'START',
            collectionId: 'pdfs',
            documentId: result.manifests[0]!.documentId,
            visual: 'AUTO',
            purpose: 'Read the scanned table',
          },
        ],
      }),
    );
    const pending = readyManager(e, bound.next().contextJobId!);
    expect(pending.render?.pageIndex).toBe(0);
    const image = e.artifacts.put(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    e.engine.contextRendered({
      taskId: e.taskId,
      jobId: pending.job.id,
      ownerEpoch: e.task().ownerEpoch,
      result: {
        renderId: pending.render!.id,
        originalHash: original.hash,
        pageIndex: 0,
        pageCount: 1,
        renderProfileHash: getPdfProcessProfile().renderProfileHash,
        image: { artifactHash: image.hash, width: 100, height: 100 },
      },
    });
    const vision = readyManager(e, pending.job.id);
    expect(vision.execution!.binding.adapterProfile, vision.job.feedback ?? '').toBe(
      'vision-text-v1',
    );
    expect(vision.execution!.request.images![0]!.data).toBe('/9j/2Q==');
    settle(e, vision.execution!, {
      status: 'EXTRACTED',
      blocks: [
        {
          id: 'table',
          type: 'TABLE',
          text: 'Dose: 17 mg',
          bbox: [0, 0, 1, 1],
          relatedIds: [],
          continuationOf: null,
          verification: 'UNCERTAIN',
        },
      ],
      issues: ['The final digit needs verification'],
    });
    const manager = readyManager(e, pending.job.id);
    expect(manager.execution!.request.prompt).toContain('Dose: 17 mg');
    settle(
      e,
      manager.execution!,
      propose(manager.job, {
        unitAnalyses: [
          {
            ...manager.job.readingUnit!,
            status: 'ANALYZED',
            note: 'Attempt to close an uncertain page',
            terms: [],
            formulas: [],
            dependencies: [],
          },
        ],
      }),
    );
    expect(e.store.listRecords<ReadingPlan>('context-reading-plan')[0]).toMatchObject({
      state: 'NEEDS_ATTENTION',
      units: [expect.objectContaining({ status: 'UNRESOLVED' })],
    });
    expect(e.store.listRecords<any>('context-visual-page')[0]).toMatchObject({
      originalPdfHash: original.hash,
      pageIndex: 0,
      imageHash: image.hash,
      analysisReportedComplete: false,
    });
  });
  it('records delivered search spans after completion and rejects claims to have analyzed the unread document', () => {
    const e = setup(),
      source = e.artifacts.put(
        'Introduction\n' + 'Filler sentence. '.repeat(1000) + ' rare_endpoint 17 seconds.\n',
      );
    const catalog = getExpectedKnowledgeCatalog(),
      path = 'source.txt',
      createdAt = new Date().toISOString();
    const documentId = createHash('sha256').update(path).digest('hex');
    const generationHash = e.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'knowledge-generation',
        collectionId: 'papers',
        label: 'Sources',
        createdAt,
        previousGenerationHash: null,
        sourceManifestHash: e.artifacts.put('{}').hash,
        consistency: 'per-file-capture',
        indexVersion: 'unicode-block-bm25-v2',
        documents: [
          {
            id: documentId,
            path,
            title: 'Source',
            artifactHash: source.hash,
            size: source.size,
            mediaType: 'text/plain',
            provenance: 'user-imported-text',
            extractor: 'utf8-identity-v1',
          },
        ],
        totalBytes: source.size,
        excludedCount: 0,
        partial: false,
      }),
    ).hash;
    e.engine.knowledgeRegister({
      summary: {
        id: 'papers',
        label: 'Sources',
        generationHash,
        previousGenerationHash: null,
        createdAt,
        documentCount: 1,
        totalBytes: source.size,
        excludedCount: 0,
        partial: false,
        profile: catalog.profile,
      },
      catalog,
    });
    e.engine.userBindKnowledge({
      taskId: e.taskId,
      expectedRevision: e.task().revision,
      collectionId: 'papers',
      generationHash,
    });
    e.engine.userStart({ taskId: e.taskId, expectedRevision: e.task().revision, maxSteps: 10 });
    const runId = e.engine.userGet({ taskId: e.taskId })!.run!.id;
    const first = e.nextManager(
      e.engine.userNextTurn({
        id: randomUUID(),
        taskId: e.taskId,
        ownerEpoch: e.task().ownerEpoch,
        runId,
      }).contextJobId!,
    );
    settle(e, first.execution!, {
      version: 1,
      jobId: first.job.id,
      snapshotHash: first.job.snapshotHash,
      action: 'READ',
      reads: [
        {
          kind: 'KNOWLEDGE_SEARCH',
          collectionId: 'papers',
          query: 'rare_endpoint',
          limit: 1,
          purpose: 'Locate the exact condition',
        },
      ],
    });
    const second = e.nextManager(first.job.id),
      read = second.job.reads[0]!;
    expect(read.content).toContain('rare_endpoint 17 seconds');
    expect(e.store.listRecords('context-reading')).toHaveLength(0);
    settle(e, second.execution!, {
      version: 1,
      jobId: second.job.id,
      snapshotHash: second.job.snapshotHash,
      action: 'PROPOSE',
      selection: [{ kind: 'SUMMARY', summaryId: 'condition' }],
      summaries: [
        {
          summaryId: 'condition',
          body: 'The located condition is 17 seconds.',
          sourceReads: [read.id],
          exactBlockIds: [],
        },
      ],
      gaps: [],
      memoryUpdates: [],
      compaction: { mode: 'KEEP' },
      reason: 'Keep the located condition',
      readingAnalyses: [
        {
          artifactHash: source.hash,
          offsetBytes: 0,
          lengthBytes: source.size,
          status: 'ANALYZED',
          note: 'Invalid whole-document claim',
        },
        {
          artifactHash: source.hash,
          offsetBytes: read.offsetBytes,
          lengthBytes: read.lengthBytes,
          status: 'ANALYZED',
          note: 'The located condition uses seconds',
        },
      ],
    });
    expect(e.manager.get(first.job.id).state, e.manager.get(first.job.id).feedback ?? '').toBe(
      'PUBLISHED',
    );
    const receipts = e.store.getRecord<any>('context-publication', first.job.id).readingReceipts;
    expect(receipts.map((r: any) => r.receipt)).toEqual([
      'SOURCE_NOT_DELIVERED',
      'RECORDED_MODEL_ANALYSIS',
    ]);
    expect(e.store.listRecords('context-reading')).toEqual([
      expect.objectContaining({
        consumer: 'context-manager',
        deliveredBytes: read.lengthBytes,
        coverageComplete: false,
        analysisReportedComplete: false,
      }),
    ]);
    const executor = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.task().ownerEpoch,
      runId,
    });
    expect(executor.execution).not.toBeNull();
    expect(
      e.store.getRecord<any>('runtime-context-view', executor.execution!.operationId).sources,
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ artifactHash: source.hash, exposure: 'CONTENT' }),
      ]),
    );
  });
  it('finishes a released call at a pause boundary and creates a new job after resume', () => {
    const e = setup(),
      issued = e.nextManager(e.nextRoot().contextJobId!);
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.task().ownerEpoch,
      operationId: issued.execution!.operationId,
      credentialLease: { apiConnectionId: 'api', credentialGeneration: 1, quotaGroupId: 'fixture' },
    });
    e.engine.userPause({ taskId: e.taskId, expectedRevision: e.task().revision });
    expect(e.engine.userGet({ taskId: e.taskId })!.run!.state).toBe('PAUSING');
    settle(e, issued.execution!, noChange(issued.job));
    expect(e.engine.userGet({ taskId: e.taskId })!.run!.state).toBe('PAUSED');
    expect(e.manager.get(issued.job.id).state).toBe('STALE');
    e.engine.userResume({ taskId: e.taskId, runId: e.runId, expectedRevision: e.task().revision });
    expect(e.nextRoot().contextJobId).not.toBe(issued.job.id);
  });
  it('manages the real Ultra worker before allocating its first solving turn', () => {
    const e = setup('ULTRA');
    const plan = e.engine.userCluster({ taskId: e.taskId }).plan!;
    const spawned = e.engine.userClusterAction({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: e.task().ownerEpoch,
      planId: plan.id,
      scopeId: 'root',
      scopeEpoch: plan.revision,
      action: {
        kind: 'spawn',
        scopeId: 'work',
        roleId: 'large-executor',
        dependencies: [],
        packet: {
          goal: 'Inspect supplied facts',
          criterionIds: ['human-delivery'],
          acceptance: ['Check source'],
          obligations: ['Preserve units'],
          facts: ['17 seconds'],
          artifactHashes: [],
        },
      },
    });
    const scope = spawned.scopes.find((s) => s.id === 'work')!;
    const next = () =>
      e.engine.clusterNext({
        id: randomUUID(),
        taskId: e.taskId,
        planId: plan.id,
        ownerEpoch: e.task().ownerEpoch,
        scopeId: scope.id,
        scopeEpoch: scope.epoch,
      });
    const queued = next();
    expect(queued.contextJobId).toBeTruthy();
    const issued = e.nextManager(queued.contextJobId!);
    expect(issued.job.consumer.scopeId).toBe(scope.id);
    expect(issued.execution!.consumer?.scopeId).toBe(scope.id);
    settle(e, issued.execution!, noChange(issued.job));
    const resumed = next();
    expect(resumed.turn!.ordinal).toBe(1);
    expect(resumed.execution!.binding.model).toBe('executor');
    expect(e.engine.view(e.taskId).budget.spent).toBe(1);
    expect(
      clusterScopeRunnable({
        ...scope,
        state: 'WAITING',
        pendingContextJobId: issued.job.id,
        contextManagementRunnable: false,
      }),
    ).toBe(false);
  });
  it('stales unpublished work on pause and cancels only its unsent reservation', () => {
    const e = setup(),
      queued = e.nextRoot(),
      issued = e.nextManager(queued.contextJobId!);
    e.engine.userPause({ taskId: e.taskId, expectedRevision: e.task().revision });
    expect(e.manager.get(issued.job.id).state).toBe('STALE');
    expect(
      e.engine.view(e.taskId).operations.find((o) => o.id === issued.execution!.operationId),
    ).toMatchObject({ status: 'CANCELLED', actualCost: 0 });
    expect(e.nextManager(issued.job.id).execution).toBeNull();
  });
  it('keeps an externally unknown operation reserved without issuing a replacement', () => {
    const e = setup(),
      issued = e.nextManager(e.nextRoot().contextJobId!);
    const op = e.store.getRecord<any>('operation', issued.execution!.operationId);
    op.status = 'UNKNOWN';
    e.store.putRecord('operation', op.id, op);
    expect(e.nextManager(issued.job.id).job.state).toBe('RECOVERY_REQUIRED');
    expect(e.nextManager(issued.job.id).execution).toBeNull();
    expect(e.manager.get(issued.job.id).calls).toBe(1);
  });
  it('pages UTF-8 sources past the first window without accepting forged hashes or split characters', () => {
    const e = setup(),
      original = e.artifacts.put('甲乙丙丁'.repeat(3000));
    const block = {
      blockId: 'source',
      kind: 'message',
      label: 'source',
      required: false,
      artifactHash: original.hash,
      offsetBytes: 0,
      lengthBytes: original.size,
    };
    const first = readContextRange(e.artifacts, block, 0, 8192);
    expect(first.lengthBytes).toBe(8190);
    const next = readContextRange(e.artifacts, block, first.nextOffsetBytes!, 8192);
    expect(next.offsetBytes).toBe(8190);
    expect(() => readContextRange(e.artifacts, block, 1, 8192)).toThrow('UTF-8');
  });
  it.each(['SINGLE', 'ULTRA'] as const)(
    'issues independent management and resumes %s root without consuming an executor step',
    (mode) => {
      const e = setup(mode),
        queued = e.nextRoot();
      expect(queued.contextJobId).toBeTruthy();
      expect(queued.turn).toBeNull();
      const issued = e.nextManager(queued.contextJobId!);
      expect(issued.execution, `${issued.job.reason}: ${issued.job.feedback}`).not.toBeNull();
      expect(issued.execution!.binding.model).toBe('manager');
      expect(issued.execution!.request.native).toBeUndefined();
      expect(e.store.getRecord<any>('user-run', e.runId).stepsAllocated).toBe(0);
      settle(e, issued.execution!, noChange(issued.job));
      expect(e.manager.get(issued.job.id).state).toBe('NO_CHANGE');
      const resumed = e.nextRoot();
      expect(resumed.contextJobId).toBeUndefined();
      expect(resumed.execution!.binding.model).toBe('executor');
      expect(resumed.turn!.ordinal).toBe(1);
      expect(e.engine.view(e.taskId).budget.spent).toBe(1);
    },
  );
  it('keeps legacy v2 policy bytes and skips unconfigured management', () => {
    const e = setup('SINGLE', false),
      policies = new HarnessPolicyAuthority(e.store, e.artifacts);
    expect(policies.current(e.taskId).manifest).toEqual(BASELINE_POLICY);
    const issued = e.nextRoot();
    expect(issued.contextJobId).toBeUndefined();
    const packet = contextParts(
      JSON.parse(e.artifacts.read(issued.execution!.contextArtifactHash!).toString('utf8')),
    ).packet;
    expect(packet.toolSurface).toBeUndefined();
    expect(packet.procedures).toBeUndefined();
    expect(canonicalJson(packet.availableToolCallSchema)).not.toContain('context.inspect');
    expect(e.store.listRecords('context-job')).toHaveLength(0);
    const ultra = setup('ULTRA', false),
      worker = batch2Worker(ultra, 'legacy-scope');
    expect(worker.scope.allowedTools).not.toContain('context.inspect');
    const scoped = worker.next();
    expect(() =>
      settle(ultra, scoped.execution!, {
        version: 1,
        kind: 'progress',
        message: 'Continue legacy work',
        frontier: {
          summary: 'Original grants remain current',
          nextSteps: ['Continue'],
          unresolved: [],
        },
      }),
    ).not.toThrow();
  });
  it('registers an immutable procedure case through the user control entry point', () => {
    const e = setup('SINGLE', false),
      source = memoryNote(e);
    const authority = new ProcedureAuthority(e.store, e.artifacts);
    const env = e.artifacts.put('numeric environment').hash;
    e.store.putRecord('user-execution-grant', e.taskId, { state: 'ACTIVE', environmentHash: env });
    const procedure = authority.propose(e.task(), null, source.operationId, [
      statisticsProcedure(env, source.sources[0]!.artifactHash),
    ])[0]!;
    const ref = new ObjectAuthority(e.store, e.artifacts).index(
      e.task(),
      null,
      'numeric',
      e.artifacts.put(
        canonicalJson({
          quantity: 'latency',
          unit: 'ms',
          records: [
            { id: 'a', value: 10 },
            { id: 'b', value: 20 },
          ],
        }),
      ).hash,
      'dataset',
      'input.json',
    );
    const validation = {
      family: 'fresh-latency',
      expected: 'PASS' as const,
      call: {
        name: 'procedures.apply' as const,
        arguments: {
          version: procedure.version,
          inputs: [{ inputId: 'records', objectId: ref.id, version: ref.version }],
          parameters: { quantity: 'latency', unit: 'ms', metric: 'MEAN' },
          conditions: [{ name: 'format', value: 'numeric-records-v1' }],
          expectedItemIds: ['mean'],
          timeoutMs: 1000,
        },
      },
    };
    const result = e.engine.userMemoryControl({
      taskId: e.taskId,
      expectedRevision: e.task().revision,
      action: { kind: 'REGISTER_PROCEDURE_CASE', scopeId: null, validation },
    });
    expect(result.procedureCase).toMatchObject({ expected: 'PASS', family: validation.family });
    expect(
      e.store.getRecord('procedure-validation-case', result.procedureCase!.caseHash),
    ).toBeTruthy();
    const detail = e.engine.userMemoryControl({
      taskId: e.taskId,
      expectedRevision: e.task().revision,
      action: { kind: 'READ_PROCEDURE', version: procedure.version },
    });
    expect(detail.procedureDetail).toMatchObject({ version: procedure.version, history: [] });
  });
  it.each(['SINGLE', 'ULTRA'] as const)(
    'binds queued %s context work to the current decision, including v3 without discovery',
    (mode) => {
      const e = setup(mode);
      const context = (step: string, local?: { goal: string }) => ({
        prompt:
          'BEGIN_TASK_PACKET\n' +
          canonicalJson({
            rootAuthority: { goal: 'Audit measurements' },
            frontier: { nextSteps: step ? [step] : [], unresolved: [], summary: 'Audit' },
            ...(local ? { local } : {}),
          }) +
          '\nEND_TASK_PACKET',
      });
      const consumer = {
        taskId: e.taskId,
        runId: e.runId,
        scopeId: null,
        scopeEpoch: e.task().ownerEpoch,
      };
      const first = e.manager.prepare(e.task(), consumer, context('Read nominal value'), [], 64000);
      expect(
        e.manager.prepare(e.task(), consumer, context('Read nominal value'), [], 64000)
          .contextJobId,
      ).toBe(first.contextJobId);
      const changed = e.manager.prepare(
        e.task(),
        consumer,
        context('Find a counterexample'),
        [],
        64000,
      );
      expect(changed.contextJobId).not.toBe(first.contextJobId);
      expect(e.manager.get(first.contextJobId!).state).toBe('STALE');
      const job = e.manager.get(changed.contextJobId!);
      expect(e.artifacts.read(job.contextArtifactHash).toString()).toContain(
        'Find a counterexample',
      );
      const workerA = context('', { goal: 'Check units' });
      const workerB = context('', { goal: 'Check sample exclusions' });
      expect(contextQuestion(workerA).query).toBe('Check units');
      expect(contextQuestion(workerB).query).toBe('Check sample exclusions');
      expect(contextTrigger(workerA)).not.toEqual(contextTrigger(workerB));
      expect(contextTrigger(context('x'.repeat(512) + ' one'))).not.toEqual(
        contextTrigger(context('x'.repeat(512) + ' two')),
      );
    },
  );
  it('carries an executor-requested later message page through the root compiler and disclosure ledger', () => {
    const e = setup(),
      manager = e.nextManager(e.nextRoot().contextJobId!);
    settle(e, manager.execution!, noChange(manager.job));
    const first = e.nextRoot().execution!;
    settle(e, first, {
      version: 1,
      kind: 'progress',
      message: 'Recorded observation. '.repeat(700),
      frontier: { summary: 'Read the continuation', nextSteps: [], unresolved: [] },
    });
    const source = e.store.listRecords<any>('user-message').find((m) => m.role === 'assistant')!;
    const second = e.nextRoot().execution!;
    settle(e, second, {
      version: 1,
      kind: 'recall',
      message: 'Read the later original range',
      recallSources: [
        {
          kind: 'message',
          id: source.id,
          expectedArtifactHash: source.artifactHash,
          offsetBytes: 8192,
          maxBytes: 4096,
        },
      ],
      frontier: { summary: 'Read the continuation', nextSteps: [], unresolved: [] },
    });
    const third = e.nextRoot().execution!;
    expect(e.store.getRecord<any>('runtime-context-view', third.operationId).sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: source.id,
          artifactHash: source.artifactHash,
          offsetBytes: 8192,
          lengthBytes: 4096,
          exposure: 'CONTENT',
        }),
      ]),
    );
  });
  it('bounds malformed responses and releases undispatched reservation on failure', () => {
    const e = setup(),
      id = e.nextRoot().contextJobId!;
    for (let n = 0; n < 3; n++) {
      const issued = e.nextManager(id);
      settle(e, issued.execution!, { action: 'invented' });
    }
    expect(e.manager.get(id)).toMatchObject({ state: 'FALLBACK', calls: 3 });
    expect(e.nextRoot().execution).not.toBeNull();
    const f = setup(),
      queued = f.nextRoot().contextJobId!,
      issued = f.nextManager(queued);
    f.engine.contextFail({
      taskId: f.taskId,
      jobId: queued,
      ownerEpoch: f.task().ownerEpoch,
      reason: 'CREDENTIAL_UNAVAILABLE',
    });
    expect(
      f.engine.view(f.taskId).operations.find((op) => op.id === issued.execution!.operationId),
    ).toMatchObject({ status: 'CANCELLED', actualCost: 0 });
    expect(f.nextRoot().execution).not.toBeNull();
  });
  it.each(['KEEP', 'CLEAR', 'REBASE'] as const)(
    'publishes source-bound memory and derived content with %s continuation',
    (mode) => {
      const e = setup(),
        source = e.artifacts.put('Measured source alpha: 17 units.'),
        packet = {
          rootAuthority: { goal: 'Use measured inputs' },
          messages: [{ id: 'alpha', text: 'Measured source alpha: 17 units.' }],
        };
      const context = {
        prompt: 'Instructions\nBEGIN_TASK_PACKET\n' + canonicalJson(packet) + '\nEND_TASK_PACKET',
        manifest: { sourceRefs: [{ id: 'alpha', artifactHash: source.hash }] },
      };
      const consumer = {
        taskId: e.taskId,
        runId: e.runId,
        scopeId: null,
        scopeEpoch: e.task().ownerEpoch,
      };
      const native = new NativeSessionAuthority(e.store, e.artifacts);
      const binding = {
        provider: 'openai',
        model: 'fixture',
        adapterProfile: 'native-client-tools-v1',
        revision: 1,
      } as RealModelBinding;
      const nativePrepare = (operationId: string, compiled: typeof context) =>
        native.prepare({
          task: e.task(),
          scopeId: null,
          scopeEpoch: consumer.scopeEpoch,
          operationId,
          turnId: operationId,
          binding,
          prompt: compiled.prompt,
          contextArtifactHash: e.artifacts.put(canonicalJson(compiled)).hash,
          maxOutputTokens: 100,
          inputCeiling: 96000,
        });
      const before = nativePrepare('native-before', context);
      native.commit(
        {
          operationId: 'native-before',
          nativeSessionId: before.sessionId,
          binding,
          config: { provider: 'openai' },
        } as ModelExecutionRecord,
        e.artifacts.put(
          canonicalJson({
            version: 1,
            provider: 'openai',
            calls: [],
            items: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'Old trajectory marker' }],
              },
            ],
          }),
        ).hash,
      );
      const prepared = e.manager.prepare(e.task(), consumer, context, [], 96000);
      const first = e.nextManager(prepared.contextJobId!);
      settle(e, first.execution!, {
        version: 1,
        jobId: first.job.id,
        snapshotHash: first.job.snapshotHash,
        action: 'READ',
        reads: [
          {
            kind: 'SOURCE',
            blockId: 'message:alpha',
            expectedArtifactHash: source.hash,
            offsetBytes: 0,
            maxBytes: 4096,
            purpose: 'Read the measured value',
          },
        ],
      });
      const second = e.nextManager(first.job.id),
        receipt = second.job.reads[0]!;
      expect(second.execution!.request.prompt).toContain('Measured source alpha: 17 units.');
      const consumerKey = `${e.taskId}:${e.runId}:root:${consumer.scopeEpoch}`;
      e.store.deleteRecord('context-consumer', consumerKey);
      settle(e, second.execution!, {
        version: 1,
        jobId: second.job.id,
        snapshotHash: second.job.snapshotHash,
        action: 'PROPOSE',
        selection: [{ kind: 'SUMMARY', summaryId: 'summary-alpha' }],
        summaries: [
          {
            summaryId: 'summary-alpha',
            body: 'Observed alpha is 17 units.',
            sourceReads: [receipt.id],
            exactBlockIds: [],
          },
        ],
        gaps: [],
        memoryUpdates: [
          {
            key: 'alpha',
            expectedVersion: null,
            content: 'Observed alpha is 17 units.',
            sources: [{ id: 'message:alpha', artifactHash: source.hash }],
            disposition: 'REMEMBER',
            conditions: [{ name: 'unitSystem', value: 'SI' }],
            recheckWhen: ['The measurement setup changes'],
          },
        ],
        compaction:
          mode === 'KEEP'
            ? { mode }
            : mode === 'CLEAR'
              ? { mode, blockIds: ['message:alpha'], restoreBlockIds: ['message:alpha'] }
              : {
                  mode,
                  continuationSummaryId: 'summary-alpha',
                  restoreBlockIds: ['message:alpha'],
                },
        reason: 'Preserve a sourced observation.',
      });
      expect(e.manager.get(first.job.id).state).toBe('PUBLISHED');
      expect(
        e.store.getRecord<any>('context-publication', first.job.id).memoryReceipts[0].status,
      ).toBe('COMMITTED');
      const beforeRecovery = e.store.getRecord('context-consumer', consumerKey);
      e.store.deleteRecord('context-consumer', consumerKey);
      const published = e.manager.prepare(e.task(), consumer, context, [], 96000);
      expect(e.store.getRecord('context-consumer', consumerKey)).toEqual(beforeRecovery);
      expect(published.contextJobId).toBeUndefined();
      expect(published.context.prompt).toContain('Observed alpha is 17 units.');
      expect(published.context.prompt).not.toContain('Measured source alpha: 17 units.');
      if (mode === 'CLEAR') {
        // Another management job can publish CLEAR before the executor consumes either action.
        const key = `${e.taskId}:${e.runId}:root:${consumer.scopeEpoch}`;
        const state = e.store.getRecord<any>('context-consumer', key);
        e.store.putRecord('context-consumer', key, {
          ...state,
          clearRevision: state.clearRevision + 1,
          clearArtifactHashes: [e.artifacts.put('A later unrelated source').hash],
          clearActions: [
            ...state.clearActions,
            {
              revision: state.clearRevision + 1,
              artifactHashes: [e.artifacts.put('A later unrelated source').hash],
            },
          ],
        });
      }
      const after = nativePrepare('native-after', published.context);
      expect(after.sessionId === before.sessionId).toBe(mode !== 'REBASE');
      expect(canonicalJson(after.request.native!.body).includes('Old trajectory marker')).toBe(
        mode === 'KEEP',
      );
      expect(canonicalJson(after.request.native!.body)).toContain('Observed alpha is 17 units.');
      expect(e.artifacts.read(source.hash).toString('utf8')).toBe(
        'Measured source alpha: 17 units.',
      );
      expect(e.store.listRecords<any>('task-memory')[0]).toMatchObject({
        conditions: [{ name: 'unitSystem', value: 'SI' }],
        recheckWhen: ['The measurement setup changes'],
        producer: { operationId: second.execution!.operationId, contextJobId: second.job.id },
      });
      e.manager.observe(e.task(), second.execution!.operationId);
      expect(
        e.store.getRecord<any>(
          'context-consumer',
          `${e.taskId}:${e.runId}:root:${consumer.scopeEpoch}`,
        ).rebase,
      ).toBe(mode === 'REBASE' ? 1 : 0);
      if (mode === 'REBASE') {
        const recovery = e.manager.prepare(
          e.task(),
          consumer,
          {
            prompt:
              'Instructions\nBEGIN_TASK_PACKET\n' +
              canonicalJson({
                ...packet,
                untrustedFrontierProposal: { unresolved: ['Recheck alpha units in the original'] },
              }) +
              '\nEND_TASK_PACKET',
            manifest: {},
          },
          [],
          96000,
        );
        const retry = e.nextManager(recovery.contextJobId!);
        expect(retry.job.blocks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ blockId: 'message:alpha', artifactHash: source.hash }),
          ]),
        );
        settle(e, retry.execution!, {
          version: 1,
          jobId: retry.job.id,
          snapshotHash: retry.job.snapshotHash,
          action: 'READ',
          reads: [
            {
              kind: 'SOURCE',
              blockId: 'message:alpha',
              expectedArtifactHash: source.hash,
              offsetBytes: 0,
              maxBytes: 4096,
              purpose: 'Recover the original units',
            },
          ],
        });
        const recovered = e.nextManager(retry.job.id);
        expect(recovered.execution!.request.prompt).toContain('Measured source alpha: 17 units.');
        settle(
          e,
          recovered.execution!,
          propose(recovered.job, {
            selection: [{ kind: 'SUMMARY', summaryId: 'repaired' }],
            summaries: [
              {
                summaryId: 'repaired',
                body: 'Alpha is 17 measured units; retain the SI condition.',
                sourceReads: [recovered.job.reads[0]!.id],
                exactBlockIds: [],
                replacesSummaryHash: e.artifacts.put('Observed alpha is 17 units.').hash,
                repairGapId: 'units',
              },
            ],
            gaps: [
              {
                gapId: 'units',
                question: 'Were the measurement units retained?',
                decisionAffected: 'Unit conversion',
                existingRefs: ['message:alpha'],
                missingType: 'CONDITION',
                nextReadOrQuery: 'Read original alpha',
                stopCondition: 'Original unit is visible',
              },
            ],
            gapUpdates: [
              {
                gapId: 'units',
                status: 'COVERED',
                sourceReadIds: [recovered.job.reads[0]!.id],
                reason: 'Original unit is visible',
              },
            ],
          }),
        );
        expect(e.manager.get(recovered.job.id).state).toBe('PUBLISHED');
        expect(e.store.listRecords<any>('context-summary-repair')).toEqual([
          expect.objectContaining({
            oldSummaryHash: e.artifacts.put('Observed alpha is 17 units.').hash,
            newSummaryHash: e.artifacts.put('Alpha is 17 measured units; retain the SI condition.')
              .hash,
            restored: [
              expect.objectContaining({
                artifactHash: source.hash,
                offsetBytes: 0,
                lengthBytes: source.size,
              }),
            ],
            operations: expect.arrayContaining([
              expect.objectContaining({ id: recovered.execution!.operationId, actualCost: 1 }),
            ]),
          }),
        ]);
        expect(e.store.listRecords<any>('context-gap')[0].history[0].assessment).toBe(
          'MODEL_REPORTED_NOT_RESEARCH_ACCEPTANCE',
        );
        // A later NO_CHANGE must keep the previous publication, including repaired summaries.
        const changed = {
          prompt: context.prompt.replace(
            'Use measured inputs',
            'Use measured inputs for the final calculation',
          ),
          manifest: context.manifest,
        };
        const refresh = e.manager.prepare(e.task(), consumer, changed, [], 96000);
        const unchanged = e.nextManager(refresh.contextJobId!);
        settle(e, unchanged.execution!, noChange(unchanged.job));
        expect(e.manager.prepare(e.task(), consumer, changed, [], 96000).context.prompt).toContain(
          'retain the SI condition',
        );
      }
    },
  );
});
