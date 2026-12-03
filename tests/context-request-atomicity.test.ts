import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
import { projectReadReceipt } from '../packages/kernel/src/project-read-protocol.js';
import {
  prepareReleasedTool,
  type ReleasedToolClient,
} from '../packages/kernel/src/released-tool.js';
import { branchFixture, addBranchProject, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach((e) => e.close());
});
function snapshot(e: ReturnType<typeof branchFixture>) {
  return {
    records: e.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: e.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: e.store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    metadata: e.store.db.prepare('SELECT * FROM metadata ORDER BY key').all(),
  };
}
async function fixture() {
  const e = branchFixture();
  fixtures.push(e);
  addBranchProject(e);
  e.start();
  e.settle(e.issue(), {
    ...proposal('tool'),
    tool: { name: 'project.read', arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 64 } },
  });
  const issued = e.release(),
    descriptor = issued.descriptor!;
  if (!('summary' in descriptor)) throw new Error('PROJECT_DESCRIPTOR_REQUIRED');
  const client: ReleasedToolClient = {
    view: async (id) => e.engine.view(id),
    putArtifact: async (text) => e.artifacts.put(text),
    request: async () => {
      throw new Error('UNEXPECTED_EXECUTOR_RPC');
    },
  };
  const work = await prepareReleasedTool(client, e.directory, issued);
  const artifact = e.artifacts.put(canonicalJson(work.result));
  const receipt = e.artifacts.put(canonicalJson(projectReadReceipt(descriptor, artifact.hash)));
  e.engine.userToolResult({
    id: 'context-source-result',
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    requestId: issued.request!.id,
    receiptArtifactHash: receipt.hash,
  });
  const current = e.current();
  return {
    e,
    requestId: issued.request!.id,
    input: {
      id: 'context-next-original',
      taskId: e.taskId,
      ownerEpoch: current.view.task.ownerEpoch,
      runId: current.run!.id,
    },
  };
}
function inject(e: ReturnType<typeof branchFixture>, point: string) {
  if (point.startsWith('record:') || point === 'consume-required') {
    const put = e.store.putRecord.bind(e.store);
    return vi.spyOn(e.store, 'putRecord').mockImplementation((kind, id, value) => {
      const matches =
        point === 'consume-required'
          ? kind === 'user-tool-request' && (value as UserToolRequest).consumedByTurn !== null
          : kind === point.slice(7);
      if (matches) throw new Error('CONTEXT_REQUEST_COMMIT_FAILED');
      return put(kind, id, value);
    });
  }
  if (point === 'rpc-receipt') {
    const put = e.store.putReceipt.bind(e.store);
    return vi.spyOn(e.store, 'putReceipt').mockImplementation((id, hash, result) => {
      if (id === 'model:context-next-original') throw new Error('CONTEXT_REQUEST_COMMIT_FAILED');
      return put(id, hash, result);
    });
  }
  const append = e.store.appendEvent.bind(e.store);
  return vi.spyOn(e.store, 'appendEvent').mockImplementation((event) => {
    if (event.type === 'OperationAdmitted') throw new Error('CONTEXT_REQUEST_COMMIT_FAILED');
    return append(event);
  });
}
describe('context request publication retains one transaction and logical turn identity', () => {
  it.each([
    'record:user-turn',
    'record:operation',
    'record:outbox',
    'record:user-run',
    'record:user-state',
    'consume-required',
    'event:OperationAdmitted',
    'rpc-receipt',
  ])(
    'rolls back %s with request, run, budget and required-tool consumption, then retries the original command once',
    async (point) => {
      const { e, requestId, input } = await fixture();
      const before = snapshot(e);
      const fault = inject(e, point);
      expect(() => e.engine.userNextTurn(input)).toThrow('CONTEXT_REQUEST_COMMIT_FAILED');
      expect(snapshot(e)).toEqual(before);
      expect(
        e.store.getRecord<UserToolRequest>('user-tool-request', requestId)!.consumedByTurn,
      ).toBeNull();
      fault.mockRestore();
      const issued = e.engine.userNextTurn(input);
      expect(issued.turn!.ordinal).toBe(2);
      expect(
        e.store.getRecord<UserToolRequest>('user-tool-request', requestId)!.consumedByTurn,
      ).toBe(issued.turn!.id);
      expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 10, reserved: 10 });
      expect(e.store.recordsForTask('user-turn', e.taskId)).toHaveLength(2);
      const committed = snapshot(e);
      expect(e.engine.userNextTurn(input)).toEqual(issued);
      expect(snapshot(e)).toEqual(committed);
    },
  );
});
