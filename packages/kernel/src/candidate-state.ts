import { CoordinationValidationAuthority } from './coordination-validation.js';
import { treatmentReplacement } from './evaluation-intervention.js';
import { IntegrationAuthority } from './integration-state.js';
import { MEMORY_SOURCE_KINDS, memoryIdentity, memorySourceChange } from './memory-lineage.js';
import { MemoryDiscoveryAuthority } from './memory-discovery.js';
import { ProjectMemoryAuthority } from './project-memory.js';
import { ProcedureAuthority } from './procedure-state.js';
import type { ProjectExperience } from '../../contracts/src/runtime-learning.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';
import { createHash } from 'node:crypto';
import {
  canonicalJson,
  HoraeError,
  type Task,
  type EvidenceReceipt,
} from '../../contracts/src/index.js';
import { WorkProposalSchema, type HumanReviewReceipt } from '../../contracts/src/user-task.js';
import type {
  CandidateVersion,
  CandidateAssessment,
  CandidatePortfolio,
  ValidationReceipt,
} from '../../contracts/src/candidates.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');

/** Candidate bodies and check receipts remain their existing immutable artifacts. This is an index. */
export class CandidateAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  propose(
    task: Task,
    input: {
      scopeId?: string;
      turnId: string;
      operationId: string;
      artifactHash: string;
      workspaceRevisionHash: string | null;
      conditionIds?: string[];
      readSet?: CandidateVersion['readSet'];
      dossierRef?: CandidateVersion['dossierRef'];
    },
  ): CandidateVersion {
    const id =
      'candidate-' +
      hash({
        taskId: task.id,
        scopeId: input.scopeId ?? null,
        turnId: input.turnId,
        artifactHash: input.artifactHash,
      }).slice(0, 48);
    const previous = this.store.getRecord<CandidateVersion>('candidate-version', id);
    if (previous) return previous;
    const source = WorkProposalSchema.parse(
      JSON.parse(this.artifacts.read(input.artifactHash).toString('utf8')),
    );
    if (source.kind !== 'candidate')
      throw new HoraeError(
        'CANDIDATE_REQUIRED',
        'Only a complete candidate proposal can enter the portfolio',
      );
    const history = this.versions(task.id).filter((c) => c.scopeId === (input.scopeId ?? null));
    const conditions = input.conditionIds ?? task.criteria.map((c) => c.id);
    const context = this.store.getRecord<RuntimeContextView>(
      'runtime-context-view',
      input.operationId,
    );
    const dependencies: CandidateVersion['readSet'] = (context?.sources ?? [])
      .filter(
        (ref) =>
          ((MEMORY_SOURCE_KINDS as readonly string[]).includes(ref.kind) ||
            ref.kind === 'procedure') &&
          ref.exposure === 'CONTENT',
      )
      .map((ref) =>
        ref.kind === 'procedure'
          ? { kind: 'procedure', id: ref.id, version: ref.artifactHash }
          : (ref.memoryIdentity ?? memoryIdentity(ref.kind, ref.id, ref.artifactHash)!),
      )
      .filter(
        (ref, index, all) =>
          all.findIndex(
            (r) => r.kind === ref.kind && r.id === ref.id && r.version === ref.version,
          ) === index,
      );
    const scopes = this.store.recordsForTask<ClusterScope>('cluster-scope', task.id);
    if (input.scopeId)
      for (const edge of scopes.find((s) => s.id === input.scopeId)?.dependencyEdges ?? []) {
        if (edge.selectedObject)
          dependencies.push({
            kind: 'candidate',
            id: edge.producerScopeId,
            version: edge.selectedObject.artifactHash,
          });
      }
    else
      for (const scope of scopes.filter((s) => s.resolution?.disposition === 'INCLUDE'))
        dependencies.push({
          kind: 'candidate',
          id: scope.id,
          version: scope.resolution!.candidateArtifactHash,
        });
    const createdSequence = this.store.appendEvent({
      taskId: task.id,
      type: 'CandidateVersionRecorded',
      payload: {
        candidateId: id,
        artifactHash: input.artifactHash,
        scopeId: input.scopeId ?? null,
      },
    });
    const attemptHash = this.store.getRecord<{ attemptHash?: string }>(
      'model-execution',
      input.operationId,
    )?.attemptHash;
    const execution = this.store.getRecord<
      import('../../contracts/src/model-execution.js').ModelExecutionRecord
    >('model-execution', input.operationId);
    const recentOps = new Set(
      this.store
        .events(task.id, history.at(-1)?.createdSequence ?? 0)
        .filter((e) => e.type === 'OperationAdmitted')
        .map(
          (e) =>
            (
              (e.payload as { detail?: { operationId: string } }).detail ??
              (e.payload as { operationId: string })
            ).operationId,
        ),
    );
    const attemptOperationIds = attemptHash
      ? this.store
          .recordsForTask<import('../../contracts/src/model-execution.js').ModelExecutionRecord>(
            'model-execution',
            task.id,
          )
          .filter(
            (e) =>
              e.attemptHash === attemptHash ||
              (recentOps.has(e.operationId) &&
                (e.contextJobId || e.consumer?.workUnitId) &&
                (e.contextJobId
                  ? this.store.getRecord<{ consumer: { scopeEpoch: number } }>(
                      'context-job',
                      e.contextJobId,
                    )?.consumer.scopeEpoch
                  : this.store.getRecord<{ consumer?: { epoch: number } }>(
                      'reasoning-work-unit',
                      e.consumer!.workUnitId!,
                    )?.consumer?.epoch) ===
                  (input.scopeId
                    ? scopes.find((s) => s.id === input.scopeId)?.epoch
                    : task.ownerEpoch) &&
                e.consumer?.runId === execution?.consumer?.runId &&
                (e.consumer?.scopeId === 'root' ? null : (e.consumer?.scopeId ?? null)) ===
                  (input.scopeId ?? null) &&
                e.originRuntime?.generation === execution?.originRuntime?.generation &&
                e.inputVersion === task.inputVersion &&
                e.contractVersion === task.contractVersion),
          )
          .map((e) => e.operationId)
      : undefined;
    const candidate: CandidateVersion = {
      ...(attemptHash ? { attemptHash, attemptOperationIds: attemptOperationIds! } : {}),
      id,
      taskId: task.id,
      scopeId: input.scopeId ?? null,
      parentCandidateId: history.at(-1)?.id ?? null,
      turnId: input.turnId,
      operationId: input.operationId,
      artifactHash: input.artifactHash,
      version: history.length + 1,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      conditionIds: conditions,
      conditionSetHash: hash(task.criteria.filter((c) => conditions.includes(c.id))),
      workspaceRevisionHash: input.workspaceRevisionHash,
      dossierRef: input.dossierRef ?? null,
      readSet: input.readSet ?? dependencies,
      createdSequence,
    };
    this.store.putRecord('candidate-version', id, candidate);
    return candidate;
  }
  versions(taskId: string): CandidateVersion[] {
    return this.store
      .recordsForTask<CandidateVersion>('candidate-version', taskId)
      .sort((a, b) => a.createdSequence - b.createdSequence);
  }
  assess(task: Task, candidate: CandidateVersion): CandidateAssessment {
    const reasons: string[] = [];
    if (
      candidate.inputVersion !== task.inputVersion ||
      candidate.contractVersion !== task.contractVersion ||
      candidate.conditionSetHash !==
        hash(task.criteria.filter((c) => candidate.conditionIds.includes(c.id)))
    )
      reasons.push('CONDITIONS_CHANGED');
    if (candidate.authorizationVersion !== task.authorizationVersion)
      reasons.push('AUTHORIZATION_CHANGED');
    for (const dependency of candidate.readSet) {
      if (dependency.kind === 'procedure') {
        try {
          new ProcedureAuthority(this.store, this.artifacts).validateReference(
            task,
            candidate.scopeId,
            dependency.version,
          );
        } catch {
          reasons.push('PROCEDURE_DEPENDENCY_CHANGED');
        }
      }
      if (
        dependency.kind === 'personal-memory' &&
        !new MemoryDiscoveryAuthority(this.store, this.artifacts).readablePersonal(
          task,
          dependency.id,
          dependency.version,
        )
      )
        reasons.push('PERSONAL_MEMORY_DEPENDENCY_CHANGED');
      if (
        dependency.kind === 'memory-case' &&
        !new MemoryDiscoveryAuthority(this.store, this.artifacts).readableCase(
          task,
          candidate.scopeId,
          dependency.id,
          dependency.version,
        )
      )
        reasons.push('MEMORY_CASE_DEPENDENCY_CHANGED');
      if (dependency.kind === 'project-memory') {
        const entry = this.store.getRecord<ProjectExperience>('project-memory', dependency.id);
        if (
          !entry ||
          entry.version !== dependency.version ||
          entry.status !== 'ACTIVE' ||
          new ProjectMemoryAuthority(this.store, this.artifacts).freshness(task, entry)
        )
          reasons.push('PROJECT_MEMORY_DEPENDENCY_CHANGED');
      }
      if (
        dependency.kind === 'memory' &&
        ((() => {
          const entry = this.store.getRecord<{ version: string }>('task-memory', dependency.id);
          return entry
            ? (treatmentReplacement(
                this.store,
                this.artifacts,
                task.id,
                candidate.scopeId,
                dependency.id,
                entry.version,
              )?.version ?? entry.version)
            : null;
        })() !== dependency.version ||
          memorySourceChange(this.store, this.artifacts, [dependency.version]))
      )
        reasons.push('MEMORY_DEPENDENCY_CHANGED');
      if (
        dependency.kind === 'candidate' &&
        this.store.getRecord<ClusterScope>('cluster-scope', dependency.id)?.candidate
          ?.artifactHash !== dependency.version
      )
        reasons.push('DEPENDENCY_CANDIDATE_CHANGED');
      try {
        this.artifacts.read(dependency.version);
      } catch {
        reasons.push('DEPENDENCY_SOURCE_UNAVAILABLE');
      }
    }
    if (
      candidate.dossierRef &&
      this.store.getRecord<{ artifactHash: string }>('research-current', task.id)?.artifactHash !==
        candidate.dossierRef.artifactHash
    )
      reasons.push('DOSSIER_SUPERSEDED');
    const receipts: ValidationReceipt[] = [];
    let structural: ValidationReceipt['status'] = 'PASS';
    try {
      const proposal = WorkProposalSchema.parse(
        JSON.parse(this.artifacts.read(candidate.artifactHash).toString('utf8')),
      );
      if (proposal.kind !== 'candidate') structural = 'FAIL';
      if (candidate.workspaceRevisionHash) this.artifacts.read(candidate.workspaceRevisionHash);
    } catch {
      structural = 'HARNESS_ERROR';
      reasons.push('CANDIDATE_SOURCE_UNAVAILABLE');
    }
    if (structural === 'FAIL') reasons.push('STRUCTURE_FAILED');
    receipts.push({
      id: candidate.id + ':structure',
      candidateId: candidate.id,
      artifactHash: candidate.artifactHash,
      layer: 'STRUCTURE',
      checkerId: 'work-proposal-schema',
      checkerVersion: '1',
      conditionIds: [],
      status: structural,
      sourceId: candidate.turnId,
      reason: 'Schema and referenced workspace availability only.',
    });
    for (const job of this.store
      .recordsForTask<ExecutionJob>('execution-job', task.id)
      .filter(
        (j) =>
          j.workspaceRevisionHash === candidate.workspaceRevisionHash &&
          j.state === 'CLEANED' &&
          j.resultArtifactHash,
      ))
      receipts.push({
        id: job.id,
        candidateId: candidate.id,
        artifactHash: job.resultArtifactHash!,
        layer: 'EXECUTION',
        checkerId: 'isolated-execution',
        checkerVersion: String(job.environmentRevision),
        conditionIds: [],
        status:
          job.outcome === 'EXITED' && job.observation?.exitCode === 0
            ? 'PASS'
            : job.outcome === 'HARNESS_ERROR'
              ? 'HARNESS_ERROR'
              : 'INCONCLUSIVE',
        sourceId: job.id,
        reason: 'Execution outcome does not establish semantic condition coverage.',
      });
    const integration = new IntegrationAuthority(this.store, this.artifacts).check(
      task,
      candidate.workspaceRevisionHash,
    );
    if (
      new IntegrationAuthority(this.store, this.artifacts).required(
        task,
        candidate.workspaceRevisionHash,
      )
    )
      reasons.push('INTEGRATION_VALIDATION_REQUIRED');
    if (integration)
      receipts.push({
        id: candidate.id + ':integration',
        candidateId: candidate.id,
        artifactHash: integration.receiptArtifactHash ?? candidate.artifactHash,
        layer: 'EXECUTION',
        checkerId: 'composition-execution',
        checkerVersion: '1',
        conditionIds: [],
        status: integration.status === 'PASS' ? 'PASS' : 'INCONCLUSIVE',
        sourceId: integration.jobId ?? integration.workspaceRevisionHash,
        reason: integration.scope,
      });
    const semantic = new CoordinationValidationAuthority(this.store, this.artifacts).checks(
      task,
      candidate,
    );
    receipts.push(...semantic.receipts);
    if (semantic.missing.length)
      reasons.push('COMPOSITION_CHECKS_REQUIRED:' + semantic.missing.join(','));
    const coverage = new Set<string>(
      semantic.receipts.filter((r) => r.status === 'PASS').flatMap((r) => r.conditionIds),
    );
    for (const e of this.store
      .recordsForTask<EvidenceReceipt>('evidence', task.id)
      .filter(
        (e) =>
          e.artifactHash === candidate.artifactHash &&
          e.inputVersion === task.inputVersion &&
          e.contractVersion === task.contractVersion,
      )) {
      receipts.push({
        id: e.id,
        candidateId: candidate.id,
        artifactHash: e.artifactHash,
        layer: 'DOMAIN',
        checkerId: e.checkerId,
        checkerVersion: e.checkerVersion,
        conditionIds: [e.criterionId],
        status: e.status,
        sourceId: e.id,
        reason: e.reason,
      });
      if (e.status === 'PASS') coverage.add(e.criterionId);
    }
    for (const review of this.store
      .recordsForTask<HumanReviewReceipt>('human-review', task.id)
      .filter(
        (r) =>
          r.turnId === candidate.turnId &&
          r.artifactHash === candidate.artifactHash &&
          r.inputVersion === candidate.inputVersion &&
          r.contractVersion === candidate.contractVersion,
      )) {
      receipts.push({
        id: review.id,
        candidateId: candidate.id,
        artifactHash: review.artifactHash,
        layer: 'ACCEPTANCE',
        checkerId: 'human.review',
        checkerVersion: '1',
        conditionIds: candidate.conditionIds,
        status: review.decision === 'APPROVE' ? 'PASS' : 'FAIL',
        sourceId: review.id,
        reason: review.assurance,
      });
      if (review.decision === 'APPROVE') candidate.conditionIds.forEach((id) => coverage.add(id));
      else reasons.push('HUMAN_REJECTED');
    }
    const relevant = receipts.filter((r) => r.layer === 'DOMAIN' || r.layer === 'ACCEPTANCE');
    if (relevant.some((r) => r.status === 'FAIL')) reasons.push('CONDITION_FAILED');
    return {
      candidate,
      status: reasons.length
        ? 'INELIGIBLE'
        : candidate.conditionIds.every((id) => coverage.has(id))
          ? 'ELIGIBLE'
          : 'PROPOSED',
      coveredConditionIds: [...coverage],
      reasons,
      receipts,
    };
  }
  portfolio(task: Task): CandidatePortfolio {
    const candidates = this.versions(task.id).map((c) => this.assess(task, c));
    const stored = this.store.getRecord<{ candidateId: string }>(
      'candidate-incumbent',
      task.id,
    )?.candidateId;
    const eligible = candidates.filter(
      (c) => c.candidate.scopeId === null && c.status === 'ELIGIBLE',
    );
    // Stable incumbent wins ties. Newer or more verbose output is not a quality metric.
    const stable = eligible.find((c) => c.candidate.id === stored) ?? eligible[0];
    const quality = new CoordinationValidationAuthority(this.store, this.artifacts);
    const incumbent = quality.choose(
      task,
      eligible.map((c) => c.candidate),
      stable?.candidate,
    );
    return {
      incumbentCandidateId: incumbent?.id ?? null,
      candidates,
      quality: candidates.map((c) => ({
        candidateId: c.candidate.id,
        measurement: quality.measurement(task, c.candidate),
      })),
    };
  }
  refresh(task: Task): void {
    const portfolio = this.portfolio(task);
    this.store.putRecord('candidate-incumbent', task.id, {
      candidateId: portfolio.incumbentCandidateId,
    });
    const state = this.store.getRecord<Record<string, unknown>>('single-runtime', task.id);
    if (state)
      this.store.putRecord('single-runtime', task.id, {
        ...state,
        incumbentCandidateId: portfolio.incumbentCandidateId,
      });
  }
  selectable(task: Task, id: string, artifactHash: string): CandidateVersion {
    const candidate = this.versions(task.id).find(
      (c) => c.id === id && c.artifactHash === artifactHash && c.scopeId === null,
    );
    if (!candidate) throw new HoraeError('CANDIDATE_NOT_FOUND', 'Candidate is not in this task');
    const assessment = this.assess(task, candidate);
    if (assessment.status === 'INELIGIBLE')
      throw new HoraeError('CANDIDATE_INAPPLICABLE', assessment.reasons.join(', '));
    return candidate;
  }
}
