import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, basename, join } from 'node:path';
import { canonicalJson, HoraeError, type Operation } from '../../contracts/src/index.js';
import type {
  EvaluationReport,
  EvaluationOutcome,
  EvaluationPack,
} from '../../contracts/src/runtime-learning.js';
import { ARTIFACT_HASH, ArtifactStore, Store, openStore } from '../../storage/src/index.js';
import { experimentRecords } from '../../storage/src/evaluation-records.js';
import { experimentEvidenceKeys } from '../../storage/src/evaluation-evidence-records.js';
import { RuntimeEvaluationAuthority } from './runtime-evaluation.js';
import { EvaluationTrialAuthority, type EvaluationTrial } from './evaluation-trials.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { MemoryPolicyEvolutionAuthority } from './memory-policy-evolution.js';
import { captureEvaluationEvidence, copyEvidenceOriginals } from './evaluation-evidence.js';

/** Regrade in a private completed backup. Original business records remain unchanged. */
export async function importEvaluationReport(
  sourceDirectory: string,
  targetDirectory: string,
  sourceReportHash: string,
  activate = false,
) {
  const sourceDir = resolve(sourceDirectory),
    targetDir = resolve(targetDirectory);
  if (sourceDir === targetDir || !ARTIFACT_HASH.test(sourceReportHash))
    throw new HoraeError(
      'IMPORT_IDENTITY_INVALID',
      'Use a report hash and separate source and destination directories',
    );
  const sourceDatabase = join(sourceDir, 'horae.db');
  const identity = statSync(sourceDatabase, { bigint: true, throwIfNoEntry: false });
  if (!identity?.isFile())
    throw new HoraeError('EVAL_SOURCE_MISSING', 'Source profile must contain an existing horae.db');
  assertSeparateTarget(sourceDatabase, identity, targetDir);
  using resources = new DisposableStack();
  const scratch = resources.adopt(
    mkdtempSync(join(tmpdir(), 'horae-evaluation-import-')),
    removeImportScratch,
  );
  const { state, from, original } = await snapshotReport(
    sourceDir,
    sourceReportHash,
    scratch,
    resources,
  );
  const experiment = state.getRecord<{
    id: string;
    phase: string;
    selectedHash: string | null;
    baselineHash: string;
    candidateHashes: string[];
    packHash: string;
  }>('runtime-experiment', original.experimentId);
  if (!experiment || experiment.phase !== 'COMPLETE' || !experiment.selectedHash)
    throw new HoraeError('CONFIRMATION_REQUIRED', 'Import a completed experiment');
  const pack = JSON.parse(from.read(experiment.packHash).toString('utf8')) as EvaluationPack;
  const evaluation = new RuntimeEvaluationAuthority(state, from),
    trials = new EvaluationTrialAuthority(state, from);
  evaluation.pack(pack);
  const attempts = experimentRecords<
    EvaluationOutcome & { experimentId: string; inputHash: string }
  >(state, 'evaluation-attempt', experiment.id);
  for (const attempt of attempts) {
    if (!attempt.trialId && pack.purpose === 'MODEL_QUALITY')
      throw new HoraeError('EVAL_REAL_RUN_REQUIRED', 'Retain real trial identities');
    if (!attempt.trialId) continue;
    const graded = trials.gradeResult(
      attempt.receiptHash,
      pack.cases.find((c) => c.id === attempt.caseId)!,
      true,
      (ledger, receipt) => {
        if (
          receipt.trial.id !== attempt.trialId ||
          receipt.trial.experimentId !== experiment.id ||
          canonicalJson(receipt.cost) !== canonicalJson(attempt.cost)
        )
          throw new HoraeError('EVAL_RUN_BINDING', 'Attempt does not match its immutable trial');
        for (const op of receipt.operations) {
          const actual = ledger.getRecord<Operation>('operation', op.id);
          if (
            !actual ||
            actual.taskId !== receipt.trial.taskId ||
            actual.status !== op.status ||
            actual.actualCost !== op.actualCost
          )
            throw new HoraeError(
              'EVAL_SETTLEMENT_REQUIRED',
              'Portable ledger differs from the receipt',
            );
        }
        for (const model of receipt.models) {
          from.read(model.requestHash);
          if (model.streamHash) from.read(model.streamHash);
        }
      },
    );
    state.putRecord('evaluation-import-grade', attempt.receiptHash + ':' + graded.caseHash, {
      passed: graded.status === 'PASS',
    });
  }
  state.db
    .prepare('DELETE FROM records WHERE kind=? AND id=?')
    .run('evaluation-result', experiment.id);
  for (const phase of ['DEVELOPMENT', 'CONFIRMATION']) {
    state.putRecord('runtime-experiment', experiment.id, {
      ...experiment,
      phase,
      selectedHash: phase === 'DEVELOPMENT' ? null : experiment.selectedHash,
    });
    for (const attempt of attempts.filter(
      (a) => pack.cases.find((c) => c.id === a.caseId)?.split === phase,
    )) {
      state.db
        .prepare('DELETE FROM records WHERE kind=? AND id=?')
        .run('evaluation-attempt', experiment.id + ':' + attempt.attemptId);
      evaluation.record(experiment.id, JSON.parse(from.read(attempt.inputHash).toString('utf8')));
    }
    if (phase === 'DEVELOPMENT') evaluation.select(experiment.id, experiment.selectedHash);
  }
  const checked = evaluation.finish(experiment.id);
  const bound = experimentRecords<EvaluationTrial>(state, 'evaluation-trial', experiment.id);
  const taskIds = [
    ...new Set([
      ...bound.map((t) => t.taskId),
      ...new MemoryPolicyEvolutionAuthority(state, from).searchTasks(experiment.candidateHashes),
    ]),
  ];
  const extra = experimentEvidenceKeys(
    state,
    experiment.id,
    bound.map((trial) => trial.id),
    [sourceReportHash, checked.hash],
    attempts.map((attempt) => attempt.receiptHash),
  );
  const portable = captureEvaluationEvidence(state, from, taskIds, extra, from, {
    additionalOriginals: [sourceReportHash, checked.hash],
  });
  assertSeparateTarget(sourceDatabase, identity, targetDir);
  const target = resources.adopt(openStore(targetDir), closeResource);
  const to = resources.adopt(new ArtifactStore(targetDir), closeResource);
  const lease = claimImportOwner(target, resources);
  const result = {
    sourceReportHash,
    reportHash: checked.hash,
    candidateHash: checked.report.candidateHash,
    eligibleForDefault: checked.report.eligibleForDefault,
  };
  const prior = target.getRecord('evaluation-offline-import', sourceReportHash);
  if (prior !== undefined && canonicalJson(prior) !== canonicalJson(result))
    throw new HoraeError(
      'EVAL_IMPORT_CONFLICT',
      'Recomputed report differs from the previous import',
    );
  const records = portable.snapshot.records.filter(
    (r) =>
      r.kind.startsWith('evaluation-') ||
      r.kind === 'runtime-experiment' ||
      r.kind.startsWith('memory-policy-') ||
      r.kind === 'memory-evaluation-checkpoint',
  );
  const missing = records.filter((r) => {
    const old = target.getRecord(r.kind, r.id);
    if (old !== undefined && canonicalJson(old) !== canonicalJson(r.value))
      throw new HoraeError(
        'EVAL_IMPORT_CONFLICT',
        'An imported identity has different content: ' + r.kind + ' ' + r.id,
      );
    return old === undefined;
  });
  copyEvidenceOriginals(from, to, portable.hashes, lease.renew);
  target.transaction(() => {
    lease.assertCurrent();
    const policies = new HarnessPolicyAuthority(target, to);
    for (const hash of [experiment.baselineHash, ...experiment.candidateHashes])
      policies.publish(JSON.parse(to.read(hash).toString('utf8')));
    if (missing.length) target.putRecords(missing);
    for (const trial of bound)
      target.putRecord('evaluation-trial-evidence', trial.id, { hash: portable.hash });
    target.putRecord('evaluation-report', checked.hash, checked.report);
    target.putRecord('evaluation-report-evidence', checked.hash, {
      hash: portable.hash,
      sourceReportHash,
      ...(bound[0] && { trialId: bound[0].id, taskIds }),
    });
    if (prior === undefined) {
      target.putRecord('evaluation-offline-import', sourceReportHash, result);
      target.appendEvent({
        taskId: null,
        type: 'OfflineEvaluationImported',
        payload: { ...result, activated: false },
      });
    }
  });
  // Registration survives a stale target default. Activation is its own atomic compare/update.
  if (activate) new HarnessPolicyAuthority(target, to).validateDefault(checked.hash);
  return { ...result, activated: activate };
}

function assertSeparateTarget(source: string, identity: BigIntStats, targetDir: string) {
  const target = join(targetDir, 'horae.db');
  const other = statSync(target, { bigint: true, throwIfNoEntry: false });
  if (!other) return;
  const same =
    identity.ino !== 0n && other.ino !== 0n
      ? identity.ino === other.ino && identity.dev === other.dev
      : realpathSync.native(source) === realpathSync.native(target);
  if (same)
    throw new HoraeError(
      'IMPORT_IDENTITY_INVALID',
      'Source and destination refer to the same SQLite database',
    );
}

function closeResource(resource: { close(): void }) {
  resource.close();
}

function claimImportOwner(store: Store, resources: DisposableStack) {
  const owner = randomUUID();
  let renewed = Date.now();
  const ttl = 60_000;
  const epoch = store.claimOwner(owner, renewed, ttl);
  resources.defer(() => {
    try {
      store.releaseOwner(owner, epoch);
    } catch (error) {
      if (!(error instanceof Error && error.message === 'STALE_OWNER')) throw error;
    }
  });
  function renew() {
    const now = Date.now();
    if (now >= renewed && now - renewed < 10_000) return;
    if (!store.heartbeat(owner, epoch, now, ttl)) throw new Error('STALE_OWNER');
    renewed = now;
  }
  function assertCurrent() {
    renew();
    store.assertOwner(owner, epoch, Date.now());
  }
  return { owner, epoch, renew, assertCurrent };
}

async function snapshotReport(
  sourceDir: string,
  hash: string,
  scratch: string,
  resources: DisposableStack,
) {
  using sourceHandles = new DisposableStack();
  const source = sourceHandles.adopt(new Store(sourceDir, { fileMustExist: true }), closeResource);
  let state: Store, originals: ArtifactStore, original: EvaluationReport;
  // Keep the source producer pin until every immutable original is verified. Its business
  // writer lease is only needed while validating the report and taking a consistent SQLite copy.
  {
    using writer = new DisposableStack();
    const lease = claimImportOwner(source, writer);
    const recorded = source.getRecord<EvaluationReport>('evaluation-report', hash);
    if (!recorded)
      throw new HoraeError('EVALUATION_ORIGINAL_MISMATCH', 'Source report record is missing');
    original = recorded;
    originals = sourceHandles.adopt(
      new ArtifactStore(sourceDir, { readOnly: true }),
      closeResource,
    );
    if (canonicalJson(original) !== originals.read(hash).toString('utf8'))
      throw new HoraeError(
        'EVALUATION_ORIGINAL_MISMATCH',
        'Source report record and original differ',
      );
    await source.db.backup(join(scratch, 'horae.db'), {
      progress() {
        lease.renew();
        return 100;
      },
    });
    lease.assertCurrent();
    state = resources.adopt(openStore(scratch), closeResource);
    state.releaseOwner(lease.owner, lease.epoch);
  }
  const from = resources.adopt(new ArtifactStore(scratch), closeResource);
  const experiment = state.getRecord<{ candidateHashes: string[] }>(
    'runtime-experiment',
    original.experimentId,
  );
  if (!experiment) throw new HoraeError('CONFIRMATION_REQUIRED', 'Source experiment is missing');
  const bound = experimentRecords<EvaluationTrial>(
    state,
    'evaluation-trial',
    original.experimentId,
  );
  const taskIds = [
    ...new Set([
      ...bound.map((trial) => trial.taskId),
      ...new MemoryPolicyEvolutionAuthority(state, originals).searchTasks(
        experiment.candidateHashes,
      ),
    ]),
  ];
  const extra = experimentEvidenceKeys(
    state,
    original.experimentId,
    bound.map((trial) => trial.id),
    [hash],
  );
  const portable = captureEvaluationEvidence(state, originals, taskIds, extra, from, {
    replayTrials: bound.map((trial) => trial.id),
  });
  for (const hash of portable.hashes) {
    const bytes = originals.read(hash);
    try {
      writeFileSync(from.pathFor(hash), bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    from.read(hash);
  }
  return { state, from, original };
}

function removeImportScratch(scratch: string) {
  if (
    dirname(resolve(scratch)) !== resolve(tmpdir()) ||
    !basename(scratch).startsWith('horae-evaluation-import-')
  )
    throw new Error('EVAL_CLEANUP_PATH');
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
