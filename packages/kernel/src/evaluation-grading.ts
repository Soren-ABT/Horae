import { z } from 'zod';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { gradedProcedureValidations } from '../../storage/src/evaluation-records.js';
import type { EvaluationPack } from '../../contracts/src/runtime-learning.js';
import type { EvaluationTrialReceipt } from './evaluation-trials.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import { IntegrationAuthority } from './integration-state.js';
import { CoordinationValidationAuthority } from './coordination-validation.js';
import { verifyExecutionArtifacts } from '../../execution/src/artifact-profile.js';
import { ExecutionArtifactManifestSchema } from '../../contracts/src/execution.js';
import { loadWorkspaceRevision } from '../../workspaces/src/index.js';
import { ProjectManifestSchema } from '../../contracts/src/project.js';
import { dirname } from 'node:path';
import { gradedCandidate, selectedDeliveryContext } from './evaluation-delivery.js';
import { readEvaluationAnswer } from './evaluation-answer.js';

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Assertion = z.strictObject({ path: z.string().min(1), artifactHash: Hash.nullable() });
const AtomicGrader = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('EXECUTION_RECIPE'),
    recipe: z.enum([
      'CURRENT',
      'STRONG_SINGLE',
      'INDEPENDENT_CANDIDATES',
      'FIXED_ULTRA',
      'CONDITIONAL_RULES',
    ]),
  }),
  z.strictObject({ kind: z.literal('EXACT_JSON') }),
  z.strictObject({
    kind: z.literal('STRUCTURED_VALUES'),
    paths: z.array(z.array(z.string()).min(1)).min(1),
    tolerance: z.number().nonnegative(),
  }),
  z.strictObject({ kind: z.literal('EVIDENCE_BOUND'), requiredHashes: z.array(Hash).min(1) }),
  z.strictObject({
    kind: z.literal('CODE_BEHAVIOR'),
    argv: z.array(z.string()).min(1),
    expectedExitCode: z.number().int().nonnegative(),
    expectedArtifacts: z.array(Assertion).min(1).optional(),
    checker: z.strictObject({ path: z.string().min(1), artifactHash: Hash }).optional(),
  }),
  z.strictObject({ kind: z.literal('INTEGRATION') }),
  z.strictObject({ kind: z.literal('COMPOSITION'), checkerIds: z.array(z.string().min(1)).min(1) }),
  z.strictObject({
    kind: z.literal('WORKSPACE_STATE'),
    entries: z.array(Assertion).min(1),
    exactPaths: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('PROCEDURE'), version: Hash }),
  z.strictObject({ kind: z.literal('RUBRIC_REVIEW'), rubricHash: Hash, calibrationHash: Hash }),
]);
export const EvaluationGraderSchema = z.union([
  AtomicGrader,
  z.strictObject({ kind: z.literal('ALL_OF'), checks: z.array(AtomicGrader).min(1).max(32) }),
]);
export type EvaluationGrader = z.infer<typeof EvaluationGraderSchema>;
export type GradeStatus = 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
export interface EvaluationGrade {
  version: 1;
  receiptHash: string;
  caseHash: string;
  specHash: string;
  checkerVersion: 'evaluation-semantic-v1' | 'evaluation-semantic-v2';
  status: GradeStatus;
  dimensions: Array<{
    kind: string;
    status: GradeStatus;
    reason: string;
    evidenceHashes: string[];
  }>;
}
export function semanticGrader(spec: EvaluationGrader): boolean {
  if (spec.kind === 'ALL_OF') return spec.checks.some(semanticGrader);
  return (
    !['EVIDENCE_BOUND', 'INTEGRATION', 'EXECUTION_RECIPE'].includes(spec.kind) &&
    (spec.kind !== 'CODE_BEHAVIOR' || (!!spec.expectedArtifacts?.length && !!spec.checker))
  );
}
export function validateGraderArtifacts(artifacts: ArtifactStore, spec: EvaluationGrader) {
  for (const s of spec.kind === 'ALL_OF' ? spec.checks : [spec]) {
    if (s.kind === 'CODE_BEHAVIOR' && s.checker) artifacts.read(s.checker.artifactHash);
    if (s.kind === 'CODE_BEHAVIOR' || s.kind === 'WORKSPACE_STATE')
      for (const entry of s.kind === 'CODE_BEHAVIOR' ? (s.expectedArtifacts ?? []) : s.entries)
        if (entry.artifactHash) artifacts.read(entry.artifactHash);
    if (s.kind === 'RUBRIC_REVIEW') {
      artifacts.read(s.rubricHash);
      const calibration = JSON.parse(artifacts.read(s.calibrationHash).toString('utf8'));
      if (
        calibration.kind !== 'grader-calibration-v1' ||
        calibration.rubricHash !== s.rubricHash ||
        !Array.isArray(calibration.cases) ||
        !['FALSE_ACCEPT', 'FALSE_REJECT', 'MISSING_EVIDENCE'].every((kind) =>
          calibration.cases.some(
            (c: { kind: string; expected: string; observed: string }) =>
              c.kind === kind && c.expected === c.observed,
          ),
        )
      )
        throw new HoraeError(
          'EVAL_GRADER_CALIBRATION',
          'Freeze passing false-accept, false-reject and missing-evidence calibration cases',
        );
    }
  }
}
export function registerBlindReview(store: Store, artifacts: ArtifactStore, raw: unknown) {
  const input = z
    .strictObject({
      receiptHash: Hash,
      rubricHash: Hash,
      calibrationHash: Hash,
      reviewer: z.string().trim().min(1).max(160),
      blind: z.literal(true),
      status: z.enum(['PASS', 'FAIL', 'INCONCLUSIVE', 'HARNESS_ERROR']),
      evidenceHashes: z.array(Hash).min(1).max(64),
      reason: z.string().trim().min(1).max(4096),
    })
    .parse(raw);
  const receipt = store.getRecord<EvaluationTrialReceipt>(
    'evaluation-trial-receipt',
    input.receiptHash,
  );
  if (
    !receipt?.outputHash ||
    canonicalJson(receipt) !== artifacts.read(input.receiptHash).toString('utf8')
  )
    throw new HoraeError('EVAL_REVIEW_BINDING', 'Review an actual immutable selected delivery');
  const experiment = store.getRecord<{ packHash: string }>(
    'runtime-experiment',
    receipt.trial.experimentId,
  )!;
  const pack = JSON.parse(artifacts.read(experiment.packHash).toString('utf8')) as EvaluationPack;
  const c = pack.cases.find((c) => c.id === receipt.trial.caseId)!;
  const spec = EvaluationGraderSchema.parse(
    JSON.parse(artifacts.read(c.graderSpecHash!).toString('utf8')),
  );
  const graders = spec.kind === 'ALL_OF' ? spec.checks : [spec];
  const frozen = graders.find(
    (s) =>
      s.kind === 'RUBRIC_REVIEW' &&
      s.rubricHash === input.rubricHash &&
      s.calibrationHash === input.calibrationHash,
  );
  if (!frozen)
    throw new HoraeError(
      'EVAL_REVIEW_BINDING',
      'The rubric and calibration must be frozen before execution',
    );
  validateGraderArtifacts(artifacts, frozen);
  for (const h of input.evidenceHashes) artifacts.read(h);
  const body = { ...input, kind: 'human-blind-review-v1', outputHash: receipt.outputHash };
  const key = input.receiptHash + ':' + input.rubricHash + ':' + input.calibrationHash;
  const hash = artifacts.put(canonicalJson(body)).hash;
  const old = store.getRecord<{ hash: string }>('evaluation-blind-review', key);
  if (old && old.hash !== hash)
    throw new HoraeError(
      'EVAL_REVIEW_FROZEN',
      'Do not replace an independent frozen review after seeing scores',
    );
  store.putRecord('evaluation-blind-review', key, { ...body, hash });
  return { hash };
}
const combine = (statuses: GradeStatus[]): GradeStatus =>
  statuses.includes('FAIL')
    ? 'FAIL'
    : statuses.includes('HARNESS_ERROR')
      ? 'HARNESS_ERROR'
      : statuses.includes('INCONCLUSIVE')
        ? 'INCONCLUSIVE'
        : 'PASS';
const valueAt = (value: unknown, path: string[]) =>
  path.reduce<unknown>(
    (v, k) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined),
    value,
  );
const assertionsMatch = (
  entries: Array<{ path: string; artifactHash: string }>,
  assertions: z.infer<typeof Assertion>[],
) =>
  assertions.every((a) =>
    a.artifactHash === null
      ? !entries.some((e) => e.path === a.path)
      : entries.some((e) => e.path === a.path && e.artifactHash === a.artifactHash),
  );

/** Grades frozen actual outputs. Exposure, semantic correctness and evidence availability stay distinct. */
export function evaluateTrial(
  store: Store,
  artifacts: ArtifactStore,
  receiptHash: string,
  receipt: EvaluationTrialReceipt,
  c: EvaluationPack['cases'][number],
): EvaluationGrade {
  const caseHash = artifacts.put(canonicalJson(c)).hash;
  const specHash = c.graderSpecHash ?? artifacts.put(canonicalJson({ kind: 'EXACT_JSON' })).hash;
  const spec = EvaluationGraderSchema.parse(JSON.parse(artifacts.read(specHash).toString('utf8')));
  const task = store.getRecord<Task>('task', receipt.trial.taskId);
  const candidate = gradedCandidate(store, receipt);
  const dimension = (s: z.infer<typeof AtomicGrader>): EvaluationGrade['dimensions'][number] => {
    const result = (status: GradeStatus, reason: string, evidenceHashes: string[] = []) => ({
      kind: s.kind,
      status,
      reason,
      evidenceHashes,
    });
    try {
      if (!receipt.outputHash) return result('FAIL', 'No selected delivery');
      if (s.kind === 'EXECUTION_RECIPE') {
        const recipe =
          s.recipe === 'CURRENT'
            ? (JSON.parse(artifacts.read(receipt.trial.policyHash).toString('utf8'))
                .evaluationRecipe ?? 'CURRENT')
            : s.recipe;
        const architecture = store.getRecord<{ architecture: string }>(
          'task-runtime',
          receipt.trial.taskId,
        )?.architecture;
        const scopes = store.recordsForTask<{
          taskId: string;
          dependencies: string[];
          candidate: unknown;
          resolution?: { disposition: string };
        }>('cluster-scope', receipt.trial.taskId);
        const integrated = scopes.filter(
          (v) => v.candidate && v.resolution?.disposition === 'INCLUDE',
        );
        const passed =
          recipe === 'STRONG_SINGLE'
            ? architecture === 'SINGLE' && scopes.length === 0
            : recipe === 'INDEPENDENT_CANDIDATES'
              ? architecture === 'ULTRA' &&
                scopes.length >= 2 &&
                scopes.every((v) => v.dependencies.length === 0) &&
                integrated.length >= 2
              : recipe === 'FIXED_ULTRA'
                ? architecture === 'ULTRA' && scopes.length === 2 && integrated.length === 2
                : true;
        return result(
          passed ? 'PASS' : 'FAIL',
          'Check actual architecture, independent scopes and root integration; costs use the same receipt ledger',
        );
      }
      if (s.kind === 'EVIDENCE_BOUND') {
        const view = task ? selectedDeliveryContext(store, artifacts, receipt, candidate) : null;
        if (!view) return result('INCONCLUSIVE', 'The actual candidate context is unavailable');
        return result(
          s.requiredHashes.every((h) =>
            view.sources.some(
              (r) => r.exposure === 'CONTENT' && (r.artifactHash === h || r.contentHash === h),
            ),
          )
            ? 'PASS'
            : 'FAIL',
          'Exposure only; this does not assess answer support',
          s.requiredHashes,
        );
      }
      const answer = readEvaluationAnswer(artifacts, receipt.outputHash);
      if (!answer.ok)
        return result('FAIL', 'Selected delivery is not valid JSON', [receipt.outputHash]);
      const output = answer.value;
      const expected = JSON.parse(artifacts.read(c.expectedHash).toString('utf8'));
      if (s.kind === 'EXACT_JSON')
        return result(
          canonicalJson(output) === canonicalJson(expected) ? 'PASS' : 'FAIL',
          'Compare the selected answer with the frozen acceptable value',
          [receipt.outputHash, c.expectedHash],
        );
      if (s.kind === 'STRUCTURED_VALUES')
        return result(
          s.paths.every((p) => {
            const a = valueAt(output, p),
              b = valueAt(expected, p);
            return (
              a !== undefined &&
              b !== undefined &&
              (typeof a === 'number' && typeof b === 'number'
                ? Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= s.tolerance
                : canonicalJson(a) === canonicalJson(b))
            );
          })
            ? 'PASS'
            : 'FAIL',
          'Compare declared values with frozen tolerances',
          [receipt.outputHash, c.expectedHash],
        );
      if (s.kind === 'RUBRIC_REVIEW') {
        validateGraderArtifacts(artifacts, s);
        const review = store.getRecord<{
          receiptHash: string;
          rubricHash: string;
          calibrationHash: string;
          outputHash: string;
          status: GradeStatus;
          evidenceHashes: string[];
          hash: string;
        }>('evaluation-blind-review', receiptHash + ':' + s.rubricHash + ':' + s.calibrationHash);
        if (
          !review ||
          review.receiptHash !== receiptHash ||
          review.rubricHash !== s.rubricHash ||
          review.calibrationHash !== s.calibrationHash ||
          review.outputHash !== receipt.outputHash
        )
          return result('INCONCLUSIVE', 'A calibrated independent blind review is required');
        for (const hash of review.evidenceHashes) artifacts.read(hash);
        const { hash, ...original } = review;
        if (canonicalJson(original) !== artifacts.read(hash).toString('utf8'))
          return result('HARNESS_ERROR', 'Review record and original differ');
        return result(
          review.status,
          'Independent rubric review; citations alone do not establish entailment',
          [review.hash, ...review.evidenceHashes],
        );
      }
      if (!candidate || candidate.artifactHash !== receipt.outputHash || !task)
        return result('INCONCLUSIVE', 'Selected candidate state is unavailable');
      if (s.kind === 'COMPOSITION') {
        const checked = new CoordinationValidationAuthority(store, artifacts).checks(
          task,
          candidate,
        );
        const records = checked.receipts.filter((r) => s.checkerIds.includes(r.checkerId));
        const missing = s.checkerIds.filter(
          (id) => checked.missing.includes(id) || !records.some((r) => r.checkerId === id),
        );
        return result(
          records.some((r) => r.status === 'FAIL')
            ? 'FAIL'
            : missing.length
              ? 'INCONCLUSIVE'
              : combine(records.map((r) => r.status)),
          missing.length
            ? 'Missing or inapplicable composition checks: ' + missing.join(', ')
            : 'Current independent composition checks',
          records.map((r) => r.artifactHash),
        );
      }
      if (s.kind === 'WORKSPACE_STATE') {
        if (!candidate.workspaceRevisionHash)
          return result('INCONCLUSIVE', 'No selected workspace');
        const workspace = loadWorkspaceRevision(
          dirname(artifacts.directory),
          candidate.workspaceRevisionHash,
        );
        const entries = ProjectManifestSchema.parse(
          JSON.parse(artifacts.read(workspace.project.manifestHash).toString('utf8')),
        ).entries;
        const match =
          assertionsMatch(entries, s.entries) &&
          (!s.exactPaths ||
            canonicalJson(entries.map((e) => e.path).sort()) ===
              canonicalJson(
                s.entries
                  .filter((e) => e.artifactHash !== null)
                  .map((e) => e.path)
                  .sort(),
              ));
        return result(match ? 'PASS' : 'FAIL', 'Check actual immutable workspace post-state', [
          candidate.workspaceRevisionHash,
          ...entries.map((e) => e.artifactHash),
        ]);
      }
      if (s.kind === 'PROCEDURE') {
        const applicable = gradedProcedureValidations(
          store,
          receipt.trial.taskId,
          receipt.executionJobs,
          candidate.workspaceRevisionHash,
          s.version,
        );
        return result(
          applicable.some((r) => r.semanticStatus === 'FAIL')
            ? 'FAIL'
            : applicable.some((r) => r.semanticStatus === 'PASS')
              ? 'PASS'
              : 'INCONCLUSIVE',
          'Use the existing independently checked procedure result',
          applicable.flatMap((r) => (r.outputManifestHash ? [r.outputManifestHash] : [])),
        );
      }
      if (s.kind === 'INTEGRATION') {
        const checked = new IntegrationAuthority(store, artifacts).check(
          task,
          candidate.workspaceRevisionHash,
        );
        return result(
          checked?.status === 'PASS' ? 'PASS' : checked ? 'FAIL' : 'INCONCLUSIVE',
          'Legacy execution integration check',
        );
      }
      const matching = receipt.executionJobs
        .flatMap((id) => {
          const job = store.getRecord<ExecutionJob>('execution-job', id);
          return job?.id === id ? [job] : [];
        })
        .filter(
          (j) =>
            j.taskId === receipt.trial.taskId &&
            j.workspaceRevisionHash === candidate.workspaceRevisionHash &&
            canonicalJson(j.descriptor.request.argv) === canonicalJson(s.argv),
        );
      if (!matching.length)
        return result('INCONCLUSIVE', 'The pinned command has no execution receipt');
      const evidence: string[] = [];
      let passed = false;
      for (const job of matching) {
        if (
          job.state !== 'CLEANED' ||
          job.observation?.exitCode !== s.expectedExitCode ||
          !job.output?.artifactManifestHash ||
          !job.handle
        )
          continue;
        if (s.checker) {
          const input = ProjectManifestSchema.parse(
            JSON.parse(artifacts.read(job.descriptor.inputManifestHash).toString('utf8')),
          );
          if (
            !input.entries.some(
              (e) => e.path === s.checker!.path && e.artifactHash === s.checker!.artifactHash,
            )
          )
            continue;
        }
        verifyExecutionArtifacts(artifacts, job.output.artifactManifestHash, job.descriptor, {
          ...job.handle,
          exitCode: s.expectedExitCode,
        });
        const manifest = ExecutionArtifactManifestSchema.parse(
          JSON.parse(artifacts.read(job.output.artifactManifestHash).toString('utf8')),
        );
        evidence.push(job.output.artifactManifestHash);
        if (!s.expectedArtifacts || assertionsMatch(manifest.entries, s.expectedArtifacts))
          passed = true;
      }
      return result(
        passed ? 'PASS' : 'FAIL',
        s.expectedArtifacts
          ? 'Independent frozen behavior assertions against actual outputs'
          : 'Legacy exit-code check without semantic assertions',
        evidence,
      );
    } catch (error) {
      return result('HARNESS_ERROR', error instanceof Error ? error.message : String(error));
    }
  };
  const dimensions = (spec.kind === 'ALL_OF' ? spec.checks : [spec]).map(dimension);
  return {
    version: 1,
    receiptHash,
    caseHash,
    specHash,
    checkerVersion: 'evaluation-semantic-v2',
    status: combine(dimensions.map((d) => d.status)),
    dimensions,
  };
}
