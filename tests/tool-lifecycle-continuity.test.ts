import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserToolNextResult } from '../packages/contracts/src/user-task.js';
import { Engine } from '../packages/kernel/src/engine.js';
import {
  executeProjectRead,
  projectReadReceipt,
} from '../packages/kernel/src/project-read-protocol.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach((f) => f.close());
});
function fixture() {
  const f = branchFixture();
  fixtures.push(f);
  addBranchProject(f);
  f.start();
  f.settle(f.issue(), {
    ...proposal('tool'),
    tool: { name: 'project.read', arguments: { path: 'facts.txt' } },
  });
  return f;
}
function snapshot(f: ReturnType<typeof fixture>) {
  return Object.fromEntries(
    ['records', 'receipts', 'events', 'metadata'].map((table) => [
      table,
      f.store.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all(),
    ]),
  );
}
function receipt(f: ReturnType<typeof fixture>, issued: UserToolNextResult): string {
  const descriptor = issued.descriptor!;
  if (!('summary' in descriptor) || descriptor.workspace) throw new Error('PROJECT_READ_REQUIRED');
  const result = executeProjectRead(f.directory, descriptor.summary, descriptor.call);
  return f.artifacts.put(
    canonicalJson(projectReadReceipt(descriptor, f.artifacts.put(canonicalJson(result)).hash)),
  ).hash;
}

describe('tool lifecycle continuity across release, recovery and settlement', () => {
  it('rolls a completed tool settlement back if its final RPC receipt fails, then retries the same ID', () => {
    const f = fixture(),
      issued = f.release();
    const input = {
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
      requestId: issued.request!.id,
      receiptArtifactHash: receipt(f, issued),
    };
    const before = snapshot(f),
      put = f.store.putReceipt.bind(f.store);
    const fault = vi.spyOn(f.store, 'putReceipt').mockImplementation((id, hash, value) => {
      if (id === `model:${input.id}`) throw new Error('RPC_RECEIPT_WRITE_FAILED');
      return put(id, hash, value);
    });
    expect(() => f.engine.userToolResult(input)).toThrow('RPC_RECEIPT_WRITE_FAILED');
    expect(snapshot(f)).toEqual(before);
    fault.mockRestore();
    const result = f.engine.userToolResult(input),
      confirmed = snapshot(f);
    expect(f.engine.userToolResult(input)).toEqual(result);
    expect(snapshot(f)).toEqual(confirmed);
    expect(f.current().toolBudget.callsAllocated).toBe(1);
    expect(f.current().toolRequests[0]!.state).toBe('SUCCEEDED');
  });

  it('rolls startup recovery back with run and operation state when the tool write fails', () => {
    const f = fixture();
    const released = f.release();
    expect(released.released).toBe(true);
    const before = snapshot(f);
    const put = f.store.putRecord.bind(f.store);
    const fault = vi.spyOn(f.store, 'putRecord').mockImplementation((kind, id, value) => {
      if (
        kind === 'user-tool-request' &&
        (value as { state: string }).state === 'RECOVERY_REQUIRED'
      )
        throw new Error('RECOVERY_TOOL_WRITE_FAILED');
      return put(kind, id, value);
    });
    expect(() => f.engine.recoverUserRuns()).toThrow('RECOVERY_TOOL_WRITE_FAILED');
    expect(snapshot(f)).toEqual(before);
    fault.mockRestore();
    f.engine.recoverUserRuns();
    const current = f.current();
    expect(current.run).toMatchObject({ state: 'PAUSED', reason: 'PROCESS_RESTART' });
    expect(current.toolRequests[0]).toMatchObject({
      id: released.request!.id,
      state: 'RECOVERY_REQUIRED',
      attempt: 1,
    });
    expect(current.view.operations[0]!.status).toBe('SUCCEEDED');
  });

  it('retries a recovery RPC once, retains the request, and rejects the old attempt proof', () => {
    const f = fixture(),
      first = f.release(),
      oldProof = receipt(f, first);
    f.engine.recoverUserRuns();
    const input = {
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
      requestId: first.request!.id,
    };
    const recovered = f.engine.userToolNext(input, true);
    expect(recovered.released).toBe(true);
    expect(recovered.request!.id).toBe(first.request!.id);
    expect(recovered.descriptor!.attemptId).not.toBe(first.descriptor!.attemptId);
    expect(f.engine.userToolNext(input, true).released).toBe(false);
    const before = snapshot(f);
    expect(() =>
      f.engine.userToolResult({
        id: randomUUID(),
        taskId: f.taskId,
        ownerEpoch: input.ownerEpoch,
        requestId: first.request!.id,
        receiptArtifactHash: oldProof,
      }),
    ).toThrow(expect.objectContaining({ code: 'TOOL_RECEIPT_MISMATCH' }));
    expect(snapshot(f)).toEqual(before);
    const result = {
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: input.ownerEpoch,
      requestId: first.request!.id,
      receiptArtifactHash: receipt(f, recovered),
    };
    f.engine.userToolResult(result);
    const settled = snapshot(f);
    f.engine.userToolResult(result);
    expect(snapshot(f)).toEqual(settled);
    const current = f.current();
    expect(current.toolRequests).toHaveLength(1);
    expect(current.toolRequests[0]).toMatchObject({ state: 'SUCCEEDED', attempt: 2 });
    expect(current.toolBudget.callsAllocated).toBe(2);
    expect(current.toolBudget.scannedBytesUsed).toBe(first.request!.scannedBytesReserved * 2);
    expect(current.toolBudget.resultBytesReserved).toBe(0);
    expect(current.toolBudget.scannedBytesReserved).toBe(0);
    expect(current.view.operations).toHaveLength(1);
  });

  it('checks process ownership before replaying a cached release receipt', () => {
    const f = fixture();
    const input = {
      id: randomUUID(),
      taskId: f.taskId,
      ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
    };
    expect(f.engine.userToolNext(input).released).toBe(true);
    f.store.releaseOwner(f.owner.id, f.owner.epoch);
    const id = randomUUID(),
      owner = { id, epoch: f.store.claimOwner(id, Date.now(), 60_000) };
    const current = new Engine(f.store, f.artifacts, owner);
    const before = snapshot(f);
    expect(() => f.engine.userToolNext(input)).toThrow();
    expect(snapshot(f)).toEqual(before);
    current.recoverUserRuns();
    expect(current.userGet({ taskId: f.taskId })!.toolRequests[0]).toMatchObject({
      state: 'RECOVERY_REQUIRED',
      attempt: 1,
    });
  });
});
