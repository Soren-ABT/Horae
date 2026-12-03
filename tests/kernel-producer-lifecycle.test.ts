import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ArtifactStore,
  openStore,
  StreamSpool,
  withOfflineMaintenance,
} from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { BASELINE_POLICY } from '../packages/contracts/src/runtime-learning.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import { RuntimeEvaluationAuthority } from '../packages/kernel/src/runtime-evaluation.js';
import { runEvaluationProtocol } from '../packages/kernel/src/evaluation-protocol.js';
import { evaluationPrefixCost } from '../packages/kernel/src/evaluation-prefix-cost.js';
import {
  captureMemoryCheckpoint,
  prepareMemoryCheckpointContinuation,
} from '../packages/kernel/src/evaluation-checkpoint.js';
import { importEvaluationReport } from '../packages/kernel/src/evaluation-import.js';
import { branchFixture } from './helpers/backend-branches.js';

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-kernel-producer-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function temporary() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-kernel-producer-'));
  directories.push(directory);
  return directory;
}
const available = (directory: string) => withOfflineMaintenance(directory, () => true);
function mechanismReport(directory: string) {
  const store = openStore(directory),
    artifacts = new ArtifactStore(directory);
  try {
    const policies = new HarnessPolicyAuthority(store, artifacts),
      evaluation = new RuntimeEvaluationAuthority(store, artifacts);
    const baseline = policies.publish(BASELINE_POLICY).hash,
      candidate = policies.publish({
        ...BASELINE_POLICY,
        name: 'Explicit mechanism fixture',
        scheduler: 'CONDITIONAL',
      }).hash;
    const object = artifacts.put(canonicalJson({ value: 42 })).hash;
    const cases = [
      {
        id: 'dev',
        family: 'development-only',
        split: 'DEVELOPMENT',
        architecture: 'SINGLE',
        promptHash: object,
        expectedHash: object,
        critical: true,
      },
      {
        id: 'confirm',
        family: 'confirmation-only',
        split: 'CONFIRMATION',
        architecture: 'SINGLE',
        promptHash: object,
        expectedHash: object,
        critical: true,
      },
    ];
    const packHash = evaluation.pack({
      version: 1,
      id: 'mechanism-pack',
      purpose: 'MECHANISM',
      grader: 'CANONICAL_JSON_EXACT_V1',
      resourcesHash: object,
      cases,
      limits: { calls: 5, elapsedMs: 1000 },
    });
    const protocolHash = artifacts.put(
      canonicalJson({ kind: 'protocol-regression', exitCode: 0, checks: ['mechanism'] }),
    ).hash;
    evaluation.start({
      id: 'mechanism',
      packHash,
      baselineHash: baseline,
      candidateHashes: [candidate],
      protocolHash,
      maxCalls: 100,
      deadline: Date.now() + 60000,
    });
    for (const caseId of ['dev', 'confirm']) {
      for (const policyHash of [baseline, candidate])
        evaluation.record('mechanism', {
          attemptId: caseId + '-' + policyHash,
          caseId,
          policyHash,
          outcome: 'COMPLETED',
          outputHash: object,
          receiptHash: protocolHash,
          cost: {
            modelCalls: 1,
            verificationCalls: 0,
            costMicroUsd: 1,
            elapsedMs: 1,
            repeatedWork: 0,
          },
        });
      if (caseId === 'dev') evaluation.select('mechanism', candidate);
    }
    return evaluation.finish('mechanism').hash;
  } finally {
    artifacts.close();
    store.close();
  }
}
describe('kernel temporary artifact producer ownership', () => {
  it('releases stream seal publishers after successful publication and failed artifact writes', async () => {
    const directory = temporary(),
      spool = StreamSpool.create(directory, 'success');
    spool.append({ type: 'delta', text: 'durable original' });
    expect(spool.seal({ state: 'completed' }).artifact).toBeDefined();
    expect(await available(directory)).toBe(true);
    const failed = StreamSpool.create(directory, 'failure');
    failed.append({ type: 'delta', text: 'retain spool' });
    vi.spyOn(ArtifactStore.prototype, 'put').mockImplementationOnce(() => {
      throw new Error('INJECTED_ARTIFACT_WRITE');
    });
    expect(() => failed.seal({ state: 'completed' })).toThrow('SPOOL_SEAL_PUBLICATION_FAILED');
    expect(await available(directory)).toBe(true);
  });
  it('holds protocol publication across the actual child process and releases it on early and asynchronous errors', async () => {
    const directory = temporary(),
      cwd = join(directory, 'runtime');
    mkdirSync(join(cwd, 'dist', 'packages'), { recursive: true });
    writeFileSync(join(cwd, 'dist', 'packages', 'fixture.js'), 'export const version=1;');
    const result = await runEvaluationProtocol(directory, {
      cwd,
      checks: [
        {
          name: 'actual-process',
          command: process.execPath,
          args: ['-e', 'process.stdout.write("protocol")'],
        },
      ],
    });
    expect(result.record.checks[0]?.exitCode).toBe(0);
    expect(await available(directory)).toBe(true);
    await expect(
      runEvaluationProtocol(directory, {
        cwd: directory,
        checks: [{ name: 'missing-build', command: process.execPath, args: [] }],
      }),
    ).rejects.toThrow('Build the runtime');
    expect(await available(directory)).toBe(true);
    await expect(
      runEvaluationProtocol(directory, {
        cwd,
        checks: [
          { name: 'spawn-failure', command: join(directory, 'missing-command.exe'), args: [] },
        ],
      }),
    ).rejects.toThrow();
    expect(await available(directory)).toBe(true);
  });
  it('keeps prefix-cost reads unpinned including its legacy early return and missing-artifact error', async () => {
    const directory = temporary(),
      store = openStore(directory),
      artifacts = new ArtifactStore(directory);
    try {
      const packHash = artifacts.put(canonicalJson({ version: 2 })).hash;
      store.putRecord('runtime-experiment', 'legacy', { packHash });
      expect(evaluationPrefixCost(store, 'legacy').modelCalls).toBe(0);
      store.putRecord('runtime-experiment', 'missing', { packHash: '0'.repeat(64) });
      expect(() => evaluationPrefixCost(store, 'missing')).toThrow();
    } finally {
      artifacts.close();
      store.close();
    }
    expect(await available(directory)).toBe(true);
  });
  it('counts shared checkpoint preparation once and requires the original task’s settled evidence', () => {
    const directory = temporary(),
      store = openStore(directory),
      artifacts = new ArtifactStore(directory);
    try {
      const taskId = 'prefix-owner';
      store.putRecord('task', taskId, { id: taskId, budgetUnit: 'microUSD' });
      store.putRecord('operation', 'paid', {
        id: 'paid',
        taskId,
        capability: 'model.generate',
        status: 'SUCCEEDED',
        actualCost: 17,
      });
      store.putRecord('user-tool-request', 'retry', {
        id: 'retry',
        taskId,
        attempt: 3,
        state: 'SUCCEEDED',
      });
      store.putRecord('execution-job', 'check', { id: 'check', taskId, state: 'CLEANED' });
      const first = store.appendEvent({ taskId, type: 'First', payload: {} });
      const last = store.appendEvent({ taskId, type: 'Second', payload: {} });
      store.db.prepare('UPDATE events SET created_at=? WHERE seq=?').run(1000, first);
      store.db.prepare('UPDATE events SET created_at=? WHERE seq=?').run(1060, last);
      store.appendEvent({ taskId, type: 'AfterTheCheckpoint', payload: {} });
      const prefix = {
        taskId,
        operationIds: ['paid'],
        toolIds: ['retry'],
        jobIds: ['check'],
        eventCutoff: last,
      };
      const earlier = artifacts.put(canonicalJson({ ...prefix, eventCutoff: first })).hash;
      const later = artifacts.put(canonicalJson(prefix)).hash;
      const packHash = artifacts.put(
        canonicalJson({
          version: 3,
          cases: [{ checkpointHash: earlier }, { checkpointHash: later }],
        }),
      ).hash;
      store.putRecord('runtime-experiment', 'shared-prefix', { packHash });
      const cost = () => evaluationPrefixCost(store, 'shared-prefix');
      expect(cost()).toEqual({
        modelCalls: 1,
        verificationCalls: 1,
        elapsedMs: 60,
        repeatedWork: 2,
        costMicroUsd: 17,
      });
      for (const [kind, id] of [
        ['operation', 'paid'],
        ['user-tool-request', 'retry'],
        ['execution-job', 'check'],
      ] as const) {
        const record = store.getRecord<Record<string, unknown>>(kind, id)!;
        store.putRecord(kind, id, { ...record, taskId: 'unrelated' });
        expect
          .soft(cost)
          .toThrow(expect.objectContaining({ code: 'EVAL_PREFIX_EVIDENCE_REQUIRED' }));
        store.putRecord(kind, id, record);
      }
    } finally {
      artifacts.close();
      store.close();
    }
  });
  it('freezes the selected task’s context jobs, consumer state and reading plans without absorbing other tasks', () => {
    const f = branchFixture();
    try {
      f.start();
      f.engine.userPause({
        taskId: f.taskId,
        expectedRevision: f.engine.view(f.taskId).task.revision,
      });
      for (const taskId of [f.taskId, 'other-task']) {
        const consumer = { taskId, runId: 'run', scopeId: null, scopeEpoch: 1 };
        const jobId = taskId + '-job';
        f.store.putRecord('context-job', jobId, { id: jobId, consumer, state: 'PUBLISHED' });
        f.store.putRecord('context-consumer', taskId + ':run:root:1', { jobId, selectedIds: [] });
        f.store.putRecord('context-reading-plan', taskId + '-reading', { consumer, revision: 1 });
        f.store.putRecord('user-message', taskId + '-msg', { taskId, summary: 'visible' });
      }
      const captureIds = () => {
        const { checkpoint } = captureMemoryCheckpoint(f.store, f.artifacts, f.taskId);
        const rows = JSON.parse(
          f.artifacts.read(checkpoint.materialStateHash!).toString(),
        ) as Array<{ id: string }>;
        return rows.map((row) => row.id);
      };
      expect
        .soft(captureIds())
        .toEqual(
          expect.arrayContaining([
            f.taskId + '-job',
            f.taskId + ':run:root:1',
            f.taskId + '-reading',
            f.taskId + '-msg',
          ]),
        );
      f.store.putRecord('cluster-scope', 'old-scope-without-id', { taskId: f.taskId });
      expect.soft(captureIds().filter((id) => id.startsWith('other-task'))).toEqual([]);
      const run = f.current().run!;
      f.store.putRecord('user-run', run.id, { ...run, taskId: 'other-task' });
      expect(() => captureMemoryCheckpoint(f.store, f.artifacts, f.taskId)).toThrow(
        expect.objectContaining({ code: 'EVAL_CHECKPOINT_UNSETTLED' }),
      );
    } finally {
      f.artifacts.close();
      f.close();
    }
  });
  it('preserves v2 checkpoint bytes and rolls back a failed continuation before retry', () => {
    const f = branchFixture();
    try {
      f.engine.runtimeBind(f.taskId, 'SINGLE', 'legacy-resource-binding');
      f.start();
      f.engine.userPause({
        taskId: f.taskId,
        expectedRevision: f.engine.view(f.taskId).task.revision,
      });
      const policy = new HarnessPolicyAuthority(f.store, f.artifacts).publish(BASELINE_POLICY).hash;
      const { checkpoint, hash } = captureMemoryCheckpoint(f.store, f.artifacts, f.taskId);
      const legacy = { ...checkpoint, version: 2 };
      const legacyHash = f.artifacts.put(canonicalJson(legacy)).hash;
      f.store.putRecord('memory-evaluation-checkpoint', legacyHash, legacy);
      f.store.putRecord('context-job', 'added-job', {
        id: 'added-job',
        consumer: { taskId: f.taskId },
        state: 'PUBLISHED',
      });
      const before = f.store.listRecords('memory-evaluation-checkpoint');
      expect(() => prepareMemoryCheckpointContinuation(f.directory, hash, policy)).toThrow(
        expect.objectContaining({ code: 'EVAL_CHECKPOINT_CHANGED' }),
      );
      expect(f.store.listRecords('memory-evaluation-checkpoint')).toEqual(before);

      const run = f.current().run!;
      const selection = f.store.getRecord('task-policy-selection', f.taskId);
      f.store.db
        .exec(`CREATE TRIGGER fail_clone BEFORE INSERT ON records WHEN NEW.kind='memory-evaluation-clone'
        BEGIN SELECT RAISE(ABORT, 'TEST_CHECKPOINT_COMMIT_FAILURE'); END;`);
      expect(() => prepareMemoryCheckpointContinuation(f.directory, legacyHash, policy)).toThrow(
        'TEST_CHECKPOINT_COMMIT_FAILURE',
      );
      expect(f.store.getRecord('user-run', run.id)).toEqual(run);
      expect(f.store.getRecord('task-policy-selection', f.taskId)).toEqual(selection);
      expect(f.store.getRecord('memory-evaluation-clone', f.taskId)).toBeUndefined();
      f.store.db.exec('DROP TRIGGER fail_clone');
      expect(prepareMemoryCheckpointContinuation(f.directory, legacyHash, policy).prefix).toEqual(
        legacy,
      );
    } finally {
      f.artifacts.close();
      f.close();
    }
  });
  it('releases checkpoint preparation on both a real settled continuation and rejected checkpoint', async () => {
    const f = branchFixture();
    try {
      f.engine.runtimeBind(f.taskId, 'SINGLE', 'legacy-resource-binding');
      f.start();
      f.engine.userPause({
        taskId: f.taskId,
        expectedRevision: f.engine.view(f.taskId).task.revision,
      });
      const policyHash = new HarnessPolicyAuthority(f.store, f.artifacts).publish(
        BASELINE_POLICY,
      ).hash;
      const checkpoint = captureMemoryCheckpoint(f.store, f.artifacts, f.taskId);
      f.artifacts.close();
      f.store.close();
      expect(
        prepareMemoryCheckpointContinuation(f.directory, checkpoint.hash, policyHash)
          .checkpointHash,
      ).toBe(checkpoint.hash);
      expect(await available(f.directory)).toBe(true);
      expect(() =>
        prepareMemoryCheckpointContinuation(f.directory, '0'.repeat(64), policyHash),
      ).toThrow('completed backup');
      expect(await available(f.directory)).toBe(true);
    } finally {
      f.artifacts.close();
      f.close();
    }
  });
  it('releases every source/snapshot/target importer producer on import, idempotent replay and activation rejection', async () => {
    // Version-1 MECHANISM outcomes test publishing only, not real-model or confirmation quality.
    const source = temporary(),
      target = temporary(),
      reportHash = mechanismReport(source);
    expect(await available(source)).toBe(true);
    const imported = await importEvaluationReport(source, target, reportHash);
    expect(imported.activated).toBe(false);
    expect(await available(source)).toBe(true);
    expect(await available(target)).toBe(true);
    expect(await importEvaluationReport(source, target, reportHash)).toEqual(imported);
    expect(await available(source)).toBe(true);
    expect(await available(target)).toBe(true);
    await expect(importEvaluationReport(source, target, reportHash, true)).rejects.toThrow(
      'confirmation',
    );
    expect(await available(source)).toBe(true);
    expect(await available(target)).toBe(true);
  });

  it('restores missing published originals and records on replay without adding another import event', async () => {
    const source = temporary(),
      target = temporary();
    const hash = mechanismReport(source);
    const imported = await importEvaluationReport(source, target, hash);
    const store = openStore(target);
    try {
      const reportFile = join(target, 'artifacts', imported.reportHash);
      unlinkSync(reportFile);
      store.db
        .prepare('DELETE FROM records WHERE kind=? AND id=?')
        .run('evaluation-report', imported.reportHash);
      expect(await importEvaluationReport(source, target, hash)).toEqual(imported);
      expect.soft(existsSync(reportFile)).toBe(true);
      expect.soft(store.getRecord('evaluation-report', imported.reportHash)).toBeDefined();
      expect(
        store.events().filter((event) => event.type === 'OfflineEvaluationImported'),
      ).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it.each(['registration', 'experiment'] as const)(
    'reports a conflicting destination %s on a repeated import',
    async (kind) => {
      const source = temporary(),
        target = temporary();
      const hash = mechanismReport(source);
      const imported = await importEvaluationReport(source, target, hash);
      const store = openStore(target);
      try {
        const key =
          kind === 'registration'
            ? (['evaluation-offline-import', hash] as const)
            : (['runtime-experiment', 'mechanism'] as const);
        const changed =
          kind === 'registration'
            ? { ...store.getRecord<object>(...key), candidateHash: 'f'.repeat(64) }
            : false;
        store.putRecord(...key, changed);
        await expect(
          importEvaluationReport(source, target, imported.sourceReportHash),
        ).rejects.toMatchObject({ code: 'EVAL_IMPORT_CONFLICT' });
        expect(store.getRecord(...key)).toEqual(changed);
      } finally {
        store.close();
      }
    },
  );

  it('re-exports verified experiment evidence without nesting the previous transfer registrations', async () => {
    const source = temporary(),
      first = temporary(),
      second = temporary();
    const { reportHash } = await importEvaluationReport(source, first, mechanismReport(source));
    await importEvaluationReport(first, second, reportHash);
    const store = openStore(second),
      artifacts = new ArtifactStore(second, { readOnly: true });
    try {
      const evidence = store.getRecord<{ hash: string }>('evaluation-report-evidence', reportHash)!;
      const snapshot = JSON.parse(artifacts.read(evidence.hash).toString('utf8'));
      const kinds = snapshot.records.map((row: { kind: string }) => row.kind);
      expect(kinds).toContain('evaluation-report');
      expect(kinds).not.toContain('evaluation-offline-import');
      expect(kinds).not.toContain('evaluation-report-evidence');
    } finally {
      artifacts.close();
      store.close();
    }
  });
});
