import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as workspace from '../packages/workspaces/src/index.js';
import * as project from '../packages/kernel/src/project-read-protocol.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';
import { WorkspaceToolResultSchema } from '../packages/contracts/src/workspace.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { UserToolReceiptSchema } from '../packages/contracts/src/user-task.js';
import type {
  ProjectToolDescriptor,
  UserToolNextResult,
  UserToolRequest,
} from '../packages/contracts/src/user-task.js';
import type { KernelClient, TaskView } from '../packages/kernel/src/index.js';
import { runReleasedToolBatch } from '../packages/kernel/src/tool-batch-runner.js';
import type { ReleasedToolWork } from '../packages/kernel/src/released-tool.js';

/**
 * The adapter between the release loop and the batch executor.
 *
 * It is exercised with a fake actor: the point is not the store, it is that
 * four released reads reach the executor together, that each settlement names
 * its own request, and that both reach the actor in recorded order.
 */

const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

function view(): TaskView {
  return { task: { id: 'task', ownerEpoch: 7 } } as unknown as TaskView;
}

function fakeClient() {
  const artifacts = new Map<string, string>();
  const settled: string[] = [];
  const receipts: Array<{ requestId: string; executorVersion: string; resultHash: string }> = [];
  const client = {
    putArtifact: async (text: string) => {
      const value = String(text);
      const id = createHash('sha256').update(value).digest('hex');
      artifacts.set(id, value);
      return { hash: id, size: Buffer.byteLength(value) };
    },
    view: async () => view(),
    request: async (kind: string, payload: unknown) => {
      if (kind !== 'user.toolResult') throw new Error('UNEXPECTED_REQUEST ' + kind);
      const input = payload as { requestId: string; receiptArtifactHash: string };
      const receipt = JSON.parse(artifacts.get(input.receiptArtifactHash)!);
      expect(receipt.requestId).toBe(input.requestId);
      // The real actor parses the receipt; a fake must not accept what it rejects.
      UserToolReceiptSchema.parse(receipt);
      settled.push(input.requestId);
      receipts.push({
        requestId: receipt.requestId,
        executorVersion: receipt.executorVersion,
        resultHash: receipt.resultArtifactHash,
      });
      return view();
    },
  } as unknown as KernelClient;
  return { client, settled, receipts, artifacts };
}

function fixture(index: number): { issued: UserToolNextResult; work: ReleasedToolWork } {
  const id = `request-${index}`;
  const call = {
    name: 'workspace.read' as const,
    arguments: { path: 'main.ts', offsetBytes: 0, maxBytes: 64 },
  };
  const request = {
    id,
    taskId: 'task',
    batchIndex: index,
    sourceTurnId: 'turn',
    sourceOperationId: 'operation',
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    snapshotId: 'snapshot',
    manifestHash: hash('manifest'),
    state: 'DISPATCHED',
    call,
    argsHash: hash(call),
    attemptId: `attempt-${index}`,
    workspaceId: 'workspace',
    revisionHash: hash('revision'),
    scannedBytesReserved: 1024,
    resultBytesReserved: 32768,
  } as unknown as UserToolRequest;
  const descriptor: ProjectToolDescriptor = {
    requestId: id,
    attemptId: request.attemptId!,
    argsHash: request.argsHash,
    summary: {
      id: 'snapshot',
      label: 'Fixture',
      manifestHash: request.manifestHash,
      createdAt: new Date(0).toISOString(),
      fileCount: 1,
      totalBytes: 32,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    },
    call,
    workspace: { id: 'workspace', revisionHash: hash('revision') },
  };
  return {
    issued: { view: view(), released: true, request, descriptor } as UserToolNextResult,
    work: {
      request,
      descriptor,
      family: 'workspace',
      result: {
        snapshotId: 'snapshot',
        manifestHash: request.manifestHash,
        workspaceId: 'workspace',
        revisionHash: hash('revision'),
        status: 'OK',
        truncated: false,
        nextCursor: null,
        nextOffsetBytes: null,
        sourceRefs: [],
        scannedBytes: 32,
        payload: { kind: 'read', path: 'main.ts', offsetBytes: 0, bytesRead: 32, text: 'x' },
      },
    },
  };
}

describe('released tool batch adapter', () => {
  it('keeps separate SQLite reservations and proofs for duplicate pages in a real project batch', async () => {
    const env = branchFixture();
    const calls = vi.spyOn(project, 'executeProjectRead');
    try {
      addBranchProject(env);
      env.start();
      const read = (offsetBytes: number) => ({
        name: 'project.read' as const,
        arguments: { path: 'facts.txt', offsetBytes, maxBytes: 8 },
      });
      env.settle(env.issue(), {
        ...proposal('tool'),
        tool: read(0),
        toolBatch: [read(8), read(0), read(8)],
      });
      const issued = Array.from({ length: 4 }, () => env.release());
      expect(issued.every((r) => r.released)).toBe(true);
      const port = {
        putArtifact: async (value: string) => env.artifacts.put(value),
        view: async (id: string) => env.engine.view(id),
        request: async (kind: string, data: unknown) => {
          expect(kind).toBe('user.toolResult');
          return env.engine.userToolResult(data);
        },
      } as unknown as KernelClient;
      await runReleasedToolBatch(port, env.directory, issued);
      expect(calls).toHaveBeenCalledTimes(2);
      const { toolRequests, toolBudget } = env.current();
      expect(toolRequests.map((r) => r.state)).toEqual(Array(4).fill('SUCCEEDED'));
      expect(new Set(toolRequests.map((r) => r.receiptArtifactHash)).size).toBe(4);
      expect(new Set(toolRequests.map((r) => r.resultArtifactHash)).size).toBe(2);
      expect(toolBudget).toMatchObject({
        callsAllocated: 4,
        resultBytesReserved: 0,
        scannedBytesReserved: 0,
      });
      expect(toolBudget.scannedBytesUsed).toBeGreaterThan(0);
      expect(env.issue().execution!.request.prompt).toContain('source-t');
    } finally {
      calls.mockRestore();
      env.close();
    }
  });

  it('performs one physical read per frozen page while settling each request and attempt', async () => {
    const fake = fakeClient();
    const issued = [0, 1, 2, 3].map((i) => fixture(i).issued);
    const result = WorkspaceToolResultSchema.parse(fixture(0).work.result);
    const execute = vi.spyOn(workspace, 'executeWorkspaceTool').mockReturnValue(result);
    try {
      await runReleasedToolBatch(fake.client, 'data', issued);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(fake.settled).toEqual(issued.map((i) => i.request!.id));
      expect(new Set(fake.receipts.map((r) => r.resultHash)).size).toBe(1);
      const receipts = [...fake.artifacts.values()]
        .map((t) => JSON.parse(t))
        .filter((r) => r.executorVersion);
      expect(receipts.map((r) => r.attemptId)).toEqual(issued.map((i) => i.request!.attemptId));
      await runReleasedToolBatch(fake.client, 'data', issued.slice(0, 2));
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {
      execute.mockRestore();
    }
  });

  it('never reuses a failed read or crosses a version or authorization boundary', async () => {
    const fake = fakeClient();
    const issued = [0, 1, 2, 3].map((i) => fixture(i).issued);
    issued[2]!.request!.authorizationVersion++;
    const rev = hash('other');
    (issued[3]!.descriptor as ProjectToolDescriptor).workspace!.revisionHash = rev;
    issued[3]!.request!.revisionHash = rev;
    const result = WorkspaceToolResultSchema.parse(fixture(0).work.result);
    const execute = vi
      .spyOn(workspace, 'executeWorkspaceTool')
      .mockImplementationOnce(() => {
        throw new Error('fault before valid data');
      })
      .mockImplementation((_, revisionHash) => ({ ...result, revisionHash }));
    try {
      await runReleasedToolBatch(fake.client, 'data', issued);
      expect(execute).toHaveBeenCalledTimes(4);
      expect(
        fake.receipts.map((r) => JSON.parse(fake.artifacts.get(r.resultHash)!).status),
      ).toEqual(['ERROR', 'OK', 'OK', 'OK']);
    } finally {
      execute.mockRestore();
    }
  });

  it('runs the lane and settles it in recorded order, not completion order', async () => {
    const fake = fakeClient();
    const completed: number[] = [];
    await runReleasedToolBatch(
      fake.client,
      'data',
      [0, 1, 2, 3].map((index) => fixture(index).issued),
      {
        toolWork: async (issued) => {
          const index = issued.request!.batchIndex ?? 0;
          await new Promise((resolve) => setTimeout(resolve, (4 - index) * 10));
          completed.push(index);
          return fixture(index).work;
        },
      },
    );
    expect(completed.sort()).toEqual([0, 1, 2, 3]);
    expect(fake.settled).toEqual(['request-0', 'request-1', 'request-2', 'request-3']);
    expect(new Set(fake.receipts.map((receipt) => receipt.executorVersion))).toEqual(
      new Set(['workspace-v1']),
    );
  });

  it('settles a failed call as an error observation and keeps its siblings', async () => {
    const fake = fakeClient();
    await runReleasedToolBatch(
      fake.client,
      'data',
      [0, 1, 2].map((index) => fixture(index).issued),
      {
        toolWork: async (issued) => {
          if (issued.request!.batchIndex === 1)
            throw Object.assign(new Error('mirror is inconsistent'), { code: 'WORKSPACE_ERROR' });
          return fixture(issued.request!.batchIndex!).work;
        },
      },
    );
    expect(fake.settled).toEqual(['request-0', 'request-1', 'request-2']);
    const failed = JSON.parse(
      fake.artifacts.get(
        fake.receipts.find((receipt) => receipt.requestId === 'request-1')!.resultHash,
      )!,
    );
    expect(failed.status).toBe('ERROR');
    expect(failed.payload.code).toBe('WORKSPACE_ERROR');
    // The reservation is accounted, never silently returned.
    expect(failed.scannedBytes).toBe(1024);
    const ok = JSON.parse(
      fake.artifacts.get(
        fake.receipts.find((receipt) => receipt.requestId === 'request-2')!.resultHash,
      )!,
    );
    expect(ok.status).toBe('OK');
  });

  it('refuses an empty batch instead of pretending to have released work', async () => {
    const fake = fakeClient();
    await expect(runReleasedToolBatch(fake.client, 'data', [])).rejects.toThrow(
      'A tool batch needs at least one released call',
    );
  });

  it('records cancellation in order even when the underlying read ignores its signal', async () => {
    const fake = fakeClient();
    const controller = new AbortController();
    const started: number[] = [];
    await runReleasedToolBatch(fake.client, 'data', [fixture(0).issued, fixture(1).issued], {
      signal: controller.signal,
      toolWork: async (issued) => {
        started.push(issued.request!.batchIndex!);
        if (started.length === 2) controller.abort();
        return new Promise<ReleasedToolWork>(() => {});
      },
    });
    expect(started).toEqual([0, 1]);
    expect(fake.settled).toEqual(['request-0', 'request-1']);
    for (const receipt of fake.receipts) {
      expect(JSON.parse(fake.artifacts.get(receipt.resultHash)!)).toMatchObject({
        status: 'ERROR',
        payload: { code: 'TOOL_CANCELLED' },
      });
    }
  });
});
