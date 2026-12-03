import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DesktopService } from '../packages/control/src/service.js';
import type { KernelClient } from '../packages/kernel/src/index.js';

it('takes the shutdown inventory after a slow scheduled open and settles its run', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'horae-scheduled-stop-'));
  const calls: string[] = [];
  let release!: () => void, started!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const opening = new Promise<void>((resolve) => {
    started = resolve;
  });
  const task = { id: 'task-scheduled-run', status: 'CANCELLED', stopReason: null };
  let settlement: unknown;
  const request = async (kind: string, input?: unknown): Promise<unknown> => {
    calls.push(kind);
    switch (kind) {
      case 'control.scheduledReconcile':
      case 'control.scheduledTick':
        return {};
      case 'control.scheduledPending':
        return [{ id: 'scheduled-run', scheduleId: 'schedule', status: 'PENDING', taskId: null }];
      case 'control.scheduledGet':
        return {
          id: 'schedule',
          state: 'ACTIVE',
          runOnDevice: true,
          newConversationPerRun: true,
          instruction: 'Offline fixture',
          template: {
            mode: 'general',
            permissionProfile: 'RESTRICTED',
            maxStepsPerRun: 8,
            timeoutMs: 900_000,
          },
        };
      case 'control.resourceTaskOpen':
        started();
        await barrier;
        return { result: { view: { task }, runId: 'authorized-run' }, applied: true };
      case 'control.scheduledRunDispatched':
      case 'control.scheduledRunRunning':
        return {};
      case 'orchestration.suspend':
        return [];
      case 'control.stopState':
        return { tasks: [], unresolvedOperationIds: [] };
      case 'control.userTask':
        return { view: { task }, run: null };
      case 'control.scheduledRunSettle':
        settlement = input;
        return {};
      case 'control.pdfImportList':
      case 'control.attachmentIntakeList':
        return { items: [], total: 0, nextOffset: null };
      default:
        throw new Error('Unexpected request ' + kind);
    }
  };
  const service = new DesktopService(
    { request, onEvents: () => () => {}, onStopped: () => () => {} } as unknown as KernelClient,
    directory,
    () => {},
    undefined,
    true,
  );
  try {
    await opening;
    const stopped = service.stopActive();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).not.toContain('control.stopState');
    release();
    await expect(stopped).resolves.toMatchObject({ stopped: true });
    expect(calls.indexOf('control.stopState')).toBeGreaterThan(
      calls.indexOf('control.scheduledRunRunning'),
    );
    expect(settlement).toMatchObject({ scheduledRunId: 'scheduled-run', status: 'CANCELLED' });
  } finally {
    release();
    await service.stopActive();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
