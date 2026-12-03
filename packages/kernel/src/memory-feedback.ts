import { CandidateAttemptSchema } from '../../contracts/src/candidates.js';
import { ComparisonExperienceAuthority } from './comparison-experience.js';
import { createHash } from 'node:crypto';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';
import {
  MemoryApplicationInputSchema,
  MemoryFeedbackInputSchema,
  type MemoryApplication,
  type MemoryExposure,
  type MemoryFeedbackView,
} from '../../contracts/src/memory-learning.js';
import type { CandidateVersion } from '../../contracts/src/candidates.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import type { TaskMemoryEntry } from '../../contracts/src/context-runtime.js';
import { IntegrationAuthority } from './integration-state.js';
import { memoryIdentity } from './memory-lineage.js';
import { memoryObservationKeys } from './memory-observations.js';
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');

export class MemoryFeedbackAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  expose(view: RuntimeContextView) {
    for (const source of view.sources) {
      const identity =
        source.memoryIdentity ?? memoryIdentity(source.kind, source.id, source.artifactHash);
      if (!identity || source.exposure !== 'CONTENT') continue;
      const id =
        'memory-exposure-' +
        hash([view.id, identity, source.offsetBytes, source.lengthBytes, source.contentHash]).slice(
          0,
          40,
        );
      if (this.store.getRecord('memory-exposure', id)) continue;
      const exposure: MemoryExposure = {
        id,
        taskId: view.taskId,
        scopeId: view.scopeId,
        operationId: view.operationId,
        viewId: view.id,
        memoryId: identity.id,
        version: identity.version,
        kind: identity.kind,
        contentHash: source.contentHash,
        offsetBytes: source.offsetBytes,
        lengthBytes: source.lengthBytes,
      };
      this.store.putRecord('memory-exposure', id, exposure);
    }
  }
  apply(
    task: Task,
    scopeId: string | null,
    operationId: string,
    inputs: unknown[],
    feedback: unknown[] = [],
  ) {
    const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', operationId);
    if (
      !view ||
      view.taskId !== task.id ||
      view.scopeId !== scopeId ||
      view.authorizationVersion !== task.authorizationVersion ||
      view.inputVersion !== task.inputVersion
    )
      return [{ status: 'SOURCE_NOT_LOADED' }];
    this.expose(view);
    const receipts: Array<{ status: string; id?: string }> = [];
    for (const raw of inputs) {
      const input = MemoryApplicationInputSchema.parse(raw);
      const exposures = this.store
        .listRecords<MemoryExposure>('memory-exposure')
        .filter(
          (e) =>
            e.operationId === operationId &&
            e.memoryId === input.memoryId &&
            e.version === input.version,
        );
      if (!exposures.length) {
        receipts.push({ status: 'SOURCE_NOT_LOADED' });
        continue;
      }
      const id =
        'memory-application-' +
        hash([operationId, input.memoryId, input.version, input.purpose]).slice(0, 40);
      const previous = this.store.getRecord<MemoryApplication>('memory-application', id);
      if (previous) {
        receipts.push({ status: 'RECORDED', id });
        continue;
      }
      const origin =
        exposures[0]!.kind === 'memory-case'
          ? this.store.getRecord<TaskMemoryEntry>('task-memory-version', input.version)
          : null;
      const project = origin
        ? this.store.getRecord<{ projectId: string }>('navigation-conversation', origin.taskId)
            ?.projectId
        : null;
      this.store.putRecord('memory-application', id, {
        ...input,
        ...(origin ? { sourceTaskId: origin.taskId } : {}),
        ...(project ? { sourceProjectId: project } : {}),
        id,
        taskId: task.id,
        scopeId,
        operationId,
        kind: exposures[0]!.kind,
        exposureIds: exposures.map((e) => e.id),
        inputVersion: task.inputVersion,
        authorizationVersion: task.authorizationVersion,
        outcomes: [],
        feedback: [],
      } satisfies MemoryApplication);
      receipts.push({ status: 'RECORDED', id });
    }
    for (const raw of feedback) {
      const input = MemoryFeedbackInputSchema.parse(raw);
      const application = this.store.getRecord<MemoryApplication>(
        'memory-application',
        input.applicationId,
      );
      if (
        !application ||
        application.taskId !== task.id ||
        application.scopeId !== scopeId ||
        application.authorizationVersion !== task.authorizationVersion ||
        input.sourceHashes.some(
          (h) => !view.sources.some((s) => s.artifactHash === h && s.exposure === 'CONTENT'),
        )
      ) {
        receipts.push({ status: 'SOURCE_NOT_LOADED' });
        continue;
      }
      const item = { ...input, operationId };
      if (!application.feedback.some((f) => canonicalJson(f) === canonicalJson(item))) {
        application.feedback.push(item);
        this.store.putRecord('memory-application', application.id, application);
        if (application.sourceTaskId) {
          this.store.putRecord('memory-transfer-feedback', application.id, {
            sourceTaskId: application.sourceTaskId,
            consumerTaskId: task.id,
            memoryId: application.memoryId,
            version: application.version,
            applicationId: application.id,
            conditions: application.conditions ?? [],
            differences: application.conditionDifferences ?? [],
            calibration: application.calibrationActions ?? [],
            feedback: application.feedback,
          });
          this.store.appendEvent({
            taskId: application.sourceTaskId,
            type: 'MemoryTransferFeedbackReceived',
            payload: { applicationId: application.id, consumerTaskId: task.id },
          });
        }
      }
      receipts.push({ status: 'FEEDBACK_RECORDED', id: application.id });
    }
    this.store.appendEvent({
      taskId: task.id,
      type: 'MemoryApplicationsRecorded',
      payload: { operationId, scopeId, receipts },
    });
    return receipts;
  }
  incoming(task: Task) {
    const own = this.store.getRecord<{ projectId: string }>(
      'navigation-conversation',
      task.id,
    )?.projectId;
    const frozen =
      this.store.getRecord<{ preferences: { memoryProjectIds?: string[] } }>(
        'task-resources',
        task.id,
      )?.preferences.memoryProjectIds ?? [];
    const current =
      this.store.getRecord<{ memoryProjectIds?: string[] }>('resource-preferences', 'current')
        ?.memoryProjectIds ?? [];
    return this.store
      .listRecords<{
        sourceTaskId: string;
        consumerTaskId: string;
        applicationId: string;
        version: string;
        memoryId: string;
      }>('memory-transfer-feedback')
      .filter((f) => {
        if (f.sourceTaskId !== task.id) return false;
        const consumer = this.store.getRecord<Task>('task', f.consumerTaskId),
          application = this.store.getRecord<MemoryApplication>(
            'memory-application',
            f.applicationId,
          );
        const project = this.store.getRecord<{ projectId: string }>(
          'navigation-conversation',
          f.consumerTaskId,
        )?.projectId;
        return (
          consumer &&
          application?.authorizationVersion === consumer.authorizationVersion &&
          project &&
          (project === own || (frozen.includes(project) && current.includes(project)))
        );
      });
  }
  view(task: Task, scopeId: string | null, allScopes = false): MemoryFeedbackView {
    const applications = this.store
      .recordsForTask<MemoryApplication>('memory-application', task.id)
      .filter(
        (a) =>
          (allScopes || a.scopeId === scopeId) &&
          a.authorizationVersion === task.authorizationVersion,
      );
    const tools = this.store.recordsForTask<UserToolRequest>('user-tool-request', task.id);
    const candidates = this.store
      .recordsForTask<CandidateVersion>('candidate-version', task.id)
      .filter((c) => c.authorizationVersion === task.authorizationVersion);
    for (const application of applications) {
      const outcomes: MemoryApplication['outcomes'] = [];
      const reported = new Set(application.feedback.flatMap((f) => f.sourceHashes));
      for (const tool of tools.filter(
        (t) =>
          (t.sourceOperationId === application.operationId ||
            (!!t.resultArtifactHash && reported.has(t.resultArtifactHash))) &&
          t.resultArtifactHash &&
          ['SUCCEEDED', 'FAILED'].includes(t.state),
      ))
        outcomes.push({
          id: tool.id,
          kind: 'TOOL',
          artifactHash: tool.resultArtifactHash!,
          status: tool.state,
        });
      for (const candidate of candidates.filter(
        (c) => c.operationId === application.operationId || reported.has(c.artifactHash),
      )) {
        outcomes.push({
          id: candidate.id,
          kind: 'CANDIDATE',
          artifactHash: candidate.artifactHash,
          status: 'PROPOSED',
        });
        for (const receipt of this.store
          .recordsForTask<{ id: string; taskId: string; artifactHash: string; status: string }>(
            'evidence',
            task.id,
          )
          .filter((r) => r.artifactHash === candidate.artifactHash))
          outcomes.push({
            id: receipt.id,
            kind: 'VALIDATION',
            artifactHash: receipt.artifactHash,
            status: receipt.status,
          });
        for (const review of this.store
          .recordsForTask<{ id: string; taskId: string; artifactHash: string; decision: string }>(
            'human-review',
            task.id,
          )
          .filter((r) => r.artifactHash === candidate.artifactHash))
          outcomes.push({
            id: review.id,
            kind: 'VALIDATION',
            artifactHash: review.artifactHash,
            status: 'USER_' + review.decision,
          });
      }
      application.outcomes = outcomes;
    }
    const comparisons: MemoryFeedbackView['comparisons'] = [];
    const groups = new Map<string, CandidateVersion[]>();
    for (const candidate of candidates) {
      const key = canonicalJson([candidate.inputVersion, candidate.conditionSetHash]);
      groups.set(key, [...(groups.get(key) ?? []), candidate]);
    }
    for (const [key, group] of groups) {
      if (group.length < 2) continue;
      const sources = new Set(
        memoryObservationKeys(
          this.store,
          this.artifacts,
          group.flatMap((c) =>
            (
              this.store.getRecord<RuntimeContextView>('runtime-context-view', c.operationId)
                ?.sources ?? []
            )
              .filter((s) => s.exposure === 'CONTENT')
              .flatMap((s) => s.derivedFrom?.map((r) => r.artifactHash) ?? [s.artifactHash]),
          ),
        ),
      );
      const attempts = group.map((c) => {
        if (!c.attemptHash) return null;
        try {
          return CandidateAttemptSchema.parse(
            JSON.parse(this.artifacts.read(c.attemptHash).toString('utf8')),
          );
        } catch {
          return null;
        }
      });
      const comparisonKey = (a: NonNullable<(typeof attempts)[number]>) =>
        canonicalJson([
          a.inputVersion,
          a.contractVersion,
          a.authorizationVersion,
          a.startWorkspaceRevisionHash,
          a.modelBindingHash,
          a.policyHash,
          a.taskBudgetLimit,
          a.scopeBudgetLimit,
          a.availableBudgetAtStart,
        ]);
      const first = attempts[0];
      const comparable =
        !!first && attempts.every((a) => !!a && comparisonKey(a) === comparisonKey(first));
      comparisons.push({
        id: 'memory-comparison-' + hash([task.id, key, group.map((c) => c.id)]).slice(0, 40),
        candidateIds: group.map((c) => c.id),
        comparable,
        reason: comparable
          ? 'COMMON_RECORDED_START_CONDITIONS_MODEL_AND_BUDGET'
          : 'COMMON_START_MODEL_OR_BUDGET_NOT_ESTABLISHED',
        uniqueSourceCount: sources.size,
        uniqueObservationCount: [...sources].filter((s) => s.startsWith('observation:')).length,
        independence: 'NOT_ESTABLISHED',
        commonSourceKeys: [...sources].filter(
          (key) =>
            group.filter((c) =>
              memoryObservationKeys(
                this.store,
                this.artifacts,
                (
                  this.store.getRecord<RuntimeContextView>('runtime-context-view', c.operationId)
                    ?.sources ?? []
                )
                  .filter((s) => s.exposure === 'CONTENT')
                  .flatMap((s) => s.derivedFrom?.map((r) => r.artifactHash) ?? [s.artifactHash]),
              ).includes(key),
            ).length > 1,
        ),
        independenceBasis: ['SOURCE_IDENTITY_DOES_NOT_ESTABLISH_ERROR_OR_EXPERIMENT_INDEPENDENCE'],
        attempts: group.map((c, index) => {
          const operationIds =
            c.attemptOperationIds ??
            this.store
              .listRecords<import('../../contracts/src/model-execution.js').ModelExecutionRecord>(
                'model-execution',
              )
              .filter((e) => !!c.attemptHash && e.attemptHash === c.attemptHash)
              .map((e) => e.operationId);
          const operations = this.store
            .listRecords<import('../../contracts/src/index.js').Operation>('operation')
            .filter((o) => operationIds.includes(o.id));
          const toolRequestIds = this.store
            .listRecords<UserToolRequest>('user-tool-request')
            .filter((r) => operationIds.includes(r.sourceOperationId))
            .map((r) => r.id);
          return {
            candidateId: c.id,
            facts: attempts[index] ?? null,
            operationIds,
            actualCost:
              !operations.length || operations.some((o) => o.actualCost === null)
                ? null
                : operations.reduce((n, o) => n + o.actualCost!, 0),
            toolRequestIds,
            executionJobIds: this.store
              .listRecords<import('../../contracts/src/user-execution.js').ExecutionJob>(
                'execution-job',
              )
              .filter((j) => toolRequestIds.includes(j.toolRequestId))
              .map((j) => j.id),
          };
        }),
        attemptHashes: group.map((c) => c.attemptHash ?? null),
        integration: group
          .map((c) =>
            new IntegrationAuthority(this.store, this.artifacts).check(
              task,
              c.workspaceRevisionHash,
            ),
          )
          .filter(Boolean),
      });
    }
    return {
      exposures: this.store
        .recordsForTask<MemoryExposure>('memory-exposure', task.id)
        .filter((e) => allScopes || e.scopeId === scopeId)
        .slice(-64),
      applications: applications.slice(-32),
      comparisons: comparisons.slice(-8),
      comparisonExperiences: new ComparisonExperienceAuthority(this.store, this.artifacts).view(
        task,
        scopeId,
      ),
    };
  }
}
