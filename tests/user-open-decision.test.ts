import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopService } from '../packages/control/src/service.js';
import type { KernelClient } from '../packages/kernel/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { createHash } from 'node:crypto';

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-open-decision-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(path, { recursive: true, force: true });
  }
});
function fixture(request: (kind: string, payload: unknown) => Promise<unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-open-decision-'));
  roots.push(dir);
  const changed = vi.fn();
  const service = new DesktopService(
    { request, onStopped: () => () => {}, onEvents: () => () => {} } as unknown as KernelClient,
    dir,
    changed,
  );
  const input = {
    requestId: randomUUID(),
    taskId: randomUUID(),
    presetId: 'default',
    presetRevision: 1,
    goal: 'Preserve the first-send identity.',
  };
  return { service, input, changed };
}
describe('first-send editable recovery requires a durable exact-identity refusal', () => {
  it.each([
    ['PROJECT_NOT_FOUND', 'PROJECT_REJECTED'],
    ['PROJECT_VERSION_CONFLICT', 'PROJECT_REJECTED'],
    ['ATTACHMENT_INVALID', 'ATTACHMENT_REJECTED'],
    ['ATTACHMENT_LIMIT', 'ATTACHMENT_REJECTED'],
  ] as const)('recovers %s only from the original receipt', async (code, outcome) => {
    let decision: unknown;
    const request = vi.fn(async (kind: string, _payload: unknown) => {
      expect(kind).toBe('control.receipt');
      return { found: true, result: decision };
    });
    const e = fixture(request);
    decision = {
      kind: 'user-open-refusal',
      requestId: e.input.requestId,
      taskId: e.input.taskId,
      code,
      createdAt: 1,
    };
    expect(await e.service.handle('desktop.attemptCreateAndStartUserTask', e.input)).toEqual({
      outcome,
      requestId: e.input.requestId,
      taskId: e.input.taskId,
      code,
      proof: 'DURABLE_REFUSAL',
    });
    const identity = {
      id: e.input.requestId,
      hash: createHash('sha256')
        .update(canonicalJson({ method: 'desktop.createAndStartUserTask', input: e.input }))
        .digest('hex'),
    };
    expect(
      request.mock.calls.every((call) => canonicalJson(call[1]) === canonicalJson(identity)),
    ).toBe(true);
    expect(e.changed).not.toHaveBeenCalled();
  });
  it('does not interpret an actor-looking error plus absent receipt as editable rejection', async () => {
    let reads = 0;
    const error = Object.assign(new Error('Ambiguous transport failure'), {
      code: 'PROJECT_NOT_FOUND',
    });
    const request = vi.fn(async () => {
      if (++reads === 1) throw error;
      return { found: false };
    });
    const e = fixture(request);
    await expect(e.service.handle('desktop.attemptCreateAndStartUserTask', e.input)).rejects.toBe(
      error,
    );
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('keeps recovery locked when the receipt query itself fails', async () => {
    const request = vi.fn(async () => {
      throw new Error('ACTOR_UNAVAILABLE');
    });
    const e = fixture(request);
    await expect(
      e.service.handle('desktop.attemptCreateAndStartUserTask', e.input),
    ).rejects.toThrow('ACTOR_UNAVAILABLE');
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('rejects a refusal bound to a different task instead of unlocking the original draft', async () => {
    let decision: unknown;
    const e = fixture(async () => ({ found: true, result: decision }));
    decision = {
      kind: 'user-open-refusal',
      requestId: e.input.requestId,
      taskId: 'other-task',
      code: 'ATTACHMENT_INVALID',
      createdAt: 1,
    };
    await expect(
      e.service.handle('desktop.attemptCreateAndStartUserTask', e.input),
    ).rejects.toMatchObject({ code: 'USER_OPEN_DECISION_MISMATCH' });
  });
});
