import { it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
import type { ExecutionJob } from '../packages/contracts/src/user-execution.js';
import { EXECUTION_ENVIRONMENT } from '../packages/contracts/src/execution.js';
import {
  checkIdentity,
  executionEvidence,
  qualifyTestClaims,
} from '../packages/kernel/src/coding-verification.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { rootRequestId } from '../packages/kernel/src/native-request-id.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const head = {
  taskId: 'task',
  inputVersion: 1,
  contractVersion: 2,
  authorizationVersion: 3,
  workspaceId: 'ws',
  revisionHash: hash('head'),
};
function history() {
  const data = new Map<string, Buffer>();
  const jobs = new Map<string, ExecutionJob>();
  const put = (value: unknown) => {
    const bytes = canonicalJson(value),
      id = hash(bytes);
    data.set(id, Buffer.from(bytes));
    return id;
  };
  function run(
    argv: string[],
    code: number,
    timeoutMs = 2000,
    envelope: object = {},
    abbreviated = false,
  ) {
    const sourceOperationId = 'operation-' + jobs.size,
      id = rootRequestId(sourceOperationId, 0),
      jobId = 'job' + jobs.size;
    const call = {
      name: 'workspace.run',
      arguments: { expectedRevisionHash: head.revisionHash, argv, timeoutMs },
    };
    const argsHash = hash(canonicalJson(call)),
      attemptId = 'attempt' + id;
    const ref = { snapshotId: 'source', manifestHash: hash('manifest') };
    const stdout = 'All tests passed (untrusted text)';
    const stdoutHash = hash(stdout),
      stderrHash = hash('');
    const resultArtifactHash = put({
      ...ref,
      workspaceId: head.workspaceId,
      revisionHash: head.revisionHash,
      status: 'OK',
      scannedBytes: 0,
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      sourceRefs: [],
      payload: {
        kind: 'execution',
        jobId,
        outcome: 'EXITED',
        exitCode: code,
        stdoutHash,
        stderrHash,
        stdout,
        stderr: '',
        truncated: abbreviated,
        completeness: 'NOT_PROVEN',
      },
      ...envelope,
    });
    const receiptArtifactHash = put({
      version: 1,
      executorVersion: 'docker-offline-v1',
      requestId: id,
      attemptId,
      jobId,
      argsHash,
      resultArtifactHash,
    });
    const prepared = {
      environment: EXECUTION_ENVIRONMENT,
      profileHash: hash('profile'),
      request: {
        jobId,
        operationId: id,
        taskId: head.taskId,
        workspaceRevisionHash: head.revisionHash,
        argv,
        timeoutMs,
        outputLimitBytes: 1048576,
      },
    };
    const requestHash = hash(canonicalJson(prepared));
    const handle = { requestHash, containerId: hash('job'), stagingContainerId: hash('staging') };
    const time = '2026-01-01T00:00:00.000Z';
    const prefix = 'horae-' + requestHash.slice(0, 40);
    const observation = {
      state: 'EXITED' as const,
      exitCode: code,
      handle,
      oomKilled: false,
      startedAt: time,
      finishedAt: time,
      observedAt: time,
      reason: 'synthetic',
    };
    jobs.set(jobId, {
      ...head,
      id: jobId,
      toolRequestId: id,
      workspaceRevisionHash: head.revisionHash,
      state: 'CLEANED',
      outcome: 'EXITED',
      startReleased: true,
      resultArtifactHash,
      observation,
      handle,
      timeoutMs,
      stopRequested: false,
      action: null,
      reason: null,
      createdAt: time,
      updatedAt: time,
      deadlineAt: null,
      output: {
        observation,
        stdoutHash,
        stderrHash,
        stdoutBytes: Buffer.byteLength(stdout),
        stderrBytes: 0,
        truncated: abbreviated,
        completeness: 'NOT_PROVEN',
      },
      environmentId: EXECUTION_ENVIRONMENT.id,
      environmentRevision: 1,
      descriptor: {
        version: 1,
        ...prepared,
        requestHash,
        inputManifestHash: ref.manifestHash,
        inputArchiveHash: hash('archive'),
        inputEntries: [],
        containerName: prefix + '-job',
        stagingContainerName: prefix + '-stage',
        volumeName: prefix + '-input',
      },
    });
    return {
      ...head,
      ...ref,
      call,
      id,
      sourceOperationId,
      sourceTurnId: 'turn-' + sourceOperationId,
      sourceProposalHash: hash('proposal'),
      capabilityManifestHash: hash('capability'),
      attemptId,
      argsHash,
      state: 'SUCCEEDED',
      resultStatus: 'OK',
      executionJobId: jobId,
      resultArtifactHash,
      receiptArtifactHash,
    } as UserToolRequest;
  }
  const status = (...rows: UserToolRequest[]) =>
    executionEvidence(head, rows, (id) => jobs.get(id), { read: (h) => data.get(h)! }).status;
  return { run, status, jobs, data };
}
it('separates exit evidence from scope, ignores unrelated successes and tolerates a different timeout', () => {
  const { run, status, jobs } = history();
  const failed = run(['runner', 'unit'], 2),
    lint = run(['runner', 'lint'], 0),
    retry = run(['runner', 'unit'], 0, 9000);
  expect(checkIdentity(failed)).toBe(checkIdentity(retry));
  expect(status(failed, lint)).toBe('FAILED');
  expect(status(failed, lint, retry)).toBe('EXIT_ZERO');
  expect(status(retry, failed)).toBe('FAILED');
  expect(status(failed, { ...retry, receiptArtifactHash: null })).toBe('FAILED');
  jobs.get(retry.executionJobId!)!.environmentRevision++;
  expect(status(failed, retry)).toBe('FAILED');
  expect(status({ ...retry, revisionHash: hash('other') })).toBe('NO_EXECUTION');
  expect(status({ ...retry, authorizationVersion: 9 })).toBe('NO_EXECUTION');
  expect(status({ ...retry, taskId: 'other' })).toBe('NO_EXECUTION');
  expect(status({ ...retry, contractVersion: 9 })).toBe('NO_EXECUTION');
});
it('does not let an internally consistent foreign execution supersede a root failure', () => {
  const { run, status, jobs } = history();
  const failed = run(['runner', 'unit'], 2);
  const retry = run(['runner', 'unit'], 0);
  const job = jobs.get(retry.executionJobId!)!;
  const consumer = { taskId: head.taskId, runId: 'run', scopeId: null, workUnitId: null };
  for (const record of [
    { ...consumer, taskId: 'foreign' },
    { ...consumer, scopeId: 'worker' },
    { ...consumer, workUnitId: 'unit' },
  ]) {
    job.consumer = retry.consumer = record;
    expect(status(retry)).toBe('NO_EXECUTION');
    expect(status(failed, retry)).toBe('FAILED');
  }
  job.consumer = retry.consumer = consumer;
  expect(status(failed, retry)).toBe('EXIT_ZERO');
});

it('does not certify a substituted job, altered arguments, forged receipt, missing artifact or unknown exit', () => {
  const { run, status, jobs } = history();
  const first = run(['worker', 'check'], 0),
    other = run(['worker', 'check'], 0);
  if (!other.executionJobId)
    throw new Error('Expected a second execution job for the substitution');
  for (const change of [
    { sourceOperationId: 'other' },
    { batchIndex: 1 },
    { sourceProposalHash: '' },
    { capabilityManifestHash: 'invalid' },
    { argsHash: hash('different') },
    { receiptArtifactHash: other.receiptArtifactHash },
    { resultArtifactHash: other.resultArtifactHash },
    { executionJobId: other.executionJobId },
    { receiptArtifactHash: hash('missing') },
    { state: 'STALE' as const },
  ]) {
    expect(status({ ...first, ...change })).toBe('INCOMPLETE');
  }
  jobs.get(first.executionJobId!)!.observation!.exitCode = null;
  expect(status(first)).toBe('INCOMPLETE');
});
it.each([
  [
    'an unavailable handle',
    (j: ExecutionJob) => {
      j.handle = null;
    },
  ],
  [
    'a replaced input',
    (j: ExecutionJob) => {
      j.descriptor.inputManifestHash = hash('other');
    },
  ],
  [
    'a different environment',
    (j: ExecutionJob) => {
      j.environmentId = 'another';
    },
  ],
  [
    'a replaced executor descriptor',
    (j: ExecutionJob) => {
      j.descriptor.profileHash = hash('another');
    },
  ],
  [
    'a detached observation',
    (j: ExecutionJob) => {
      j.observation = { ...j.observation!, handle: null };
    },
  ],
  [
    'a different collected exit',
    (j: ExecutionJob) => {
      j.output!.observation = { ...j.observation!, exitCode: 2 };
    },
  ],
  [
    'a missing collected result',
    (j: ExecutionJob) => {
      j.output = null;
    },
  ],
  [
    'a stop in progress',
    (j: ExecutionJob) => {
      j.stopRequested = true;
    },
  ],
  [
    'a running process',
    (j: ExecutionJob) => {
      j.observation!.state = 'RUNNING';
    },
  ],
  [
    'an OOM exit reported as zero',
    (j: ExecutionJob) => {
      j.observation!.oomKilled = true;
    },
  ],
  [
    'a mismatched command deadline',
    (j: ExecutionJob) => {
      j.timeoutMs++;
    },
  ],
  [
    'a job owned by a different consumer',
    (j: ExecutionJob) => {
      j.consumer = { taskId: j.taskId, runId: 'other', scopeId: 'peer', workUnitId: null };
    },
  ],
  [
    'a job started by another runtime',
    (j: ExecutionJob) => {
      j.originRuntime = {
        taskId: j.taskId,
        architecture: 'SINGLE',
        implementationVersion: 'single-v1',
        generation: 2,
      };
    },
  ],
  [
    'unrecorded stop state',
    (j: ExecutionJob) => {
      Reflect.deleteProperty(j, 'stopRequested');
    },
  ],
  [
    'a malformed exit observation',
    (j: ExecutionJob) => {
      j.observation!.observedAt = 'unknown';
    },
  ],
  [
    'a missing output length',
    (j: ExecutionJob) => {
      Reflect.deleteProperty(j.output!, 'stderrBytes');
    },
  ],
  [
    'a log truncation mismatch',
    (j: ExecutionJob) => {
      j.output!.truncated = true;
    },
  ],
  [
    'a still active action',
    (j: ExecutionJob) => {
      j.action = { id: 'still-active', kind: 'CLEANUP' };
    },
  ],
] as const)('does not report exit zero with %s', (_name, mutate) => {
  const { run, status, jobs } = history();
  const r = run(['runner', 'check'], 0);
  expect(status(r)).toBe('EXIT_ZERO');
  mutate(jobs.get(r.executionJobId!)!);
  expect(status(r)).toBe('INCOMPLETE');
});
it.each([{ nextCursor: 1 }, { nextOffsetBytes: 0 }, { truncated: true }])(
  'does not treat an incomplete execution envelope as a run receipt (%j)',
  (fields) => {
    const { run, status } = history();
    expect(status(run(['test'], 0, 2000, fields))).toBe('INCOMPLETE');
  },
);
it('does not confuse an abbreviated log excerpt with a truncated execution receipt', () => {
  const { run, status } = history();
  expect(status(run(['test'], 0, 2000, {}, true))).toBe('EXIT_ZERO');
  expect(status(run(['test'], 1, 2000, {}, true))).toBe('FAILED');
});
it('keeps malformed historical requests inconclusive without interrupting settlement', () => {
  const { run, status } = history();
  const failed = run(['test'], 1);
  const malformed = run(['test'], 0);
  Reflect.deleteProperty(malformed.call, 'arguments');
  expect(status(malformed)).toBe('INCOMPLETE');
  expect(status(failed, malformed)).toBe('FAILED');
});
it('rejects a self-consistent receipt for an inadmissible command', () => {
  const { run, status } = history();
  expect(status(run([], 0))).toBe('INCOMPLETE');
  expect(status(run(['echo'], 0, 1))).toBe('INCOMPLETE');
});
it.each(['progress', 'needs_input'] as const)(
  'also qualifies visible %s prose without changing the proposal kind',
  (kind) => {
    const env = branchFixture(500, false, 'coding', 'Inspect the tests.');
    try {
      env.start();
      const issued = env.issue();
      const raw = proposal(kind, 'Inspection done. All tests pass.');
      env.settle(issued, raw);
      const view = env.current();
      expect(view.messages.at(-1)).toMatchObject({
        kind,
        excerpt: expect.stringContaining('Test results are unverified'),
      });
      expect(env.artifacts.read(hash(canonicalJson(raw))).toString()).toBe(canonicalJson(raw));
    } finally {
      env.artifacts.close();
      env.close();
    }
  },
);
it.each([
  'All tests pass.',
  'All three public tests pass.',
  'Tests: 12 passed.',
  'Integration tests are green.',
  '9/9 passed',
  '全部测试通过。',
  '10项测试通过。',
  '测试均已通过。',
  '通过了所有单元测试。',
  '全部用例成功。',
])('qualifies a positive result in %s', (text) => {
  const reply = qualifyTestClaims(text, () => ({ status: 'NO_EXECUTION', requests: [] }));
  expect(reply?.text).toMatch(/unverified|未经验证/);
  expect(reply?.text).not.toContain(text);
});
it.each([
  'If all tests pass, deploy.',
  'Can you confirm the tests pass?',
  'Tests did not pass.',
  'No tests passed.',
  '0 tests passed.',
  'Tests: 0 passed.',
  'Not all unit tests passed.',
  "I can't confirm that all tests passed.",
  '没有测试通过。',
  '通过测试数据可以发现缺陷。',
  '通过测试发现了输入问题。',
  'The literal `a.js, tests passed.` is sample input.',
  'Tests should pass after the next step.',
  'Do not claim that tests passed.',
  '未通过测试。',
  '请检查测试是否通过。',
  '> All tests pass.',
  '~~~text\nAll tests pass.\n~~~',
  'The string `tests pass` is sample input.',
])('preserves caveats, examples and questions in %s', (text) => {
  expect(
    qualifyTestClaims(text, () => {
      throw Error('unexpected evidence lookup');
    }),
  ).toBeUndefined();
});
it('reports a zero exit without inferring a pass count or independent acceptance', () => {
  const reply = qualifyTestClaims('Done. 20 tests passed.', () => ({
    status: 'EXIT_ZERO',
    requests: ['r'],
  }));
  expect(reply?.text).toContain('Done.');
  expect(reply?.text).toContain('code 0');
  expect(reply?.text).not.toContain('20 tests passed');
  expect(reply?.evidence.requests).toEqual(['r']);
});
it('keeps surrounding code and uncertainty when correcting a mixed message', () => {
  const reply = qualifyTestClaims(
    'Try `demo.test.js, tests pass`. Tests passed. No tests passed.',
    () => ({
      status: 'INCOMPLETE',
      requests: ['r'],
    }),
  );
  expect(reply?.text).toBe(
    'Try `demo.test.js, tests pass`. Execution evidence is incomplete for this revision. Test results are unverified. No tests passed.',
  );
});
it('retains examples attached to a claim and the bullet introducing it', () => {
  const reply = qualifyTestClaims('- Both tests pass by construction: `f(1, 2)`, `g()`.', () => ({
    status: 'NO_EXECUTION',
    requests: [],
  }));
  expect(reply?.text).toBe(
    '- No run receipt for this revision. Test results are unverified. `f(1, 2)`, `g()`.',
  );
});
it('applies the same gate to a structured candidate and keeps the original evidence immutable', () => {
  const env = branchFixture(500, false, 'coding', 'Explain the checks.');
  try {
    env.start();
    const issued = env.issue();
    const raw = proposal('candidate', '已检查边界。测试全部通过。');
    env.settle(issued, raw);
    const view = env.current();
    expect(view.messages.at(-1)?.excerpt).toContain('已检查边界。');
    expect(view.messages.at(-1)?.excerpt).toContain('测试结果未经验证');
    expect(view.messages.at(-1)?.excerpt).not.toContain('测试全部通过');
    expect(view.run?.reason).toBe('DELIVERED');
    expect(env.artifacts.read(hash(canonicalJson(raw))).toString()).toBe(canonicalJson(raw));
  } finally {
    env.artifacts.close();
    env.close();
  }
});

it('resolves the last conclusive check per scope without reopening superseded receipts', () => {
  const { run, jobs, data } = history();
  const rows = Array.from({ length: 99 }, (_, i) =>
    run(['runner', 'unit'], i === 98 ? 0 : 2, 2000 + i),
  );
  const other = run(['runner', 'lint'], 2);
  rows.splice(1, 0, other);
  const read = vi.fn((h: string) => data.get(h)!);
  expect(executionEvidence(head, rows, (id) => jobs.get(id), { read })).toEqual({
    status: 'FAILED',
    requests: [rows.at(-1)!.id, other.id],
  });
  expect(read).toHaveBeenCalledTimes(4);
  expect(read.mock.calls.map(([h]) => h)).toEqual(
    expect.arrayContaining([
      rows.at(-1)!.receiptArtifactHash,
      rows.at(-1)!.resultArtifactHash,
      other.receiptArtifactHash,
      other.resultArtifactHash,
    ]),
  );
});
it('matches forward settlement for all 1296 four-attempt histories with two independent check scopes', () => {
  const { run, jobs, data } = history();
  const cases = ['unit', 'lint'].flatMap((name) =>
    (['FAILED', 'EXIT_ZERO', 'INCOMPLETE'] as const).map((status) => {
      const row = run(['runner', name], status === 'FAILED' ? 1 : 0);
      if (status === 'INCOMPLETE') row.receiptArtifactHash = null;
      return { name, status, row };
    }),
  );
  const read = (h: string) => data.get(h)!;
  for (let code = 0; code < 6 ** 4; code++) {
    const history = Array.from({ length: 4 }, (_, i) => cases[Math.floor(code / 6 ** i) % 6]!);
    const previous = new Map<string, (typeof cases)[number]>();
    for (const entry of history) {
      if (entry.status === 'INCOMPLETE' && previous.get(entry.name)?.status === 'FAILED') continue;
      previous.set(entry.name, entry);
    }
    const settled = [...previous.values()];
    const expected = {
      status: settled.some((r) => r.status === 'FAILED')
        ? 'FAILED'
        : settled.some((r) => r.status === 'INCOMPLETE')
          ? 'INCOMPLETE'
          : 'EXIT_ZERO',
      requests: settled.map((r) => r.row.id),
    };
    const observed = executionEvidence(
      head,
      history.map((r) => r.row),
      (id) => jobs.get(id),
      { read },
    );
    expect(observed).toEqual(expected);
  }
});
