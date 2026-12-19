import { learningPolicy } from '../../contracts/src/runtime-learning.js';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  BASELINE_POLICY,
  HarnessPolicyManifestSchema,
  type HarnessPolicyManifest,
  type HarnessPolicyVersion,
  type RunPolicyBinding,
  type EvaluationReport,
} from '../../contracts/src/runtime-learning.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { TaskRuntimeBinding } from '../../contracts/src/runtime.js';
import type { UserTaskState } from '../../contracts/src/user-task.js';
import type { TaskResourceSnapshot } from '../../contracts/src/model-resources.js';
import { contextManagerInstructions } from './context-manager-instructions.js';
import { freezeAgentMd } from './agent-md-library.js';
import { preparingManual } from './evaluation-agent-md.js';

/** Policies select implementations; they cannot replace authorization, budgets or graders. */
export class HarnessPolicyAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  publish(raw: unknown): HarnessPolicyVersion {
    const manifest = HarnessPolicyManifestSchema.parse(raw);
    for (const reference of manifest.evaluationRefs) this.artifacts.read(reference);
    const learning = learningPolicy(manifest);
    if (learning) {
      this.artifacts.read(learning.memoryLearning.instructionBundleHash);
      for (const program of learning.memoryLearning.programs)
        this.artifacts.read(program.artifactHash);
    }
    const hash = this.artifacts.put(canonicalJson(manifest)).hash;
    const old = this.store.getRecord<HarnessPolicyVersion>('harness-policy', hash);
    if (old) return this.get(hash);
    const state =
      canonicalJson(manifest) === canonicalJson(BASELINE_POLICY) ? 'BASELINE' : 'EXPERIMENTAL';
    const createdSequence = this.store.appendEvent({
      taskId: null,
      type: 'HarnessPolicyPublished',
      payload: { hash, state },
    });
    const record: HarnessPolicyVersion = {
      hash,
      manifest,
      state,
      createdSequence,
      validationHash: null,
    };
    this.store.putRecord('harness-policy', hash, record);
    return record;
  }
  get(hash: string): HarnessPolicyVersion {
    const version = this.store.getRecord<HarnessPolicyVersion>('harness-policy', hash);
    if (!version) throw new HoraeError('POLICY_NOT_FOUND', 'Select a published policy');
    const manifest = HarnessPolicyManifestSchema.parse(
      JSON.parse(this.artifacts.read(hash).toString('utf8')),
    );
    if (canonicalJson(manifest) !== canonicalJson(version.manifest))
      throw new HoraeError('POLICY_SOURCE_CHANGED', 'Policy original and record differ');
    return { ...version, manifest };
  }
  baseline(architecture: 'SINGLE' | 'ULTRA') {
    const current = this.store.getRecord<{ hash: string }>('harness-policy-default', architecture);
    return current ? this.get(current.hash) : this.publish(BASELINE_POLICY);
  }
  list() {
    return this.store
      .listRecords<HarnessPolicyVersion>('harness-policy')
      .map((x) => this.get(x.hash));
  }
  current(taskId: string): { hash: string | null; manifest: HarnessPolicyManifest } {
    const user = this.store.getRecord<UserTaskState>('user-state', taskId);
    const frozen = user?.runId
      ? this.store.getRecord<RunPolicyBinding>('runtime-run-policy', user.runId)
      : undefined;
    return frozen
      ? { hash: frozen.policyHash, manifest: this.get(frozen.policyHash).manifest }
      : { hash: null, manifest: BASELINE_POLICY };
  }
  freeze(taskId: string, runId: string): RunPolicyBinding | null {
    freezeAgentMd(this.store, this.artifacts, taskId, runId, preparingManual(this.store, taskId));
    const runtime = this.store.getRecord<TaskRuntimeBinding>('task-runtime', taskId);
    if (!runtime) return null;
    const old = this.store.getRecord<RunPolicyBinding>('runtime-run-policy', runId);
    if (old) {
      this.get(old.policyHash);
      return old;
    }
    const selection = this.store.getRecord<{ hash: string }>('task-policy-selection', taskId);
    let version = selection ? this.get(selection.hash) : this.baseline(runtime.architecture);
    const resources = this.store.getRecord<TaskResourceSnapshot>('task-resources', taskId);
    if (!selection && resources?.preferences.contextManagement && version.manifest.version === 2) {
      const instructions = contextManagerInstructions();
      this.artifacts.put(canonicalJson(instructions.files));
      version = this.publish({
        ...version.manifest,
        version: 3,
        name: 'Event context management v3',
        implementation: 'runtime-policy-v3',
        manager: {
          enabled: true,
          role: 'CONTEXT',
          instructionBundleHash: instructions.hash,
          maxModelCalls: 3,
          maxReadCalls: 8,
          maxReadBytes: 65536,
          maxCandidateCount: 128,
          maxCandidateBytes: 24576,
        },
      });
    }
    if (!version.manifest.architectures.includes(runtime.architecture))
      throw new HoraeError('POLICY_ARCHITECTURE_MISMATCH', 'Policy does not support this runtime');
    const sequence = this.store.appendEvent({
      taskId,
      type: 'RunPolicyFrozen',
      payload: { runId, policyHash: version.hash },
    });
    const frozen = { taskId, runId, policyHash: version.hash, sequence };
    this.store.putRecord('runtime-run-policy', runId, frozen);
    this.store.putRecord('task-runtime', taskId, {
      ...runtime,
      revision: runtime.revision + 1,
      policyArtifactHash: version.hash,
    });
    return frozen;
  }
  select(taskId: string, policyHash: string, allowExperimental: boolean) {
    const runtime = this.store.getRecord<TaskRuntimeBinding>('task-runtime', taskId);
    const policy = this.get(policyHash);
    if (!runtime || !policy.manifest.architectures.includes(runtime.architecture))
      throw new HoraeError('POLICY_ARCHITECTURE_MISMATCH', 'Policy does not support this runtime');
    if (policy.state === 'EXPERIMENTAL' && !allowExperimental)
      throw new HoraeError('POLICY_EXPERIMENTAL', 'Experimental policies need explicit selection');
    this.store.putRecord('task-policy-selection', taskId, { hash: policyHash });
    this.store.appendEvent({
      taskId,
      type: 'NextRunPolicySelected',
      payload: { policyHash, allowExperimental },
    });
  }
  validateDefault(reportHash: string) {
    return this.store.transaction(() => this.activateDefault(reportHash));
  }
  private activateDefault(reportHash: string) {
    const report = this.store.getRecord<EvaluationReport>('evaluation-report', reportHash);
    if (
      !report ||
      report.version !== 3 ||
      !report.protocolVerified ||
      !report.confirmationDesign ||
      canonicalJson(report) !== this.artifacts.read(reportHash).toString('utf8') ||
      report.purpose !== 'MODEL_QUALITY' ||
      !report.runBound ||
      !report.byArchitecture?.length ||
      !report.byArchitecture.every((a) => a.eligible && a.lower95 > 0) ||
      !report.eligibleForDefault ||
      !report.protocolPassed ||
      report.lower95 <= 0 ||
      report.criticalRegressions.length
    )
      throw new HoraeError(
        'POLICY_EVALUATION_REQUIRED',
        'Independent confirmation has not passed the default gate',
      );
    const policy = this.get(report.candidateHash);
    if (
      !policy.manifest.architectures.every((a) =>
        report.byArchitecture!.some((b) => b.architecture === a && b.eligible),
      )
    )
      throw new HoraeError(
        'POLICY_ARCHITECTURE_UNCONFIRMED',
        'Confirm each supported runtime before changing its default',
      );
    if (
      policy.manifest.architectures.every((a) => {
        const current = this.store.getRecord<{ hash: string; reportHash: string }>(
          'harness-policy-default',
          a,
        );
        return current?.hash === policy.hash && current.reportHash === reportHash;
      })
    )
      return policy;
    for (const architecture of policy.manifest.architectures) {
      const expected = report.confirmationDesign!.expectedDefaultsByArchitecture[architecture];
      if (!expected || this.baseline(architecture).hash !== expected)
        throw new HoraeError(
          'POLICY_DEFAULT_CHANGED',
          'The ' + architecture + ' default changed since the experiment was frozen',
        );
    }
    this.store.putRecord('harness-policy', policy.hash, {
      ...policy,
      state: 'VALIDATED',
      validationHash: reportHash,
    });
    for (const architecture of policy.manifest.architectures)
      this.store.putRecord('harness-policy-default', architecture, {
        hash: policy.hash,
        reportHash,
      });
    this.store.appendEvent({
      taskId: null,
      type: 'DefaultPolicyValidated',
      payload: { policyHash: policy.hash, reportHash },
    });
    return this.get(policy.hash);
  }
}
