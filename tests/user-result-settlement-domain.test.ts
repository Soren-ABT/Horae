import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type {
  UserMessageRecord,
  UserNextTurnResult,
  UserTurnRecord,
} from '../packages/contracts/src/user-task.js';
import type { ModelResultFacts } from '../packages/kernel/src/engine.js';
import { estimateReservation } from '../packages/providers/src/billing.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  fixtures.splice(0).forEach((fixture) => fixture.close());
});
function released(native = false) {
  const e = branchFixture(500, native);
  fixtures.push(e);
  e.start();
  const issued = e.issue();
  e.engine.modelRelease({
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    operationId: issued.execution!.operationId,
  });
  return { e, issued };
}
function completion(e: ReturnType<typeof branchFixture>, issued: UserNextTurnResult) {
  const candidate = e.artifacts.put(canonicalJson(proposal('candidate', 'Exact delivered facts')));
  const stream = e.artifacts.put('Explicit offline completion evidence');
  const input = {
    id: randomUUID(),
    taskId: e.taskId,
    ownerEpoch: e.engine.view(e.taskId).task.ownerEpoch,
    operationId: issued.execution!.operationId,
    streamArtifactHash: stream.hash,
    candidateArtifactHash: candidate.hash,
  };
  const facts: ModelResultFacts = {
    reason: 'complete',
    terminal: true,
    hasErrors: false,
    candidateArtifactHash: candidate.hash,
    responseArtifactHash: candidate.hash,
    streamArtifactHash: stream.hash,
    billing: {
      status: 'KNOWN',
      costMicroUsd: 10,
      source: 'reported-usage-price-estimate',
      profileHash: estimateReservation(issued.execution!.priceProfile).profileHash,
      unit: 'microUSD',
      tokens: {
        input: '1',
        output: '1',
        cachedInput: '0',
        cacheWriteShort: '0',
        cacheWriteLong: '0',
      },
      exceedsDeclaredTokenCeiling: false,
    },
  };
  return { input, facts };
}
function snapshot(e: ReturnType<typeof branchFixture>) {
  return {
    records: e.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    events: e.store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    receipts: e.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    metadata: e.store.db.prepare('SELECT * FROM metadata ORDER BY key').all(),
  };
}
describe('user result settlement authority transaction', () => {
  it.each(['malformed text', 'invalid native stream'] as const)(
    'records %s as an unexecuted tool, keeping the chat usable',
    (mode) => {
      const { e, issued } = released();
      const { input, facts } = completion(e, issued);
      const raw = e.artifacts.put(
        [
          '```json',
          JSON.stringify({
            ...proposal('tool'),
            toolCall: { name: 'workspace.list', arguments: { limit: 101 } },
          }),
          '```',
        ].join('\n'),
      );
      const { candidateArtifactHash: _candidate, ...record } = input;
      delete facts.candidateArtifactHash;
      facts.responseArtifactHash = raw.hash;
      if (mode === 'invalid native stream') {
        facts.toolProtocolError = true;
        facts.hasErrors = true;
      }
      e.engine.modelResult(record, facts);
      const state = e.current();
      expect(state.run).toMatchObject({ state: 'STOPPED', reason: 'MODEL_TOOL_PROTOCOL_ERROR' });
      expect(state.view.task.status).toBe('READY');
      expect(state.toolRequests).toHaveLength(0);
      expect(state.messages.at(-1)).toMatchObject({
        kind: 'invalid',
        excerpt: '这轮回复只给出了工具请求，工具没有执行。',
      });
    },
  );

  it('projects the saved Keil reply and its run truthfully without rewriting or replaying history', () => {
    const { e, issued } = released();
    const { input, facts } = completion(e, issued);
    e.engine.modelResult(input, facts);
    const original = e.current();
    const reply = e.store.getRecord<UserMessageRecord>(
      'user-message',
      original.messages.at(-1)!.id,
    )!;
    const turn = e.store.getRecord<UserTurnRecord>('user-turn', issued.turn!.id)!;
    const raw = e.artifacts.put(
      JSON.stringify({
        ...proposal('tool'),
        toolCall: { name: 'workspace.list', arguments: { cursor: 0, limit: 100 } },
      }),
    );
    e.store.putRecord('user-message', reply.id, { ...reply, artifactHash: raw.hash });
    e.store.putRecord('user-turn', turn.id, {
      ...turn,
      proposalKind: null,
      responseArtifactHash: raw.hash,
    });
    const records = snapshot(e);
    const state = e.current();
    expect(state.messages.at(-1)).toMatchObject({
      kind: 'invalid',
      truncated: false,
      excerpt: '这轮回复只给出了工具请求，工具没有执行。',
    });
    expect(state.run?.reason).toBe('MODEL_TOOL_PROTOCOL_ERROR');
    expect(state.toolRequests).toHaveLength(0);
    expect(snapshot(e)).toEqual(records);
  });
  it('delivers a literal native tool-envelope example as text without an action or a historical error', () => {
    const { e, issued } = released(true);
    const { input, facts } = completion(e, issued);
    const text = JSON.stringify({
      ...proposal('tool'),
      tool: { name: 'workspace.list', arguments: {} },
    });
    const { candidateArtifactHash: _candidate, ...record } = input;
    delete facts.candidateArtifactHash;
    facts.responseArtifactHash = e.artifacts.put(text).hash;
    e.engine.modelResult(record, facts);
    const state = e.current();
    expect(state.run?.reason).toBe('DELIVERED');
    expect(state.messages.at(-1)).toMatchObject({ kind: 'answer', excerpt: text });
    expect(state.toolRequests).toHaveLength(0);
  });
  it('settles a root recall of a private reasoning message as an invalid context reference', () => {
    const e = branchFixture();
    fixtures.push(e);
    e.start();
    const issued = e.issue();
    e.store.putRecord('user-message', 'private-note', {
      id: 'private-note',
      taskId: e.taskId,
      reasoningWorkUnitId: 'separate-discussion',
      sequence: 120,
      role: 'assistant',
      inputVersion: e.engine.view(e.taskId).task.inputVersion,
      contractVersion: 1,
      artifactHash: e.artifacts.put('Private reasoning note').hash,
      operationId: null,
      turnId: null,
    });
    e.settle(issued, { ...proposal('recall'), recallMessageIds: ['private-note'] });
    expect(e.engine.view(e.taskId).task).toMatchObject({
      status: 'BLOCKED',
      stopReason: 'CONTEXT_REFERENCE_INVALID',
    });
    expect(e.current().state.recallMessageIds ?? []).toEqual([]);
  });
  it('rolls back the terminal event failure with messages, candidates, cost and original receipt', () => {
    const { e, issued } = released();
    const result = completion(e, issued);
    const before = snapshot(e);
    const append = e.store.appendEvent.bind(e.store);
    vi.spyOn(e.store, 'appendEvent').mockImplementation((event) => {
      if (event.type === 'UserProposalRecorded') throw new Error('TERMINAL_EVENT_FAILED');
      return append(event);
    });
    expect(() => e.engine.modelResult(result.input, result.facts)).toThrow('TERMINAL_EVENT_FAILED');
    expect(snapshot(e)).toEqual(before);
    vi.restoreAllMocks();
    e.engine.modelResult(result.input, result.facts);
    const delivered = snapshot(e);
    expect(e.current().run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
    expect(
      e.store.listRecords<{ role: string }>('user-message').filter((m) => m.role === 'assistant'),
    ).toHaveLength(1);
    e.engine.modelResult(result.input, result.facts);
    expect(snapshot(e)).toEqual(delivered);
  });
  it('archives a late successful model result after cancellation without advancing the run', () => {
    const { e, issued } = released();
    e.cancel();
    const run = e.current().run;
    const result = completion(e, issued);
    e.engine.modelResult(result.input, result.facts);
    expect(e.engine.view(e.taskId).task.status).toBe('CANCELLED');
    expect(e.current().run).toEqual(run);
    expect(e.store.getRecord('user-turn', issued.turn!.id)).toMatchObject({
      status: 'SETTLED',
      responseArtifactHash: result.facts.candidateArtifactHash,
    });
    expect(
      e.store
        .listRecords<{ role: string; turnId: string }>('user-message')
        .filter((m) => m.role === 'assistant' && m.turnId === issued.turn!.id),
    ).toHaveLength(1);
    expect(e.store.listRecords('candidate-version')).toHaveLength(0);
    expect(e.engine.view(e.taskId).budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
  });
});
