import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { UserToolRequest, UserTurnRecord } from '../packages/contracts/src/user-task.js';
import { repeatedReadPeriod } from '../packages/kernel/src/read-cycle.js';
import { buildUserContext, type UserContextSource } from '../packages/kernel/src/user-context.js';
import { encodedPromptBytes } from '../packages/kernel/src/context-user-window.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

function history(...pages: string[]) {
  const turns = pages.map(
    (_, i) =>
      ({
        taskId: 'task',
        id: 'turn-' + i,
        runId: 'run',
        ordinal: i + 1,
        operationId: 'op-' + i,
        status: 'SETTLED',
        proposalKind: 'tool',
      }) as UserTurnRecord,
  );
  const requests = pages.flatMap((batch, i) =>
    [...batch].map(
      (page, j) =>
        ({
          taskId: 'task',
          id: i + '-' + j,
          sourceTurnId: turns[i]!.id,
          sourceOperationId: turns[i]!.operationId,
          batchIndex: j,
          call: { name: 'workspace.read' },
          argsHash: hash('page-' + page),
          inputVersion: 1,
          contractVersion: 1,
          authorizationVersion: 1,
          workspaceId: 'w',
          revisionHash: hash('current'),
          state: 'SUCCEEDED',
          resultStatus: 'OK',
          resultArtifactHash: hash('result-' + page),
          receiptArtifactHash: hash(i + '-' + j),
        }) as UserToolRequest,
    ),
  );
  const data = {
    task: { id: 'task', inputVersion: 1, contractVersion: 1, authorizationVersion: 1 },
    workspace: { id: 'w', state: 'ACTIVE', revisionHash: hash('current') },
    grant: null,
    capabilities: { allowedTools: ['workspace.read', 'workspace.edit'] },
    ordinal: turns.length + 1,
    run: { id: 'run', stepsAllocated: turns.length },
    toolResults: requests.map((r) => ({ requestId: r.id })),
  } as Parameters<typeof repeatedReadPeriod>[0];
  const detect = () => repeatedReadPeriod(data, requests, (id) => turns.find((t) => t.id === id));
  return { turns, requests, data, detect };
}

describe('receipt-based read cycle', () => {
  it('detects up to eight turns per cycle and never loads turn rows for ordinary pagination', () => {
    for (let period = 1; period <= 8; period++) {
      const pattern = 'abcdefgh'.slice(0, period);
      expect(history(...pattern.repeat(3)).detect()).toBe(period);
    }
    expect(history(...'abcdefghi'.repeat(3)).detect()).toBeUndefined();
    const h = history(...'abcdefghijklmnopqrstuvwxyz');
    expect(
      repeatedReadPeriod(h.data, h.requests, () => {
        throw new Error('Pagination should be rejected using the already collected receipts');
      }),
    ).toBeUndefined();
  });
  it('detects single pages, multiple pages, and reordered frozen batches across turns', () => {
    expect(history('a', 'a', 'a').detect()).toBe(1);
    expect(history('a', 'b', 'a', 'b', 'a', 'b').detect()).toBe(2);
    expect(history(...'abcabcabc').detect()).toBe(3);
    expect(history('ab', 'ba', 'ab').detect()).toBe(1);
    expect(history('aaa').detect()).toBeUndefined();
    expect(history('ab', 'baa', 'ab').detect()).toBeUndefined();
    expect(history(...'abcabcabd').detect()).toBeUndefined();
    expect(history(...'abcabcab').detect()).toBeUndefined();
  });

  it.each([
    { inputVersion: 2 },
    { contractVersion: 2 },
    { authorizationVersion: 2 },
    { revisionHash: hash('stale') },
    { workspaceId: 'other' },
    { argsHash: hash('changed') },
    { resultArtifactHash: hash('different') },
    { receiptArtifactHash: null },
    { state: 'RECOVERY_REQUIRED' },
    { taskId: 'other' },
    { sourceOperationId: 'other' },
    { call: { name: 'workspace.edit' } },
  ])('ignores changed, unsettled or effectful work %o', (override) => {
    const h = history('a', 'a', 'a');
    Object.assign(h.requests[1]!, override);
    expect(h.detect()).toBeUndefined();
  });

  it('requires every observation and an uninterrupted root run', () => {
    const h = history('ab', 'ab', 'ab');
    h.data.toolResults.shift();
    expect(h.detect()).toBeUndefined();
    for (const change of [
      { runId: 'earlier' },
      { ordinal: 0 },
      { reasoning: {} },
      { collaboration: {} },
      { status: 'ADMITTED' },
    ]) {
      const current = history('a', 'a', 'a');
      Object.assign(current.turns[1]!, change);
      expect(current.detect()).toBeUndefined();
    }
  });
});

describe('optional read guidance', () => {
  it.each(['text', 'native'] as const)(
    'uses only spare space and authenticates the exact %s header',
    (adaptiveHistory) => {
      const source: UserContextSource = {
        taskId: 'task',
        turnId: 'turn',
        turnOrdinal: 7,
        mode: 'coding',
        inputVersion: 1,
        contractVersion: 1,
        adaptiveHistory,
        messages: [],
        root: {
          goal: 'Inspect '.repeat(720),
          hardConstraints: [],
          acceptanceCriteria: [{ id: 'check', text: 'Confirm the source.' }],
        },
      };
      const base = buildUserContext(source);
      const advised = buildUserContext({ ...source, readPeriod: 2 });
      const header = advised.prompt.split('\n').find((line) => line.startsWith('READ_CYCLE'))!;
      expect(header).toContain('last 6 turns');
      expect(advised.manifest.instructions.modules.at(-1)).toEqual({
        id: 'read-cycle',
        hash: hash(header),
        byteLength: Buffer.byteLength(header),
      });
      expect(advised.manifest.instructions.templateHash).toBe(
        hash(canonicalJson(advised.manifest.instructions.modules)),
      );
      const maxBytes = encodedPromptBytes(base.prompt, adaptiveHistory === 'native');
      const tight = buildUserContext({ ...source, readPeriod: 2, maxBytes });
      expect(tight.prompt).toBe(base.prompt);
      expect(tight.manifest.instructions).toEqual(base.manifest.instructions);
    },
  );
});
