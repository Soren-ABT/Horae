import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  UserToolReceiptSchema,
  type UserToolRequest,
  type UserWorkspace,
} from '../packages/contracts/src/user-task.js';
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
async function fixture(workspace = false) {
  const e = branchFixture();
  fixtures.push(e);
  addBranchProject(e);
  let call: any = {
    name: 'project.read',
    arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 64 },
  };
  if (workspace) {
    e.engine.userEnableWorkspace({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    const permission = e.engine.userPermissionGet({ taskId: e.taskId });
    e.engine.userSetPermission({
      taskId: e.taskId,
      expectedRevision: permission.revision,
      mode: 'full',
      confirmed: true,
    });
    const head = e.store.getRecord<UserWorkspace>('user-workspace', e.taskId)!;
    const revision = JSON.parse(e.artifacts.read(head.revisionHash).toString('utf8'));
    const manifest = JSON.parse(e.artifacts.read(revision.project.manifestHash).toString('utf8'));
    call = {
      name: 'workspace.edit',
      arguments: {
        expectedRevisionHash: head.revisionHash,
        edits: [
          {
            op: 'write',
            path: 'facts.txt',
            expectedHash: manifest.entries[0].artifactHash,
            content: 'One immutable edited source.\n',
          },
        ],
      },
    };
  }
  e.start(e.taskId, 2);
  e.settle(e.issue(), { ...proposal('tool'), tool: call });
  const issued = e.release();
  expect(issued.released).toBe(true);
  e.engine.userPause({ taskId: e.taskId, expectedRevision: e.engine.view(e.taskId).task.revision });
  const descriptor = issued.descriptor!;
  if (!('summary' in descriptor)) throw new Error('SNAPSHOT_DESCRIPTOR_REQUIRED');
  const client: ReleasedToolClient = {
    putArtifact: async (text) => e.artifacts.put(text),
    view: async (id) => e.engine.view(id),
    request: async () => {
      throw new Error('EXECUTOR_CANNOT_RELEASE_OR_SETTLE');
    },
  };
  const work = await prepareReleasedTool(client, e.directory, issued);
  const resultArtifact = e.artifacts.put(canonicalJson(work.result));
  const receipt = e.artifacts.put(
    canonicalJson(
      UserToolReceiptSchema.parse({
        version: 1,
        requestId: descriptor.requestId,
        attemptId: descriptor.attemptId,
        argsHash: descriptor.argsHash,
        snapshotId: descriptor.summary.id,
        manifestHash: descriptor.summary.manifestHash,
        resultArtifactHash: resultArtifact.hash,
        executorVersion: descriptor.workspace ? 'workspace-v1' : 'project-readonly-v1',
        ...(descriptor.workspace
          ? {
              workspaceId: descriptor.workspace.id,
              revisionHash: descriptor.workspace.revisionHash,
            }
          : {}),
      }),
    ),
  );
  const input = {
    id: 'settlement-retry',
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    requestId: issued.request!.id,
    receiptArtifactHash: receipt.hash,
  };
  return { e, input, work, issued };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function inject(e: Fixture['e'], point: string) {
  if (point.startsWith('record:')) {
    const put = e.store.putRecord.bind(e.store);
    return vi.spyOn(e.store, 'putRecord').mockImplementation((kind, id, value) => {
      if (kind === point.slice(7)) throw new Error('TOOL_SETTLEMENT_WRITE_FAILED');
      return put(kind, id, value);
    });
  }
  const append = e.store.appendEvent.bind(e.store);
  return vi.spyOn(e.store, 'appendEvent').mockImplementation((event) => {
    if (event.type === point.slice(6)) throw new Error('TOOL_SETTLEMENT_WRITE_FAILED');
    return append(event);
  });
}

describe('tool settlement domain atomicity and original command identity', () => {
  it.each([
    'record:user-tool-budget',
    'record:user-tool-request',
    'record:user-run',
    'record:task',
    'event:UserToolResultRecorded',
    'event:UserToolStateChanged',
  ])(
    'rolls back project settlement at %s, then settles one time using the original command',
    async (point) => {
      const { e, input, issued } = await fixture();
      const before = snapshot(e);
      const fault = inject(e, point);
      expect(() => e.engine.userToolResult(input)).toThrow('TOOL_SETTLEMENT_WRITE_FAILED');
      expect(snapshot(e)).toEqual(before);
      fault.mockRestore();
      const settled = e.engine.userToolResult(input);
      const committed = snapshot(e);
      expect(e.engine.userToolResult(input)).toEqual(settled);
      expect(snapshot(e)).toEqual(committed);
      const request = e.store.getRecord<UserToolRequest>('user-tool-request', input.requestId)!;
      expect(request).toMatchObject({
        state: 'SUCCEEDED',
        attemptId: issued.request!.attemptId,
        attempt: 1,
      });
      expect(
        e.store.events(e.taskId).filter((event) => event.type === 'UserToolResultRecorded'),
      ).toHaveLength(1);
      const budget = e.store.getRecord<any>('user-tool-budget', e.taskId)!;
      expect(budget.scannedBytesUsed).toBe(issued.request!.scannedBytesReserved);
      expect(budget.scannedBytesReserved).toBe(0);
    },
  );

  it.each(['workspace-write-budget', 'workspace-revision', 'user-state', 'user-workspace'])(
    'rolls back edit proof/head/accounting at %s and commits the original immutable child once',
    async (kind) => {
      const { e, input, work } = await fixture(true);
      const before = snapshot(e);
      const fault = inject(e, 'record:' + kind);
      expect(() => e.engine.userToolResult(input)).toThrow('TOOL_SETTLEMENT_WRITE_FAILED');
      expect(snapshot(e)).toEqual(before);
      fault.mockRestore();
      e.engine.userToolResult(input);
      const committed = snapshot(e);
      e.engine.userToolResult(input);
      expect(snapshot(e)).toEqual(committed);
      const result = work.result as { payload: { nextRevisionHash: string; writtenBytes: number } };
      expect(e.store.getRecord('user-workspace', e.taskId)).toMatchObject({
        revisionHash: result.payload.nextRevisionHash,
        sequence: 1,
      });
      expect(e.store.getRecord('workspace-write-budget', e.taskId)).toMatchObject({
        writtenBytesUsed: result.payload.writtenBytes,
        writtenBytesReserved: 0,
      });
      expect(
        e.store.events(e.taskId).filter((event) => event.type === 'UserToolResultRecorded'),
      ).toHaveLength(1);
    },
  );
});
