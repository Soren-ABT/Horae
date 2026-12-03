import { it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { evaluationFixture, removeFixture } from './helpers/evaluation-fixture.js';
import { openStore, ArtifactStore } from '../packages/storage/src/index.js';
import { EvaluationTrialAuthority } from '../packages/kernel/src/evaluation-trials.js';
import { HarnessPolicyAuthority } from '../packages/kernel/src/harness-policy.js';
import type { EvaluationReport } from '../packages/contracts/src/runtime-learning.js';
const exec = promisify(execFile);

it('imports and atomically activates a real-run-bound dual-mode confirmation through the public CLI', async () => {
  // Deterministic providers verify the measurement/publishing mechanism, not real-model gains.
  const e = await evaluationFixture({ confirmGroups: 8, confirmation: true, baselineAnswer: 0 });
  const target = mkdtempSync(join(tmpdir(), 'horae-eval-es-cli-'));
  try {
    for (const phase of ['DEVELOPMENT', 'CONFIRMATION']) {
      for (const task of e.tasks.filter((t) => t.split === phase)) {
        const result = await e.run(task);
        expect(result.outcome.status).toBe(task.policyHash === e.candidate ? 'PASS' : 'FAIL');
        if (task.mode === 'ULTRA') expect(result.workerTurns).toBeGreaterThan(0);
      }
      if (phase === 'DEVELOPMENT')
        await e.client.request('evaluation.select', { id: 'campaign', candidateHash: e.candidate });
    }
    const finished = await e.client.request<{ hash: string; report: EvaluationReport }>(
      'evaluation.finish',
      'campaign',
    );
    expect(finished.report.familyCount).toBe(8);
    expect(finished.report.byArchitecture).toHaveLength(2);
    expect(finished.report.byArchitecture!.every((a) => a.eligible && a.lower95 > 0)).toBe(true);
    expect(finished.report.eligibleForDefault).toBe(true);
    expect(finished.report.reasonCodes).toEqual([]);
    await e.client.close();
    const args = [
      resolve('scripts/runtime-policy-import.mjs'),
      '--source-dir',
      e.dir,
      '--target-dir',
      target,
      '--report-hash',
      finished.hash,
      '--activate',
    ];
    const result = JSON.parse(
      (
        await exec(process.execPath, args, {
          windowsHide: true,
          timeout: 120000,
          maxBuffer: 1024 * 1024,
        })
      ).stdout,
    );
    expect(result).toMatchObject({
      sourceReportHash: finished.hash,
      reportHash: finished.hash,
      activated: true,
      eligibleForDefault: true,
    });
    removeFixture(e.dir);
    const store = openStore(target),
      artifacts = new ArtifactStore(target);
    try {
      const policies = new HarnessPolicyAuthority(store, artifacts),
        trials = new EvaluationTrialAuthority(store, artifacts);
      expect(policies.baseline('SINGLE').hash).toBe(e.candidate);
      expect(policies.baseline('ULTRA').hash).toBe(e.candidate);
      for (const attempt of store.listRecords<any>('evaluation-attempt')) {
        const grade = trials.gradeResult(
          attempt.receiptHash,
          e.pack.cases.find((c) => c.id === attempt.caseId)!,
          true,
        );
        expect(grade.status).toBe(attempt.policyHash === e.candidate ? 'PASS' : 'FAIL');
      }
    } finally {
      store.close();
    }
  } finally {
    await e.client.close();
    removeFixture(e.dir);
    removeFixture(target);
  }
}, 240000);
