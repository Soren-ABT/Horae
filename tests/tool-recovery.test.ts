import { describe, expect, it } from 'vitest';
import {
  failedTextTool,
  planToolRecovery,
  previousToolRecovery,
} from '../packages/kernel/src/tool-recovery.js';
import type { ModelResultFacts } from '../packages/kernel/src/user-result-types.js';
import type { UserMessageRecord } from '../packages/contracts/src/user-task.js';

type Inputs = Parameters<typeof planToolRecovery>;
const message = '我先检查用户指定的文件内容。';
const request = JSON.stringify({
  version: 1,
  kind: 'tool',
  message,
  toolCall: {
    name: 'workspace.edit',
    arguments: {
      expectedRevisionHash: 'a'.repeat(64),
      edits: [
        {
          path: '综述.tex',
          op: 'create',
          expectedHash: null,
          content: '\\documentclass{ctexart}...',
        },
      ],
    },
  },
  frontier: { summary: '', nextSteps: [], unresolved: [] },
});
const interrupted = request.slice(0, request.indexOf('...'));
const ambiguous = message.replace('我先', '我会先') + '\n\n' + request;
const emptyTool = {
  version: 1,
  kind: 'tool',
  message,
  frontier: { summary: 'Never an instruction', nextSteps: [], unresolved: [] },
};

function fixture(protocol = false) {
  const facts = {
    taskId: 'task',
    terminal: true,
    reason: protocol ? 'complete' : 'truncated',
    hasErrors: false,
    billing: { status: 'UNPRICED' },
    responseArtifactHash: 'hash',
  } as unknown as ModelResultFacts;
  const task = {
    id: 'task',
    status: 'RUNNING',
    inputVersion: 2,
    contractVersion: 3,
    ownerEpoch: 1,
    authorizationVersion: 4,
    budgetLimit: 50,
    spent: 10,
    allowedCapabilities: ['workspace.edit'],
  };
  const turn = {
    id: 'turn',
    taskId: 'task',
    runId: 'r',
    operationId: 'op',
    ordinal: 2,
    status: 'SETTLED',
    inputVersion: 2,
    contractVersion: 3,
    proposalKind: null,
  };
  const run = {
    id: 'r',
    taskId: task.id,
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    state: 'ACTIVE',
    stepsAllocated: 2,
    maxSteps: 4,
  };
  const text = protocol ? ambiguous : interrupted;
  const ctx = {
    task,
    turn,
    run,
    facts,
    responseText: text,
    toolProtocolError: protocol,
  } as Inputs[2];
  const prompt = JSON.stringify({
    availableToolCallSchema: { oneOf: [{ properties: { name: { const: 'workspace.edit' } } }] },
  });
  const model = {
    operationId: turn.operationId,
    taskId: task.id,
    turnId: turn.id,
    request: { prompt, native: undefined as unknown },
  };
  const op = {
    id: turn.operationId,
    taskId: task.id,
    status: protocol ? 'SUCCEEDED' : 'FAILED',
    authorizationVersion: 4,
    ownerEpoch: 1,
    inputVersion: 2,
    contractVersion: 3,
    reserve: 10,
  };
  const store = {
    getRecord: (kind: string) =>
      kind === 'model-result' ? facts : kind === 'operation' ? op : model,
  } as Inputs[0];
  const prior = { ...turn, id: 'prior', ordinal: 1, runId: 'previous', operationId: 'first' };
  const workspace = { state: 'ACTIVE' };
  const host = {
    op: () => op,
    costBoundViolated: () => false,
    workspace: () => workspace,
    userTurns: () => [prior, turn],
  } as unknown as Inputs[1];
  const last = {
    role: 'assistant',
    kind: 'invalid',
    ...turn,
    turnId: turn.id,
  } as unknown as UserMessageRecord;
  const resume = () =>
    previousToolRecovery(store, { read: () => Buffer.from(ctx.responseText) }, ctx.task, last);
  const plan = () => planToolRecovery(store, host, ctx);
  return { plan, resume, ctx, model, op, prior, workspace, host, last };
}

describe('a failed text tool can ask for a fresh proposal', () => {
  it('asks for a new call after a mismatched edit delimiter, without using either argument', () => {
    const { ctx, plan, resume, prior } = fixture(true);
    const damaged =
      '{"version":1,"kind":"tool","message":"Writing.","tool":{"name":"workspace.edit","arguments":{"edits":[{"path":"a.txt","content":"one"},{"path":"b.txt","content":"two"]}},{"nextSteps":[],"unresolved":[]}';
    ctx.responseText = damaged;
    expect(plan()).toBe('protocol');
    expect(resume()).toBe('protocol');
    for (const text of [
      'Example\n' + damaged,
      damaged.replace('"tool"', '"candidate"'),
      JSON.stringify({ note: damaged }),
    ]) {
      expect(failedTextTool(ctx.facts, text)).toBeUndefined();
    }
    prior.runId = ctx.run.id;
    expect(plan()).toBeUndefined();
  });
  it('recognizes a complete empty tool shell but never guesses a call from near misses', () => {
    const { plan, resume, ctx, prior } = fixture(true);
    const shell = JSON.stringify(emptyTool);
    ctx.responseText = shell;
    expect(plan()).toBe('protocol');
    expect(resume()).toBe('protocol');
    for (const bad of [
      { message: '' },
      { frontier: {} },
      { version: 2 },
      { kind: 'candidate' },
      { tool: null },
      { toolCall: {} },
      { toolBatch: [] },
      { arguments: { path: 'untrusted.txt' } },
      { coordination: {} },
    ])
      expect(failedTextTool(ctx.facts, JSON.stringify({ ...emptyTool, ...bad }))).toBeUndefined();
    for (const text of [
      shell.slice(0, -1),
      shell.replace('{', '{"version":1,'),
      'Example\n' + shell,
      ['~~~json', shell, '~~~'].join('\n'),
      ['\x60\x60\x60json', shell, '\x60\x60\x60'].join('\n'),
      JSON.stringify({ example: emptyTool }),
      JSON.stringify([emptyTool]),
    ])
      expect(failedTextTool(ctx.facts, text)).toBeUndefined();
    prior.runId = ctx.run.id;
    expect(plan()).toBeUndefined();
  });
  it.each([false, true])(
    'allows only one correction per failure type inside the active run (%s)',
    (protocol) => {
      const { plan, resume, prior } = fixture(protocol);
      expect(plan()).toBe(protocol ? 'protocol' : 'write');
      expect(resume()).toBe(plan());
      prior.runId = 'r';
      expect(plan()).toBeUndefined();
    },
  );
  it('does not invent an action or continue an ordinary partial answer', () => {
    const { ctx } = fixture();
    for (const text of [
      request,
      'write a file',
      '{"kind":"tool"}',
      interrupted.replace('workspace.edit', 'workspace.read'),
      interrupted.replace('create', 'delete'),
      'JSON example\n' + interrupted,
    ])
      expect(failedTextTool(ctx.facts, text)).toBeUndefined();
    for (const flag of [
      { terminal: false },
      { hasErrors: true },
      { requestRejected: true as const },
      { nativeCompletionHash: 'native' },
      { reason: 'refusal' },
      { reason: 'complete' },
    ])
      expect(failedTextTool({ ...ctx.facts, ...flag }, interrupted)).toBeUndefined();
  });
  it('requires a live grant, a writable scope, available follow-up steps and known billing', () => {
    const cases: Array<(f: ReturnType<typeof fixture>) => void> = [
      (f) => {
        f.model.request.native = {};
      },
      (f) => {
        f.model.request.prompt = f.model.request.prompt.replace('workspace.edit', 'workspace.list');
      },
      (f) => {
        f.workspace.state = 'REVOKED';
      },
      (f) => {
        f.ctx.run.state = 'PAUSING';
      },
      (f) => {
        f.ctx.run.state = 'STOPPED';
      },
      (f) => {
        f.ctx.run.stepsAllocated = 3;
      },
      (f) => {
        f.ctx.run.reasoningOnlyWorkUnitId = 'reasoning';
      },
      (f) => {
        f.ctx.turn.duringDialogue = 'discussion';
      },
      (f) => {
        f.ctx.task.inputVersion++;
      },
      (f) => {
        f.ctx.task.contractVersion++;
      },
      (f) => {
        f.ctx.task.allowedCapabilities = [];
      },
      (f) => {
        f.ctx.task.spent = f.ctx.task.budgetLimit - f.op.reserve + 1;
      },
      (f) => {
        f.ctx.task.status = 'BLOCKED';
      },
      (f) => {
        f.op.inputVersion++;
      },
      (f) => {
        f.op.contractVersion++;
      },
      (f) => {
        f.op.status = 'UNKNOWN';
      },
      (f) => {
        f.op.status = 'DISPATCHED';
      },
      (f) => {
        f.ctx.facts.billing.status = 'UNKNOWN';
      },
      (f) => {
        f.model.turnId = 'other';
      },
      (f) => {
        f.op.ownerEpoch++;
      },
      (f) => {
        f.op.authorizationVersion++;
      },
      (f) => {
        f.host.costBoundViolated = () => true;
      },
    ];
    for (const change of cases) {
      const f = fixture();
      change(f);
      expect(f.plan(), String(change)).toBeUndefined();
    }
  });
  it('never revives an old proposal after a new instruction or user-quoted diagnosis', () => {
    const { resume, last } = fixture();
    last.inputVersion--;
    expect(resume()).toBeUndefined();
    last.inputVersion++;
    last.role = 'user';
    expect(resume()).toBeUndefined();
    last.role = 'assistant';
    last.kind = 'answer';
    expect(resume()).toBeUndefined();
  });
});

function nativeFixture() {
  const f = fixture();
  f.model.request.native = { provider: 'openai', body: { tools: [{ name: 'workspace_edit' }] } };
  f.ctx.facts.nativeWriteTruncated = true;
  delete f.ctx.facts.responseArtifactHash;
  f.ctx.responseText = '';
  return f;
}

describe('a sealed, undispatched native edit', () => {
  it('never revives a stale grant or a pending or superseded sibling turn', () => {
    for (const change of [
      (f: ReturnType<typeof fixture>) => {
        f.op.authorizationVersion++;
      },
      (f: ReturnType<typeof fixture>) => {
        f.op.ownerEpoch++;
      },
      (f: ReturnType<typeof fixture>) => {
        f.op.id = 'unrelated';
      },
      (f: ReturnType<typeof fixture>) => {
        f.model.operationId = 'unrelated';
      },
      (f: ReturnType<typeof fixture>) => {
        f.ctx.task.allowedCapabilities = [];
      },
    ]) {
      const f = nativeFixture();
      change(f);
      expect(f.plan()).toBeUndefined();
      expect(f.resume()).toBeUndefined();
    }
    for (const [ordinal, status] of [
      [1, 'ADMITTED'],
      [1, 'DISPATCHED'],
      [2, 'SETTLED'],
      [3, 'SETTLED'],
    ] as const) {
      const f = nativeFixture();
      f.host.userTurns = () => [
        f.ctx.turn,
        {
          ...f.ctx.turn,
          id: 'sibling',
          operationId: 'sibling',
          ordinal,
          status,
          proposalKind: 'progress',
        },
      ];
      expect(f.plan()).toBeUndefined();
    }
  });
  it('allows one fresh small edit even with no assistant text or response artifact', () => {
    const { plan, resume, prior, ctx } = nativeFixture();
    expect(plan()).toBe('write');
    expect(resume()).toBe('write');
    prior.runId = ctx.run.id;
    expect(plan()).toBeUndefined();
  });
  it('requires an explicit function grant on the original request, without a candidate or completion', () => {
    const cases: Array<(f: ReturnType<typeof nativeFixture>) => void> = [
      (f) => {
        delete f.ctx.facts.nativeWriteTruncated;
        f.ctx.responseText = interrupted;
      },
      (f) => {
        f.ctx.facts.terminal = false;
      },
      (f) => {
        f.ctx.facts.hasErrors = true;
      },
      (f) => {
        f.ctx.facts.toolProtocolError = true;
      },
      (f) => {
        f.ctx.facts.requestRejected = true;
      },
      (f) => {
        f.ctx.facts.reason = 'complete';
      },
      (f) => {
        f.ctx.facts.candidateArtifactHash = 'candidate';
      },
      (f) => {
        f.ctx.facts.nativeCompletionHash = 'executed';
      },
      (f) => {
        f.model.request.native = undefined;
        f.ctx.responseText = interrupted;
      },
      (f) => {
        f.model.request.native = { provider: 'openai', body: { tools: [{ name: 'horae_tool' }] } };
      },
      (f) => {
        f.model.request.prompt = f.model.request.prompt.replace('workspace.edit', 'workspace.list');
      },
    ];
    for (const change of cases) {
      const f = nativeFixture();
      change(f);
      expect(f.plan(), String(change)).toBeUndefined();
      expect(f.resume(), String(change)).toBeUndefined();
    }
  });
});
