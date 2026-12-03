import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { withOfflineMaintenance } from '../packages/storage/src/index.js';
import {
  executeProjectRead,
  projectReadReceipt,
} from '../packages/kernel/src/project-read-protocol.js';
import { branchFixture, addBranchProject, proposal } from './helpers/backend-branches.js';
import { runLifecycleSoak } from '../tools/lifecycle-soak.mjs';

describe('bounded long-task lifecycle acceptance', () => {
  it('preserves 24 source Engine tool rounds, periodic pause/resume and every authoritative budget entry', async () => {
    const f = branchFixture(2000),
      rounds = 24;
    try {
      addBranchProject(f);
      f.start(f.taskId, 100);
      let expectedScanned = 0;
      for (let round = 1; round <= rounds; round++) {
        f.settle(f.issue(), {
          ...proposal('tool', `Read facts at round ${round}`),
          tool: { name: 'project.read', arguments: { path: 'facts.txt' } },
        });
        const issued = f.release(),
          descriptor = issued.descriptor!;
        if (!('summary' in descriptor)) throw new Error('PROJECT_READ_REQUIRED');
        const result = executeProjectRead(f.directory, descriptor.summary, descriptor.call);
        expectedScanned += result.scannedBytes;
        const resultHash = f.artifacts.put(canonicalJson(result)).hash;
        const proof = f.artifacts.put(
          canonicalJson(projectReadReceipt(descriptor, resultHash)),
        ).hash;
        const input = {
          id: randomUUID(),
          taskId: f.taskId,
          ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
          requestId: issued.request!.id,
          receiptArtifactHash: proof,
        };
        const before = f.engine.userToolResult(input);
        if (round % 4 === 0) expect(f.engine.userToolResult(input)).toEqual(before);
        f.settle(f.issue(), proposal('progress', `Recorded round ${round} from immutable source`));
        if (round % 8 === 0) {
          f.engine.userPause({
            taskId: f.taskId,
            expectedRevision: f.engine.view(f.taskId).task.revision,
          });
          const state = f.current();
          f.engine.userResume({
            taskId: f.taskId,
            expectedRevision: state.view.task.revision,
            runId: state.run!.id,
          });
        }
        expect(f.engine.view(f.taskId).budget.spent).toBe(round * 20);
        expect(f.current().toolBudget.scannedBytesUsed).toBe(expectedScanned);
      }
      f.settle(f.issue(), proposal('candidate', 'Delivered after 24 bounded rounds'));
      const current = f.current(),
        view = f.engine.view(f.taskId);
      expect(current.run?.reason).toBe('DELIVERED');
      expect(view.operations).toHaveLength(49);
      expect(view.budget).toMatchObject({ spent: 490, reserved: 0, unknown: 0, available: 1510 });
      expect(current.toolBudget).toMatchObject({
        callsAllocated: rounds,
        scannedBytesUsed: expectedScanned,
        resultBytesReserved: 0,
        scannedBytesReserved: 0,
      });
      const turns = f.store.recordsForTask<{
        requestArtifactHash: string;
        contextArtifactHash: string;
      }>('user-turn', f.taskId);
      expect(turns).toHaveLength(49);
      for (const turn of turns) {
        expect(f.artifacts.read(turn.requestArtifactHash).length).toBeGreaterThan(0);
        expect(f.artifacts.read(turn.contextArtifactHash).length).toBeGreaterThan(0);
      }
      f.artifacts.close();
      f.store.close();
      expect(await withOfflineMaintenance(f.directory, () => true)).toBe(true);
    } finally {
      f.artifacts.close();
      f.close();
    }
  });
  it('runs a short real actor/service acceptance including restart UNKNOWN, attempt fences and late cancellation', async () => {
    const report = await runLifecycleSoak({
      rounds: 4,
      serviceCycles: 2,
      sampleEvery: 2,
      handles: false,
    });
    expect(report.realLlmQuality).toBe(false);
    expect(report.resources).toMatchObject({
      restarts: 2,
      pendingAfterClose: 0,
      subscriptionsAfterClose: 0,
      producerPinsAfterClose: 0,
      maintenanceAdmitted: true,
    });
    expect(report.resources.observedWorkerExits).toBe(3);
    expect(report.main.toolBudget.callsAllocated).toBe(5);
    expect(report.main.budget).toMatchObject({ unknown: 0, reserved: 0 });
    expect(
      report.samples.some(
        (sample) => sample.phase === 'model-unknown' && sample.budget.unknown === 10,
      ),
    ).toBe(true);
    expect(report.cancellation.map((result) => result.status)).toEqual(['CANCELLED', 'CANCELLED']);
    expect(
      report.service.results.every(
        (result) =>
          result.activeAfterDrain === 0 &&
          result.producerPinsAfterClose === 0 &&
          result.drainResolved,
      ),
    ).toBe(true);
    expect(report.service.results[1]).toMatchObject({
      stopUnconfirmed: true,
      aborted: 1,
      budget: { unknown: 10 },
    });
  });
});
