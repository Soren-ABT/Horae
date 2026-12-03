import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  CompositionReportSchema,
  type CoordinationProposal,
} from '../../contracts/src/delegation.js';
import type { CandidateVersion, ValidationReceipt } from '../../contracts/src/candidates.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import { ExecutionArtifactManifestSchema } from '../../contracts/src/execution.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { ObjectAuthority } from './object-state.js';
import { WorkPlanAuthority, activeDelegationPolicy } from './work-plan.js';
import { verifyExecutionArtifacts } from '../../execution/src/artifact-profile.js';
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
interface Validation {
  taskId: string;
  operationId: string;
  reportHash: string;
  jobId: string;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  checkerHash: string;
  checkerPath: string;
  checkerVersion: string;
  definitionHash: string;
  workspaceRevisionHash: string | null;
  dossierHash: string | null;
  id: string;
  kind: 'CHECK' | 'MEASUREMENT';
  status: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  diagnostic: string;
  failureInput: string | null;
  value: number | null;
  uncertainty: number | null;
  observationKeys: string[];
  inputBound?: boolean;
}
/** Actual checker outputs are tied to their precise inputs and executable, never to exit code alone. */
export class CoordinationValidationAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  record(
    task: Task,
    scopeId: string | null,
    operationId: string,
    refs: NonNullable<CoordinationProposal['validation']>,
  ) {
    const plan = new WorkPlanAuthority(this.store, this.artifacts).current(task.id);
    if (
      !plan ||
      plan.inputVersion !== task.inputVersion ||
      plan.contractVersion !== task.contractVersion
    )
      throw new HoraeError('WORK_PLAN_REQUIRED', 'Checks require the current work plan');
    for (const ref of refs) {
      const object = new ObjectAuthority(this.store, this.artifacts).get(
        task,
        scopeId,
        ref.objectId,
        ref.version,
      );
      const source = this.store.getRecord<{ sourceId: string }>('runtime-object', object.id)!;
      const job = this.store.getRecord<ExecutionJob>('execution-job', source.sourceId);
      if (
        !job ||
        job.taskId !== task.id ||
        job.state !== 'CLEANED' ||
        job.outcome !== 'EXITED' ||
        job.observation?.exitCode !== 0 ||
        job.output?.completeness !== 'OUTPUTS_VERIFIED' ||
        !job.output.artifactManifestHash ||
        !job.handle ||
        job.inputVersion !== task.inputVersion ||
        job.contractVersion !== task.contractVersion ||
        job.authorizationVersion !== task.authorizationVersion
      )
        throw new HoraeError(
          'COMPOSITION_EXECUTION_REQUIRED',
          'Use an exported object from a completed, verified checker execution',
        );
      verifyExecutionArtifacts(this.artifacts, job.output.artifactManifestHash, job.descriptor, {
        ...job.handle,
        exitCode: job.observation.exitCode,
      });
      const manifest = ExecutionArtifactManifestSchema.parse(
        JSON.parse(this.artifacts.read(job.output.artifactManifestHash).toString('utf8')),
      );
      if (!manifest.entries.some((e) => e.artifactHash === object.version))
        throw new HoraeError(
          'COMPOSITION_EXPORT_MISMATCH',
          'Report must be an actual exported output',
        );
      const report = CompositionReportSchema.parse(
        JSON.parse(this.artifacts.read(object.version).toString('utf8')),
      );
      const transform = this.store.getRecord<{ inputRefs: Array<{ version: string }> }>(
        'object-transform',
        job.toolRequestId,
      );
      const actualInputs = new Set([
        ...job.descriptor.inputEntries.map((e) => e.artifactHash),
        ...(transform?.inputRefs ?? []).map((i) => i.version),
      ]);
      if (report.inputs.some((i) => !actualInputs.has(i.artifactHash)))
        throw new HoraeError(
          'COMPOSITION_INPUT_NOT_EXECUTED',
          'Reported input must be present in the frozen execution input',
        );
      if (
        report.workspaceRevisionHash === null
          ? !report.dossierHash || !actualInputs.has(report.dossierHash)
          : report.workspaceRevisionHash !== job.workspaceRevisionHash
      )
        throw new HoraeError(
          'COMPOSITION_SUBJECT_MISMATCH',
          'Checker must run against the reported workspace',
        );
      const inputs = [...plan.inputs, ...plan.works.flatMap((w) => w.inputVersions)];
      for (const result of [
        ...report.checks.map((c) => ({ kind: 'CHECK' as const, result: c })),
        ...report.measurements.map((m) => ({ kind: 'MEASUREMENT' as const, result: m })),
      ]) {
        const definition =
          result.kind === 'CHECK'
            ? plan.composition.find((c) => c.id === result.result.id)
            : plan.objective?.id === result.result.id
              ? plan.objective
              : null;
        if (!definition)
          throw new HoraeError(
            'COMPOSITION_CHECK_UNKNOWN',
            'Report names an unplanned check or metric',
          );
        const request = job.descriptor.request;
        // The first supported checker is a directly executed, versioned Node/Python file.
        if (
          !['node', 'python', 'python3'].includes(request.argv[0]!) ||
          request.argv[1]?.replace(/^\.\//, '') !== definition.checkerPath ||
          (request.cwdRelative && request.cwdRelative !== '.') ||
          !job.descriptor.inputEntries.some(
            (e) => e.path === definition.checkerPath && e.artifactHash === definition.checkerHash,
          )
        )
          throw new HoraeError(
            'COMPOSITION_CHECKER_MISMATCH',
            'Run the pinned checker file directly with node or python from the workspace root',
          );
        if (
          'inputIds' in definition &&
          definition.inputIds.some(
            (id) =>
              !report.inputs.some(
                (r) =>
                  r.id === id &&
                  inputs.some((i) => i.id === id && i.artifactHash === r.artifactHash),
              ),
          )
        )
          throw new HoraeError(
            'COMPOSITION_INPUT_MISMATCH',
            'Report must name every relevant input version',
          );
        const inputBound = 'scope' in definition && definition.scope === 'INPUTS';
        if (
          inputBound &&
          (!definition.inputIds.length ||
            job.descriptor.inputEntries.some(
              (entry) =>
                entry.artifactHash !== definition.checkerHash &&
                !inputs.some(
                  (i) =>
                    definition.inputIds.includes(i.id) && i.artifactHash === entry.artifactHash,
                ),
            ))
        )
          throw new HoraeError(
            'COMPOSITION_INPUT_SCOPE',
            'An input-scoped checker must execute in an isolated workspace containing only its pinned checker and declared inputs',
          );
        const r = result.result;
        if (
          'quantity' in r &&
          'quantity' in definition &&
          (r.quantity !== definition.quantity || r.unit !== definition.unit)
        )
          throw new HoraeError(
            'QUALITY_MEASUREMENT_MISMATCH',
            'Quantity and unit must match the frozen objective',
          );
        const receipt: Validation = {
          taskId: task.id,
          operationId,
          reportHash: object.version,
          jobId: job.id,
          inputBound,
          inputVersion: task.inputVersion,
          contractVersion: task.contractVersion,
          authorizationVersion: task.authorizationVersion,
          checkerHash: definition.checkerHash,
          checkerPath: definition.checkerPath,
          checkerVersion: definition.checkerVersion,
          definitionHash: this.definitionHash(task.id, definition),
          workspaceRevisionHash: report.workspaceRevisionHash,
          dossierHash: report.dossierHash,
          id: r.id,
          kind: result.kind,
          status: 'status' in r ? r.status : 'PASS',
          diagnostic:
            'diagnostic' in r
              ? r.diagnostic
              : 'Executed measurement; independent confirmation is separate',
          failureInput: 'failureInput' in r ? r.failureInput : null,
          value: 'value' in r ? r.value : null,
          uncertainty: 'uncertainty' in r ? r.uncertainty : null,
          observationKeys:
            'observationIds' in r
              ? r.observationIds.map(
                  (id) =>
                    `observation:${id}:${definition.checkerHash}:${job.descriptor.profileHash}`,
                )
              : [],
        };
        const key = hash([task.id, object.version, definition, r.id]);
        if (!this.store.getRecord('composition-validation', key)) {
          this.store.putRecord('composition-validation', key, receipt);
          this.store.appendEvent({
            taskId: task.id,
            type: 'CompositionValidated',
            payload: {
              id: r.id,
              status: receipt.status,
              reportHash: object.version,
              jobId: job.id,
            },
          });
        }
      }
    }
  }
  private definitionHash(taskId: string, definition: unknown) {
    const d = definition as { inputIds?: string[] };
    const plan = new WorkPlanAuthority(this.store, this.artifacts).current(taskId);
    const inputs = plan
      ? [...plan.inputs, ...plan.works.flatMap((w) => w.inputVersions)].filter((i) =>
          d.inputIds?.includes(i.id),
        )
      : [];
    return inputs.length ? hash([definition, inputs]) : hash(definition);
  }
  private applicable(
    task: Task,
    candidate: Pick<
      CandidateVersion,
      'workspaceRevisionHash' | 'inputVersion' | 'contractVersion' | 'authorizationVersion'
    > & { dossierRef: { artifactHash: string } | null },
    definition: unknown,
  ) {
    const d = definition as { scope?: string; inputIds?: string[] },
      versions = new Set<string>(candidate.dossierRef ? [candidate.dossierRef.artifactHash] : []);
    if (d.scope === 'INPUTS' && candidate.workspaceRevisionHash) {
      try {
        const workspace = JSON.parse(
          this.artifacts.read(candidate.workspaceRevisionHash).toString('utf8'),
        );
        const manifest = JSON.parse(
          this.artifacts.read(workspace.project.manifestHash).toString('utf8'),
        );
        for (const entry of manifest.entries ?? [])
          if (typeof entry.artifactHash === 'string') versions.add(entry.artifactHash);
      } catch {
        /* Missing or changed originals cannot justify selective reuse. */
      }
    }
    const plan = new WorkPlanAuthority(this.store, this.artifacts).current(task.id);
    const inputSubjectMatches =
      d.scope === 'INPUTS' &&
      !!d.inputIds?.length &&
      d.inputIds.every((id) =>
        [...(plan?.inputs ?? []), ...(plan?.works.flatMap((w) => w.inputVersions) ?? [])].some(
          (i) => i.id === id && versions.has(i.artifactHash),
        ),
      );
    return this.store
      .recordsForTask<Validation>('composition-validation', task.id)
      .filter(
        (r) =>
          r.definitionHash === this.definitionHash(task.id, definition) &&
          ((inputSubjectMatches && r.inputBound) ||
            (r.workspaceRevisionHash === candidate.workspaceRevisionHash &&
              r.dossierHash === (candidate.dossierRef?.artifactHash ?? null))) &&
          r.inputVersion === candidate.inputVersion &&
          r.contractVersion === candidate.contractVersion &&
          r.authorizationVersion === candidate.authorizationVersion,
      );
  }
  summary(task: Task) {
    const plan = new WorkPlanAuthority(this.store, this.artifacts).current(task.id);
    const workspaceRevisionHash =
      this.store.getRecord<{ revisionHash: string }>('user-workspace', task.id)?.revisionHash ??
      null;
    const dossier = this.store.getRecord<{ artifactHash: string; revision: number }>(
      'research-current',
      task.id,
    );
    return (plan?.composition ?? []).map((definition) => {
      const records = this.applicable(
        task,
        {
          workspaceRevisionHash,
          dossierRef: dossier ? { artifactHash: dossier.artifactHash } : null,
          inputVersion: task.inputVersion,
          contractVersion: task.contractVersion,
          authorizationVersion: task.authorizationVersion,
        },
        definition,
      );
      const record = records.find((r) => r.status !== 'PASS') ?? records.at(-1);
      return {
        id: definition.id,
        status: record?.status ?? ('NOT_CHECKED' as const),
        diagnostic:
          record?.diagnostic ?? 'Execute the pinned checker against the current combination.',
        failureInput: record?.failureInput ?? null,
        reportHash: record?.reportHash ?? null,
      };
    });
  }
  checks(
    task: Task,
    candidate: CandidateVersion | undefined,
  ): { receipts: ValidationReceipt[]; missing: string[] } {
    const plan = new WorkPlanAuthority(this.store, this.artifacts).current(task.id);
    if (!candidate) return { receipts: [], missing: plan?.composition.map((c) => c.id) ?? [] };
    if (candidate.scopeId || !plan) return { receipts: [], missing: [] };
    const receipts: ValidationReceipt[] = [],
      missing: string[] = [];
    for (const definition of plan.composition) {
      const records = this.applicable(task, candidate, definition);
      if (!records.some((r) => r.status === 'PASS') || records.some((r) => r.status !== 'PASS'))
        missing.push(definition.id);
      for (const r of records)
        receipts.push({
          id: candidate.id + ':' + r.reportHash + ':' + r.id,
          candidateId: candidate.id,
          artifactHash: r.reportHash,
          layer: 'DOMAIN',
          checkerId: definition.id,
          checkerVersion: definition.checkerVersion,
          conditionIds: definition.criterionIds,
          status: r.status,
          sourceId: r.jobId,
          reason: r.diagnostic,
        });
    }
    return { receipts, missing };
  }
  measurement(task: Task, candidate: CandidateVersion) {
    const objective = new WorkPlanAuthority(this.store, this.artifacts).current(task.id)?.objective;
    if (!objective) return null;
    const records = this.applicable(task, candidate, objective).filter(
      (r) => r.kind === 'MEASUREMENT' && r.value !== null && r.uncertainty !== null,
    );
    // Do not silently select the best of noisy repeated measurements.
    if (!records.length) return null;
    const lower = Math.min(...records.map((r) => r.value! - r.uncertainty!)),
      upper = Math.max(...records.map((r) => r.value! + r.uncertainty!));
    return {
      objectiveId: objective.id,
      lower,
      upper,
      reportHashes: [...new Set(records.map((r) => r.reportHash))],
      uniqueObservationCount: new Set(records.flatMap((r) => r.observationKeys)).size,
      independentlyConfirmed: false,
    };
  }
  choose(task: Task, candidates: CandidateVersion[], incumbent: CandidateVersion | undefined) {
    const objective = new WorkPlanAuthority(this.store, this.artifacts).current(task.id)?.objective;
    if (
      !objective ||
      !incumbent ||
      activeDelegationPolicy(this.store, this.artifacts, task.id)?.selection !== 'VERIFIED_METRIC'
    )
      return incumbent;
    let best = incumbent;
    for (const candidate of candidates) {
      const a = this.measurement(task, best),
        b = this.measurement(task, candidate);
      if (!a || !b) continue;
      if (
        objective.direction === 'MINIMIZE'
          ? b.upper + objective.minimumImprovement < a.lower
          : b.lower - objective.minimumImprovement > a.upper
      )
        best = candidate;
    }
    return best;
  }
}
