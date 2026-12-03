import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson, type Task, type Operation } from '../packages/contracts/src/index.js';
import { ObjectToolCallSchema } from '../packages/contracts/src/objects.js';
import { ResearchToolCallSchema } from '../packages/contracts/src/research.js';
import type { ResearchBinding } from '../packages/contracts/src/research-tool.js';
import {
  ToolCapabilityManifestSchema,
  type UserToolRequest,
  type UserToolBudget,
  type UserTaskState,
  type UserTurnRecord,
} from '../packages/contracts/src/user-task.js';
import {
  WorkspaceLogToolResultSchema,
  type ExecutionJob,
} from '../packages/contracts/src/user-execution.js';
import { branchFixture } from './helpers/backend-branches.js';
import { ObjectAuthority } from '../packages/kernel/src/object-state.js';
import { ProcedureAuthority } from '../packages/kernel/src/procedure-state.js';
import { ContextInspectionAuthority } from '../packages/kernel/src/context-inspection.js';
import { ToolSurfaceAuthority } from '../packages/kernel/src/tool-surface.js';
import { ExecutionAuthority } from '../packages/kernel/src/execution-state.js';
import {
  ObjectToolAuthority,
  type ObjectToolHost,
} from '../packages/kernel/src/object-tool-lifecycle.js';
import {
  ResearchToolAuthority,
  type ResearchToolHost,
} from '../packages/kernel/src/research-tool-lifecycle.js';
import { ProgramToolAuthority } from '../packages/kernel/src/program-tool-lifecycle.js';
import { ProgramBrokerPolicySchema } from '../packages/contracts/src/program-broker.js';
import {
  LocalToolSettlement,
  readWorkspaceLogSource,
} from '../packages/kernel/src/local-tool-support.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) f.close();
});
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
function setup() {
  const f = branchFixture();
  fixtures.push(f);
  const task = () => f.store.getRecord<Task>('task', f.taskId)!;
  const state = (id: string) => f.store.getRecord<UserTaskState>('user-state', id)!;
  const budget = (id: string): UserToolBudget =>
    f.store.getRecord<UserToolBudget>('user-tool-budget', id) ?? {
      callsAllocated: 0,
      resultBytesUsed: 0,
      resultBytesReserved: 0,
      scannedBytesUsed: 0,
      scannedBytesReserved: 0,
    };
  const save = (value: Task, type: string, detail: unknown) => {
    value.revision++;
    f.store.putRecord('task', value.id, value);
    f.store.appendEvent({ taskId: value.id, type, payload: detail });
  };
  const objects = new ObjectAuthority(f.store, f.artifacts),
    procedures = new ProcedureAuthority(f.store, f.artifacts);
  const inspection = new ContextInspectionAuthority(f.store, f.artifacts),
    surface = new ToolSurfaceAuthority(f.store, f.artifacts),
    executions = new ExecutionAuthority(f.store, f.artifacts);
  const current = vi.fn(() => true);
  const run = (id: string) => f.engine.userGet({ taskId: f.taskId })!.run!;
  const host: ObjectToolHost = {
    view: (id) => f.engine.view(id),
    current,
    budget,
    turns: () => [],
    run,
    workspace: () => null,
    workspaceRevision: () => {
      throw new Error('unexpected workspace');
    },
    objects: () => objects,
    compileProcedure: procedures.compile.bind(procedures),
    readProcedure: procedures.read.bind(procedures),
    inspectContext: inspection.inspect.bind(inspection),
    expandTools: surface.expand.bind(surface),
    executionGrant: executions.grant.bind(executions),
    createExecution: executions.create.bind(executions),
    rootEffect: () => ({ status: 'ALLOW', bypassed: true }),
    pauseForApproval: () => {},
    markReleased: () => {},
    save,
  };
  const authority = new ObjectToolAuthority(f.store, f.artifacts, host);
  const capability = (
    allowed: ReturnType<typeof ToolCapabilityManifestSchema.parse>['allowedTools'],
    research?: ResearchBinding,
  ) =>
    ToolCapabilityManifestSchema.parse({
      version: 1,
      policyVersion: 'user-tools-v2',
      taskId: f.taskId,
      turnId: 'source-turn',
      inputVersion: task().inputVersion,
      contractVersion: task().contractVersion,
      authorizationVersion: task().authorizationVersion,
      snapshotId: null,
      manifestHash: null,
      allowedTools: allowed,
      ...(research ? { research } : {}),
      schemaHash: '0'.repeat(64),
      remainingCalls: 100,
      remainingResultBytes: 1000000,
      remainingScannedBytes: 10000000,
    });
  const request = (
    call: UserToolRequest['call'],
    allowed: ReturnType<typeof ToolCapabilityManifestSchema.parse>['allowedTools'] = [call.name],
  ): UserToolRequest => {
    const value: UserToolRequest = {
      id: randomUUID(),
      taskId: f.taskId,
      sourceTurnId: 'source-turn',
      sourceOperationId: 'source-operation',
      sourceProposalHash: '0'.repeat(64),
      inputVersion: task().inputVersion,
      contractVersion: task().contractVersion,
      authorizationVersion: task().authorizationVersion,
      snapshotId: 'local',
      manifestHash: '0'.repeat(64),
      capabilityManifestHash: f.artifacts.put(canonicalJson(capability(allowed))).hash,
      call,
      argsHash: hash(call),
      state: 'QUEUED',
      reason: null,
      attemptId: null,
      attempt: 0,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
      resultArtifactHash: null,
      receiptArtifactHash: null,
      resultStatus: null,
      consumedByTurn: null,
    };
    f.store.putRecord('user-tool-request', value.id, value);
    return value;
  };
  const snapshot = () => ({
    requests: f.store.listRecords('user-tool-request'),
    budgets: f.store.listRecords('user-tool-budget'),
    events: f.store.events(),
    task: task(),
    runs: f.store.listRecords('user-run'),
  });
  return {
    ...f,
    task,
    state,
    budget,
    save,
    objects,
    host,
    authority,
    capability,
    request,
    snapshot,
    current,
  };
}

describe('actor-local object family', () => {
  it('publishes an exact source-scoped result and receipt with the original budget order', () => {
    const f = setup(),
      original = f.artifacts.put('exact source bytes');
    const ref = f.objects.index(f.task(), null, 'source', original.hash, 'dataset', 'source.txt');
    const request = f.request(
      ObjectToolCallSchema.parse({
        name: 'objects.read',
        arguments: { objectId: ref.id, version: ref.version, maxBytes: 128 },
      }),
    );
    const released = f.store.transaction(() => f.authority.release(f.task(), request, false));
    expect(released).toMatchObject({
      released: true,
      descriptor: null,
      request: { id: request.id, state: 'SUCCEEDED', attempt: 1 },
    });
    const result = JSON.parse(f.artifacts.read(request.resultArtifactHash!).toString('utf8'));
    expect(result.payload.text).toBe('exact source bytes');
    expect(JSON.parse(f.artifacts.read(request.receiptArtifactHash!).toString('utf8'))).toEqual({
      version: 1,
      executorVersion: 'runtime-objects-v1',
      requestId: request.id,
      attemptId: request.attemptId,
      argsHash: request.argsHash,
      resultArtifactHash: request.resultArtifactHash,
    });
    expect(f.budget(f.taskId)).toMatchObject({
      callsAllocated: 1,
      scannedBytesUsed: original.size,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
    });
    expect(f.store.events().at(-1)!.type).toBe('ObjectToolSettled');
  });
  it('keeps a sibling object hidden when the same valid request is scoped to another worker', () => {
    const f = setup(),
      body = f.artifacts.put('foreign bytes');
    const ref = f.objects.index(f.task(), null, 'source', body.hash, 'dataset', 'source.txt');
    const request = f.request(
      ObjectToolCallSchema.parse({
        name: 'objects.read',
        arguments: { objectId: ref.id, version: ref.version },
      }),
    );
    f.store.putRecord('cluster-tool-scope', request.id, { scopeId: 'other-worker' });
    f.store.transaction(() => f.authority.release(f.task(), request, false));
    expect(request.state).toBe('FAILED');
    expect(
      JSON.parse(f.artifacts.read(request.resultArtifactHash!).toString('utf8')),
    ).toMatchObject({ status: 'INVALID_REQUEST', payload: { code: 'OBJECT_ACCESS_DENIED' } });
  });
  it('rejects absent frozen grants and performs no work for stale or recovery calls', () => {
    const f = setup(),
      call = ObjectToolCallSchema.parse({ name: 'objects.list', arguments: { limit: 1 } });
    const denied = f.request(call, []),
      before = f.snapshot();
    expect(() => f.store.transaction(() => f.authority.release(f.task(), denied, false))).toThrow(
      expect.objectContaining({ code: 'TOOL_POLICY_DENIED' }),
    );
    expect(f.snapshot()).toEqual(before);
    const request = f.request(call),
      read = vi.spyOn(f.objects, 'list');
    f.current.mockReturnValue(false);
    expect(f.authority.release(f.task(), request, false).released).toBe(false);
    f.current.mockReturnValue(true);
    expect(f.authority.release(f.task(), request, true).released).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(request.attempt).toBe(0);
  });
  it.each(['record', 'event'] as const)(
    'rolls back object request, receipt pointers, budget and task on %s failure, then retries original request',
    (phase) => {
      const f = setup(),
        request = f.request(
          ObjectToolCallSchema.parse({ name: 'objects.list', arguments: { limit: 1 } }),
        ),
        before = f.snapshot();
      const write = f.store.putRecord.bind(f.store),
        event = f.store.appendEvent.bind(f.store);
      const failure =
        phase === 'record'
          ? vi.spyOn(f.store, 'putRecord').mockImplementation((kind, id, value) => {
              if (kind === 'user-tool-budget') throw new Error('local fault');
              write(kind, id, value);
            })
          : vi.spyOn(f.store, 'appendEvent').mockImplementation((input) => {
              if (input.type === 'ObjectToolSettled') throw new Error('local fault');
              return event(input);
            });
      expect(() =>
        f.store.transaction(() => f.authority.release(f.task(), request, false)),
      ).toThrow('local fault');
      expect(f.snapshot()).toEqual(before);
      failure.mockRestore();
      const retry = f.store.getRecord<UserToolRequest>('user-tool-request', request.id)!;
      f.store.transaction(() => f.authority.release(f.task(), retry, false));
      expect(retry).toMatchObject({ id: request.id, state: 'SUCCEEDED', attempt: 1 });
      expect(f.budget(f.taskId).callsAllocated).toBe(1);
    },
  );
});

function researchFixture() {
  const f = setup(),
    call = ResearchToolCallSchema.parse({
      name: 'research.read',
      arguments: { section: 'summary', offset: 0, limit: 4 },
    });
  const binding = { policyRevision: 1, policyArtifactHash: '1'.repeat(64) };
  const request = f.request(call);
  request.research = binding;
  request.sourceProposalHash = f.artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'tool',
      message: 'Read the root dossier',
      frontier: { summary: 'Read', nextSteps: [], unresolved: [] },
      tool: call,
    }),
  ).hash;
  request.capabilityManifestHash = f.artifacts.put(
    canonicalJson(f.capability(['research.read'], binding)),
  ).hash;
  f.store.putRecord('user-tool-request', request.id, request);
  const source: UserTurnRecord = {
    id: request.sourceTurnId,
    taskId: f.taskId,
    runId: 'run',
    ordinal: 1,
    turnKey: 'source',
    inputVersion: f.task().inputVersion,
    contractVersion: f.task().contractVersion,
    operationId: request.sourceOperationId,
    status: 'SETTLED',
    contextArtifactHash: '0'.repeat(64),
    requestArtifactHash: '0'.repeat(64),
    responseArtifactHash: request.sourceProposalHash,
    proposalKind: 'tool',
  };
  const operation: Operation = {
    id: source.operationId,
    taskId: f.taskId,
    attemptId: 'source-attempt',
    ownerEpoch: f.task().ownerEpoch,
    authorizationVersion: f.task().authorizationVersion,
    inputVersion: f.task().inputVersion,
    contractVersion: f.task().contractVersion,
    capability: 'model.generate',
    resourceKey: 'source',
    reserve: 0,
    actualCost: 0,
    status: 'SUCCEEDED',
    effectOutcome: 'SUCCEEDED',
    arguments: {},
    replayPolicy: 'NEVER',
    artifactHash: request.sourceProposalHash,
  };
  f.store.putRecord('user-turn', source.id, source);
  f.store.putRecord('operation', operation.id, operation);
  const read = vi.fn(() => ({
    taskId: f.taskId,
    dossier: null,
    section: 'summary',
    items: [],
    total: 0,
    nextOffset: null,
    freshness: 'NONE',
    assurance: 'research-records-not-scientific-verification',
  }));
  const absent = () => {
    throw new Error('unexpected research mutation');
  };
  const host: ResearchToolHost = {
    task: () => f.task(),
    view: (id) => f.engine.view(id),
    binding: () => binding,
    operation: () => f.store.getRecord<Operation>('operation', operation.id)!,
    isClusterOperation: () => false,
    budget: f.budget,
    state: f.state,
    run: f.host.run,
    save: f.save,
    abandonReservation: () => {},
    stopRun: () => {},
    research: () => ({ read, propose: absent, patch: absent, check: absent }),
    resetResolver: () => {},
    usage: () => undefined,
    knowledgeBindings: () => [],
    loadKnowledge: () => ({ documents: [] }),
  };
  const authority = new ResearchToolAuthority(f.store, f.artifacts, host);
  return {
    ...f,
    call,
    binding,
    request,
    source,
    operation,
    read,
    researchHost: host,
    research: authority,
  };
}
describe('actor-local research family', () => {
  it('settles root reads synchronously without releasing an external descriptor', () => {
    const f = researchFixture();
    const result = f.store.transaction(() => f.research.release(f.task(), f.request, false));
    expect(result).toMatchObject({
      released: false,
      descriptor: null,
      request: { state: 'SUCCEEDED', attempt: 1 },
    });
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.budget(f.taskId)).toMatchObject({
      callsAllocated: 1,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
    });
    expect(
      JSON.parse(f.artifacts.read(f.request.receiptArtifactHash!).toString('utf8')),
    ).toMatchObject({
      executorVersion: 'research-local-v1',
      requestId: f.request.id,
      research: f.binding,
    });
  });
  it.each(['worker', 'source', 'proposal'] as const)(
    'rejects %s provenance before allocating a local attempt',
    (fault) => {
      const f = researchFixture();
      if (fault === 'worker') f.researchHost.isClusterOperation = () => true;
      if (fault === 'source')
        f.store.putRecord('user-turn', f.source.id, { ...f.source, status: 'DISPATCHED' });
      if (fault === 'proposal') f.request.argsHash = 'f'.repeat(64);
      const before = f.snapshot();
      expect(() =>
        f.store.transaction(() => f.research.release(f.task(), f.request, false)),
      ).toThrow(
        expect.objectContaining({
          code: fault === 'worker' ? 'TOOL_POLICY_DENIED' : 'RESEARCH_PROPOSAL_MISMATCH',
        }),
      );
      expect(f.snapshot()).toEqual(before);
      expect(f.read).not.toHaveBeenCalled();
    },
  );
  it('rolls local research budget and receipt pointers back when its final event fails', () => {
    const f = researchFixture(),
      before = f.snapshot(),
      append = f.store.appendEvent.bind(f.store);
    vi.spyOn(f.store, 'appendEvent').mockImplementation((input) => {
      if (input.type === 'UserResearchToolSettled') throw new Error('research event fault');
      return append(input);
    });
    expect(() => f.store.transaction(() => f.research.release(f.task(), f.request, false))).toThrow(
      'research event fault',
    );
    expect(f.snapshot()).toEqual(before);
  });
});

describe('program-local operation identity', () => {
  it('limits an explicit binding and keeps owner-only state across jobs with atomic quotas', () => {
    const f = setup();
    const policy = ProgramBrokerPolicySchema.parse({
      bindings: ['program.state.get', 'program.state.put'],
      stateNamespace: 'checkpoint',
      maxRequests: 3,
      maxResponseBytes: 512,
      deadlineMs: 5_000,
    });
    f.store.putRecord('user-run', 'run', {
      id: 'run',
      taskId: f.taskId,
      state: 'ACTIVE',
      reason: null,
      maxSteps: 3,
      stepsAllocated: 0,
    });
    f.store.putRecord('user-state', f.taskId, { ...f.state(f.taskId), runId: 'run' });
    const create = (id: string) => {
      const parent = f.request({
        name: 'workspace.run',
        arguments: {
          expectedRevisionHash: '0'.repeat(64),
          argv: ['node', 'test.mjs'],
          timeoutMs: 20_000,
          programBroker: policy,
        },
      });
      return {
        id,
        taskId: f.taskId,
        toolRequestId: parent.id,
        workspaceRevisionHash: '0'.repeat(64),
        timeoutMs: 20_000,
        deadlineAt: new Date(Date.now() + 20_000).toISOString(),
        descriptor: { request: { programBroker: policy } },
        startReleased: true,
        state: 'RUNNING',
        stopRequested: false,
      } as ExecutionJob;
    };
    const first = create('first-program');
    const second = create('second-program');
    const broker = new ProgramToolAuthority(f.store, f.artifacts, {
      write: (action) => f.store.transaction(action),
      task: f.task,
      state: f.state,
      run: () => f.store.getRecord('user-run', 'run')!,
      current: f.current,
      job: (_, id) => (id === first.id ? first : second),
      capability: () => f.capability(['objects.list']),
      objectGet: f.objects.get.bind(f.objects),
      releaseObject: (task, request, recover) => f.authority.release(task, request, recover),
      scopeResult: () => {},
    });
    const ask = (programJobId: string, localRequestId: string, toolId: string, args: unknown) =>
      broker.tool({
        taskId: f.taskId,
        request: { programJobId, localRequestId, toolId, toolVersion: 1, args, dependencies: [] },
      });
    const saved = ask(first.id, 'save', 'program.state.put', {
      key: 'cursor',
      expectedRevision: null,
      value: 7,
    });
    expect(saved).toMatchObject({
      status: 'SETTLED',
      executor: 'program-state',
      result: { entry: { revision: 1, value: 7 } },
    });
    expect(
      ask(first.id, 'save', 'program.state.put', {
        key: 'cursor',
        expectedRevision: null,
        value: 7,
      }),
    ).toEqual(saved);
    expect(ask(first.id, 'outside', 'objects.list', { limit: 1 })).toMatchObject({
      reason: 'BROKER_BINDING_DENIED',
    });
    expect(
      ask(first.id, 'stale', 'program.state.put', {
        key: 'cursor',
        expectedRevision: null,
        value: 9,
      }),
    ).toMatchObject({ reason: 'BROKER_STATE_CONFLICT' });
    expect(ask(first.id, 'quota', 'program.state.get', { key: 'cursor' })).toMatchObject({
      reason: 'BROKER_REQUEST_LIMIT',
    });
    expect(ask(second.id, 'read', 'program.state.get', { key: 'cursor' })).toMatchObject({
      result: { entry: { revision: 1, value: 7 } },
    });
    expect(
      ask(second.id, 'rollback', 'program.state.put', {
        key: 'cursor',
        expectedRevision: 1,
        value: 'x'.repeat(550),
      }),
    ).toMatchObject({ reason: 'BROKER_RESPONSE_LIMIT' });
    expect(ask(second.id, 'verify', 'program.state.get', { key: 'cursor' })).toMatchObject({
      result: { entry: { revision: 1, value: 7 } },
    });
    second.deadlineAt = new Date(Date.now() + 10_000).toISOString();
    expect(broker.active({ taskId: f.taskId, jobId: second.id })).toBe(false);
  });

  it('replays the original broker result without another tool allocation and rejects conflicting input', () => {
    const f = setup(),
      parent = f.request({
        name: 'workspace.run',
        arguments: {
          expectedRevisionHash: '0'.repeat(64),
          argv: ['node', 'test.mjs'],
          timeoutMs: 1000,
          programBroker: true,
        },
      });
    f.store.putRecord('user-run', 'run', {
      id: 'run',
      taskId: f.taskId,
      state: 'ACTIVE',
      reason: null,
      maxSteps: 2,
      stepsAllocated: 0,
    });
    f.store.putRecord('user-state', f.taskId, { ...f.state(f.taskId), runId: 'run' });
    const job = {
      id: 'program-job',
      taskId: f.taskId,
      toolRequestId: parent.id,
      descriptor: { request: { programBroker: true } },
      startReleased: true,
      state: 'RUNNING',
      stopRequested: false,
    } as ExecutionJob;
    const broker = new ProgramToolAuthority(f.store, f.artifacts, {
      write: (action) => f.store.transaction(action),
      task: () => f.task(),
      state: f.state,
      run: () => f.store.getRecord('user-run', 'run')!,
      current: f.current,
      job: () => job,
      capability: () => f.capability(['objects.list']),
      objectGet: f.objects.get.bind(f.objects),
      releaseObject: (task, request, recover) => f.authority.release(task, request, recover),
      scopeResult: () => {
        throw new Error('unexpected worker publication');
      },
    });
    const request = {
      programJobId: job.id,
      localRequestId: 'once',
      toolId: 'objects.list',
      toolVersion: 1,
      args: { limit: 1 },
      dependencies: [],
    };
    const first = broker.tool({ taskId: f.taskId, request });
    expect(first.status).toBe('SETTLED');
    expect(broker.tool({ taskId: f.taskId, request })).toEqual(first);
    expect(f.budget(f.taskId).callsAllocated).toBe(1);
    expect(
      broker.tool({ taskId: f.taskId, request: { ...request, args: { limit: 2 } } }),
    ).toMatchObject({ status: 'REJECTED', reason: 'BROKER_REQUEST_CONFLICT' });
    expect(f.budget(f.taskId).callsAllocated).toBe(1);
    f.store.putRecord('user-run', 'run', {
      ...f.store.getRecord('user-run', 'run')!,
      state: 'PAUSED',
    });
    expect(
      broker.tool({ taskId: f.taskId, request: { ...request, localRequestId: 'late' } }),
    ).toMatchObject({ reason: 'BROKER_ADMISSION_CLOSED' });
  });
});

function localSettlementFixture() {
  const f = setup(),
    request = f.request({
      name: 'workspace.log',
      arguments: { jobId: 'old-job', stream: 'stdout', offsetBytes: 0, maxBytes: 100 },
    });
  request.workspaceId = 'work';
  request.revisionHash = '0'.repeat(64);
  request.state = 'DISPATCHED';
  request.attemptId = 'same-attempt';
  request.attempt = 1;
  request.resultBytesReserved = 2048;
  request.scannedBytesReserved = 100;
  f.store.putRecord('user-tool-request', request.id, request);
  f.store.putRecord('user-tool-budget', f.taskId, {
    ...f.budget(f.taskId),
    callsAllocated: 1,
    resultBytesReserved: 2048,
    scannedBytesReserved: 100,
  });
  f.store.putRecord('user-run', 'run', {
    id: 'run',
    taskId: f.taskId,
    state: 'ACTIVE',
    reason: null,
    maxSteps: 1,
    stepsAllocated: 1,
  });
  f.store.putRecord('user-state', f.taskId, { ...f.state(f.taskId), runId: 'run' });
  const host = {
    budget: f.budget,
    state: f.state,
    run: () => f.store.getRecord('user-run', 'run')!,
    save: f.save,
  };
  const settle = new LocalToolSettlement(f.store, f.artifacts, host);
  const result = WorkspaceLogToolResultSchema.parse({
    snapshotId: 'local',
    manifestHash: '0'.repeat(64),
    workspaceId: 'work',
    revisionHash: '0'.repeat(64),
    status: 'NOT_FOUND',
    truncated: false,
    nextCursor: null,
    nextOffsetBytes: null,
    sourceRefs: [],
    scannedBytes: 0,
    payload: { kind: 'error', code: 'LOG_NOT_AVAILABLE', message: 'No authorized log exists.' },
  });
  return { ...f, request, settle, result };
}
describe('local settlement and workspace log disclosure', () => {
  it('keeps the original local attempt identity and closes its bounded run after settlement', () => {
    const f = localSettlementFixture();
    f.store.transaction(() => f.settle.settle(f.task(), f.request, f.result));
    expect(f.request).toMatchObject({
      attemptId: 'same-attempt',
      attempt: 1,
      state: 'FAILED',
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
    });
    expect(f.store.getRecord('user-run', 'run')).toMatchObject({
      state: 'STOPPED',
      reason: 'STEP_LIMIT',
    });
    expect(f.budget(f.taskId)).toMatchObject({
      callsAllocated: 1,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
    });
    expect(
      JSON.parse(f.artifacts.read(f.request.receiptArtifactHash!).toString('utf8')),
    ).toMatchObject({
      executorVersion: 'workspace-local-v1',
      requestId: f.request.id,
      attemptId: 'same-attempt',
    });
  });
  it('rolls back local budget, result pointers, run and task after final-event failure and retries the same attempt', () => {
    const f = localSettlementFixture(),
      before = f.snapshot(),
      append = f.store.appendEvent.bind(f.store);
    const failure = vi.spyOn(f.store, 'appendEvent').mockImplementation((input) => {
      if (input.type === 'UserLocalToolSettled') throw new Error('local event fault');
      return append(input);
    });
    expect(() => f.store.transaction(() => f.settle.settle(f.task(), f.request, f.result))).toThrow(
      'local event fault',
    );
    expect(f.snapshot()).toEqual(before);
    failure.mockRestore();
    const retry = f.store.getRecord<UserToolRequest>('user-tool-request', f.request.id)!;
    f.store.transaction(() => f.settle.settle(f.task(), retry, f.result));
    expect(retry.attemptId).toBe('same-attempt');
    expect(f.budget(f.taskId).callsAllocated).toBe(1);
  });
  it('withholds oversized local evidence without committing budget or receipt pointers', () => {
    const f = localSettlementFixture();
    f.request.resultBytesReserved = 1;
    const before = f.snapshot();
    expect(() => f.store.transaction(() => f.settle.settle(f.task(), f.request, f.result))).toThrow(
      expect.objectContaining({ code: 'INVALID_LOCAL_TOOL_RESULT' }),
    );
    expect(f.snapshot()).toEqual(before);
  });
  it('requires a current log grant and exact task/workspace/version before disclosing a cleaned job', () => {
    const f = localSettlementFixture(),
      task = {
        ...f.task(),
        allowedCapabilities: [...f.task().allowedCapabilities, 'workspace.log'],
      };
    const workspace = {
      id: 'work',
      taskId: f.taskId,
      baseSnapshotId: 'source',
      baseManifestHash: '0'.repeat(64),
      revisionHash: '0'.repeat(64),
      initialRevisionHash: '0'.repeat(64),
      sequence: 0,
      state: 'ACTIVE' as const,
      authorizationVersion: task.authorizationVersion,
      writtenBytesUsed: 0,
      writtenBytesReserved: 0,
      review: null,
    };
    const job = {
      id: 'old-job',
      taskId: f.taskId,
      workspaceId: 'work',
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      authorizationVersion: task.authorizationVersion,
      state: 'CLEANED',
      output: { stdoutBytes: 3 },
    } as ExecutionJob;
    f.store.putRecord('execution-job', job.id, job);
    const host = {
      executionGrant: () => ({
        state: 'ACTIVE' as const,
        authorizationVersion: task.authorizationVersion,
      }),
      workspace: () => workspace,
    };
    expect(readWorkspaceLogSource(f.store, host, task, f.request)?.id).toBe(job.id);
    expect(
      readWorkspaceLogSource(
        f.store,
        host,
        { ...task, authorizationVersion: task.authorizationVersion + 1 },
        f.request,
      ),
    ).toBeNull();
    f.store.putRecord('execution-job', job.id, { ...job, inputVersion: task.inputVersion - 1 });
    expect(readWorkspaceLogSource(f.store, host, task, f.request)).toBeNull();
  });
  it.each(['WAIT', 'DENY'] as const)(
    'preserves the %s decision before object-transform execution',
    (decision) => {
      const f = setup(),
        call = ObjectToolCallSchema.parse({
          name: 'objects.transform',
          arguments: {
            language: 'node',
            code: 'write result',
            inputs: [{ inputId: 'one', objectId: 'source', version: '0'.repeat(64) }],
            expectedItemIds: ['one'],
            timeoutMs: 1000,
          },
        });
      const request = f.request(call),
        task = f.task();
      f.host.turns = () => [{ id: 'source-turn', runId: 'run' } as UserTurnRecord];
      f.host.run = () => ({
        id: 'run',
        taskId: f.taskId,
        state: 'ACTIVE',
        reason: null,
        maxSteps: 2,
        stepsAllocated: 1,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        runtimeOwnerEpoch: 1,
      });
      f.host.workspace = () => ({
        id: 'work',
        taskId: f.taskId,
        baseSnapshotId: 'source',
        baseManifestHash: '0'.repeat(64),
        revisionHash: '0'.repeat(64),
        initialRevisionHash: '0'.repeat(64),
        sequence: 0,
        state: 'ACTIVE',
        authorizationVersion: task.authorizationVersion,
        writtenBytesUsed: 0,
        writtenBytesReserved: 0,
        review: null,
      });
      f.host.rootEffect = () =>
        decision === 'WAIT'
          ? { status: 'WAIT', approvalId: 'approval' }
          : { status: 'DENY', code: 'SANDBOX_DENIED' };
      const paused = vi.fn();
      f.host.pauseForApproval = paused;
      const execute = vi.spyOn(f.host, 'createExecution');
      const result = f.store.transaction(() => f.authority.release(task, request, false));
      expect(execute).not.toHaveBeenCalled();
      if (decision === 'WAIT') {
        expect(result.released).toBe(false);
        expect(request.attempt).toBe(0);
        expect(f.budget(f.taskId).callsAllocated).toBe(0);
        expect(paused).toHaveBeenCalledTimes(1);
      } else {
        expect(request.state).toBe('FAILED');
        expect(request.attempt).toBe(1);
        expect(
          JSON.parse(f.artifacts.read(request.resultArtifactHash!).toString('utf8')),
        ).toMatchObject({ payload: { code: 'SANDBOX_DENIED' } });
      }
    },
  );
});
