import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { DesktopService } from '../packages/control/src/service.js';
import type { KernelClient } from '../packages/kernel/src/index.js';

const run = vi.hoisted(() => vi.fn());
vi.mock('../packages/kernel/src/user-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../packages/kernel/src/user-runner.js')>()),
  runUserTask: run,
}));

// Hold the last scheduled job just after a pending approval is visible to the user.
// Replies can arrive before the job's finally handler clears the service's run map.
it.each(['APPROVE', 'DENY', 'timeout', 'new input', 'stopped'] as const)(
  'fences an approval wakeup racing the previous runner exit (%s)',
  async (outcome) => {
    const taskId = 'approval-task',
      runId = 'approval-run';
    const directory = mkdtempSync(join(tmpdir(), 'horae-approval-wakeup-'));
    onTestFinished(() => {
      if (
        dirname(resolve(directory)) !== resolve(tmpdir()) ||
        !basename(directory).startsWith('horae-approval-wakeup-')
      )
        throw new Error('UNSAFE_TEST_CLEANUP');
      rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    });
    let resolveExit!: () => void;
    const exit = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    let task = {
      id: taskId,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      ownerEpoch: 1,
    };
    let active = true;
    let timeoutWake: string | null = null;
    run
      .mockReset()
      .mockImplementationOnce(() => exit)
      .mockImplementation(async () => {
        active = false;
      });
    const client = {
      onStopped: () => () => {},
      onEvents: () => () => {},
      async request(method: string) {
        if (method === 'control.receipt') return { found: false };
        if (method === 'control.userApprovalDecide')
          return { applied: true, result: { request: { taskId }, resume: { runId } } };
        if (method === 'control.userApprovals') {
          const pending = timeoutWake;
          timeoutWake = null;
          return { pendingCount: 0, ...(pending && { wakeExpiredRunId: pending }) };
        }
        if (method === 'control.userTask')
          return {
            view: { task },
            run: { id: runId, state: active ? 'ACTIVE' : 'STOPPED' },
          };
        return null;
      },
    } as unknown as KernelClient;
    const service = new DesktopService(client, directory, () => {});
    const decide = (approvalId: string, decision: 'APPROVE' | 'DENY') =>
      service.handle('desktop.decideUserApproval', {
        taskId,
        approvalId,
        expectedPolicyRevision: 1,
        decision,
      });
    try {
      await decide('first', 'APPROVE');
      expect(run).toHaveBeenCalledTimes(1);
      if (outcome === 'timeout') {
        timeoutWake = runId;
        expect(await service.handle('desktop.getUserApprovals', { taskId })).toEqual({
          pendingCount: 0,
        });
      } else {
        const decision = outcome === 'DENY' ? 'DENY' : 'APPROVE';
        await decide('second', decision);
        await decide('second', decision);
      }
      expect(run).toHaveBeenCalledTimes(1);
      if (outcome === 'new input') task = { ...task, inputVersion: 2 };
      if (outcome === 'stopped') active = false;
      resolveExit();
      await service.drain();
      expect(run).toHaveBeenCalledTimes(outcome === 'new input' || outcome === 'stopped' ? 1 : 2);
      for (const call of run.mock.calls) expect(call.slice(2, 4)).toEqual([taskId, runId]);
    } finally {
      resolveExit();
      await service.drain();
    }
  },
);
