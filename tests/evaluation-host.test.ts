import { afterEach, describe, it, expect } from 'vitest';
import {
  evaluationFixture,
  removeFixture,
  proposal,
  response,
  KernelClient,
  runIsolatedEvaluationTrial,
} from './helpers/evaluation-fixture.js';
import { openStore } from '../packages/storage/src/index.js';
import { EvaluationTrialAuthority } from '../packages/kernel/src/evaluation-trials.js';
import { RuntimeEvaluationAuthority } from '../packages/kernel/src/runtime-evaluation.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { EvaluationReport } from '../packages/contracts/src/runtime-learning.js';
import { importEvaluationReport } from '../packages/kernel/src/evaluation-import.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
const fixtures: Array<Awaited<ReturnType<typeof evaluationFixture>>> = [];
afterEach(async () => {
  for (const e of fixtures.splice(0)) {
    await e.client.close();
    removeFixture(e.dir);
  }
});
describe('complete dual-mode evaluation host', () => {
  it('reserves, runs and collects an isolated trial through the public coordinator without reusing stale collector task state', async () => {
    const e = await evaluationFixture({ maxCalls: 1 });
    fixtures.push(e);
    const directory = mkdtempSync(join(tmpdir(), 'horae-eval-es-collector-')),
      backup = mkdtempSync(join(tmpdir(), 'horae-eval-es-backup-'));
    let collector: InstanceType<typeof KernelClient> | undefined;
    try {
      await e.client.backup(directory);
      const copied = openStore(directory);
      const owner = JSON.parse(
        (
          copied.db.prepare("SELECT json FROM metadata WHERE key='writer-owner'").get() as {
            json: string;
          }
        ).json,
      );
      copied.releaseOwner(owner.ownerId, owner.epoch);
      copied.close();
      collector = await KernelClient.open(directory);
      const task = e.tasks[0]!,
        current = await e.client.request<any>('control.userTask', { taskId: task.taskId });
      const input = {
        taskId: task.taskId,
        runId: task.runId,
        expectedRevision: current.view.task.revision,
      };
      await e.client.request('control.userResume', {
        id: randomUUID(),
        hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
        input,
      });
      const slots = await collector.request<any[]>('evaluation.slots', 'campaign');
      const slot = slots.find((s) => s.caseId === task.caseId && s.policyHash === task.policyHash);
      const outcome = await runIsolatedEvaluationTrial(
        collector,
        e.client,
        e.dir,
        {
          experimentId: 'campaign',
          slotId: slot.id,
          backupDirectory: backup,
          trial: {
            id: 'isolated-trial',
            experimentId: 'campaign',
            caseId: task.caseId,
            policyHash: task.policyHash,
            taskId: task.taskId,
            runId: task.runId,
            checkpointHash: null,
          },
        },
        {
          credential: () => ({
            apiKey: 'OFFLINE',
            lease: { apiConnectionId: 'offline', credentialGeneration: 1, quotaGroupId: 'offline' },
          }),
          fetch: async () =>
            response(proposal('candidate', { message: JSON.stringify({ value: 42 }) })),
        },
      );
      expect(outcome.status).toBe('PASS');
      expect(outcome.cost.modelCalls).toBe(1);
      const next = slots.find((s) => s.caseId === task.caseId && s.policyHash !== task.policyHash);
      await expect(
        collector.request('evaluation.reserveTrial', { id: 'campaign', slotId: next.id }),
      ).rejects.toThrow('budget');
      await collector.close();
      const stored = openStore(directory),
        artifacts = new ArtifactStore(directory);
      try {
        expect(stored.getRecord<any>('user-state', task.taskId).candidate).toBeNull();
        expect(
          new EvaluationTrialAuthority(stored, artifacts).gradeResult(
            outcome.receiptHash,
            e.pack.cases.find((c) => c.id === task.caseId)!,
            true,
          ).status,
        ).toBe('PASS');
      } finally {
        stored.close();
      }
    } finally {
      await collector?.close();
      removeFixture(directory);
      removeFixture(backup);
    }
  }, 30000);
  it('executes real SINGLE and ULTRA root/worker/tool lifecycles through the public host and retains portable graded results', async () => {
    const e = await evaluationFixture({ elapsedMs: 20000 });
    fixtures.push(e);
    for (const phase of ['DEVELOPMENT', 'CONFIRMATION']) {
      for (const task of e.tasks.filter((t) => t.split === phase)) {
        const result = await e.run(task);
        if (result.outcome.status !== 'PASS') {
          const q = await e.client.request<any>('control.userCluster', { taskId: task.taskId });
          const u = await e.client.request<any>('control.userTask', { taskId: task.taskId });
          throw Error(
            JSON.stringify({
              task,
              result,
              run: u.run,
              rootReady: q.rootReady,
              scopes: q.scopes.map((s: any) => ({
                state: s.state,
                reason: s.reason,
                pending: s.pendingToolRequestId,
              })),
              events: (await e.client.events(task.taskId)).slice(-12),
            }),
          );
        }
        expect(result.outcome.status).toBe('PASS');
        expect(result.outcome.accountingStatus).toBe('COMPLETE');
        if (task.mode === 'ULTRA') {
          expect(result.workerTurns).toBeGreaterThanOrEqual(2);
          expect(result.rootTurns).toBeGreaterThanOrEqual(2);
          expect(result.outcome.cost.modelCalls).toBe(result.workerTurns + result.rootTurns);
        } else expect(result.outcome.cost.modelCalls).toBe(1);
      }
      if (phase === 'DEVELOPMENT')
        await e.client.request('evaluation.select', { id: 'campaign', candidateHash: e.candidate });
    }
    const finished = await e.client.request<{ hash: string; report: EvaluationReport }>(
      'evaluation.finish',
      'campaign',
    );
    expect(finished.report.coverage).toMatchObject({
      planned: 4,
      started: 4,
      terminal: 4,
      pending: 0,
      passed: 4,
    });
    expect(finished.report.reasonCodes).toContain('PILOT_NOT_CONFIRMATION');
    expect(finished.report.eligibleForDefault).toBe(false);
    expect(finished.report.protocolVerified).toBe(true);
    expect(finished.report.byArchitecture?.map((a) => a.architecture).sort()).toEqual([
      'SINGLE',
      'ULTRA',
    ]);
    await e.client.close();
    const store = openStore(e.dir);
    try {
      const trials = new EvaluationTrialAuthority(store, e.artifacts);
      const trial = store
        .listRecords<any>('evaluation-trial')
        .find((t) => t.architecture === 'ULTRA');
      const receipt = trials.settle(trial.id);
      expect(receipt.selectedCandidateId).toBeTruthy();
      const elapsed = receipt.cost.elapsedMs;
      expect(trials.settle(trial.id).cost.elapsedMs).toBe(elapsed);
      expect(() => trials.assertCanIssue(trial.taskId)).toThrow('finished');
      expect(receipt.toolReceipts.length).toBeGreaterThan(0);
      const c = e.pack.cases.find((c) => c.id === trial.caseId)!;
      const candidate = store.getRecord<any>('candidate-version', receipt.selectedCandidateId!);
      const view = store.getRecord<any>('runtime-context-view', candidate.operationId);
      const hash = view.sources.find((s: any) => s.exposure === 'CONTENT').contentHash;
      const wrong = { ...c, expectedHash: e.artifacts.put(canonicalJson({ value: -999 })).hash };
      expect(trials.grade(receipt.receiptHash, wrong)).toBe(false);
      const exposure = {
        ...wrong,
        graderSpecHash: e.artifacts.put(
          canonicalJson({ kind: 'EVIDENCE_BOUND', requiredHashes: [hash] }),
        ).hash,
      };
      expect(trials.grade(receipt.receiptHash, exposure)).toBe(true);
      const composed = {
        ...wrong,
        graderSpecHash: e.artifacts.put(
          canonicalJson({
            kind: 'ALL_OF',
            checks: [{ kind: 'EXACT_JSON' }, { kind: 'EVIDENCE_BOUND', requiredHashes: [hash] }],
          }),
        ).hash,
      };
      expect(
        trials.gradeResult(receipt.receiptHash, composed).dimensions.map((d) => d.status),
      ).toEqual(['FAIL', 'PASS']);
      expect(() =>
        new RuntimeEvaluationAuthority(store, e.artifacts).pack({
          ...e.pack,
          cases: e.pack.cases.map((c) => ({ ...c, graderSpecHash: exposure.graderSpecHash })),
        }),
      ).toThrow('cannot confirm task quality');
    } finally {
      store.close();
    }
    const target = mkdtempSync(join(tmpdir(), 'horae-eval-es-import-')),
      third = mkdtempSync(join(tmpdir(), 'horae-eval-es-reimport-'));
    try {
      const imported = await importEvaluationReport(e.dir, target, finished.hash);
      expect(imported).toMatchObject({
        reportHash: finished.hash,
        activated: false,
        eligibleForDefault: false,
      });
      expect(await importEvaluationReport(e.dir, target, finished.hash)).toEqual(imported);
      await expect(importEvaluationReport(e.dir, third, finished.hash, true)).rejects.toThrow(
        'default gate',
      );
      const untouched = openStore(third);
      expect(untouched.listRecords('evaluation-offline-import')).toHaveLength(1);
      expect(untouched.listRecords('harness-policy-default')).toHaveLength(0);
      untouched.close();
      removeFixture(e.dir);
      const portable = openStore(target),
        artifacts = new ArtifactStore(target);
      try {
        expect(portable.listRecords('task')).toHaveLength(0);
        const authority = new EvaluationTrialAuthority(portable, artifacts);
        for (const attempt of portable.listRecords<any>('evaluation-attempt'))
          expect(
            authority.gradeResult(
              attempt.receiptHash,
              e.pack.cases.find((c) => c.id === attempt.caseId)!,
              true,
            ).status,
          ).toBe('PASS');
      } finally {
        portable.close();
      }
      expect((await importEvaluationReport(target, third, imported.reportHash)).reportHash).toBe(
        imported.reportHash,
      );
    } finally {
      removeFixture(target);
      removeFixture(third);
    }
  }, 60000);
  it.each(['SINGLE', 'ULTRA'] as const)(
    'settles zero-issued cancellation in %s without fabricating a model receipt',
    async (mode) => {
      const e = await evaluationFixture();
      fixtures.push(e);
      const controller = new AbortController();
      controller.abort();
      const result = await e.run(
        e.tasks.find((t) => t.mode === mode)!,
        { signal: controller.signal },
      );
      expect(result.outcome.status).toBe('INTERRUPTED');
      expect(result.outcome.cost.modelCalls).toBe(0);
      expect(result.outcome.accountingStatus).toBe('COMPLETE');
    },
  );
  it('stops a live ULTRA worker at the deadline and retains unresolved native accounting', async () => {
    const e = await evaluationFixture({ elapsedMs: 4000 });
    fixtures.push(e);
    const task = e.tasks.find((t) => t.mode === 'ULTRA')!;
    let roots = 0,
      workers = 0;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(body.input).includes('BEGIN_CLUSTER_PACKET')) {
        workers++;
        return new Promise<Response>((_accept, reject) => {
          const stop = () => reject(new DOMException('Fixture worker interrupted', 'AbortError'));
          if (init?.signal?.aborted) stop();
          else init?.signal?.addEventListener('abort', stop, { once: true });
        });
      }
      roots++;
      const q = await e.client.request<any>('control.userCluster', { taskId: task.taskId });
      if (!q.scopes.length) {
        const current = await e.client.request<any>('control.userTask', { taskId: task.taskId });
        return response(
          proposal('cluster', {
            cluster: {
              kind: 'spawn',
              scopeId: 'deadline-worker',
              roleId: q.plan.roles[0].id,
              packet: {
                goal: 'Await an external result',
                criterionIds: current.root.acceptanceCriteria.map((c: any) => c.id),
                acceptance: ['Return result'],
                facts: [],
                obligations: [],
                artifactHashes: [],
              },
              dependencies: [],
            },
          }),
        );
      }
      return response(
        proposal('cluster', {
          cluster: {
            kind: 'wait',
            scopeIds: ['deadline-worker'],
            mode: 'all',
            afterSequence: q.eventSequence,
          },
        }),
      );
    };
    const result = await e.run(task, { fetch });
    expect(workers).toBe(1);
    expect(roots).toBeGreaterThan(0);
    expect(result.outcome.status).toBe('PENDING');
    expect(result.outcome.accountingStatus).toBe('PENDING');
    expect(result.outcome.terminalReason).toBe('EVAL_DEADLINE');
    expect(result.outcome.cost.modelCalls).toBe(roots + workers);
    await e.client.close();
    const store = openStore(e.dir);
    try {
      const r = new EvaluationTrialAuthority(store, e.artifacts).receipt(
        result.outcome.receiptHash,
      );
      expect(r.money!.amountMicroUsd).toBeNull();
      expect(r.operations.some((o) => o.status === 'UNKNOWN' && o.actualCost === null)).toBe(true);
      expect(r.terminalAt).toBeTruthy();
    } finally {
      store.close();
    }
  }, 20000);
});
