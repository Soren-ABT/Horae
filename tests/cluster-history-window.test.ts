import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { branchFixture } from './helpers/backend-branches.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { createCallProfile } from '../packages/contracts/src/pricing.js';
import type { ClusterScope } from '../packages/contracts/src/cluster.js';
import { ScopeHistoryAuthority } from '../packages/kernel/src/scope-history.js';
import { scopeToolWindow } from '../packages/kernel/src/scope-tool-history.js';
import {
  fitScopeHistory,
  workerContextBytes,
} from '../packages/kernel/src/scope-history-window.js';
import { clusterContextArtifactRetentionPolicy } from '../packages/kernel/src/retention-execution-context.js';
import { estimateModelInput } from '../packages/providers/src/input-meter.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

const latest = '当前补充必须保留原文。';
function fixture(
  inputTokenCeiling: number,
  count = 16,
  variant: 'fork' | 'native' | 'text' = 'text',
) {
  const f = branchFixture();
  cleanup.push(f.close);
  const { engine, store, artifacts } = f;
  let taskId = randomUUID();
  const model = {
    connectionId: 'model',
    connectionRevision: 1,
    maxOutputTokens: 8192,
    priceProfile: createCallProfile({
      id: 'worker',
      provider: 'openai',
      model: 'offline-model',
      inputTokenCeiling,
      nativeTools: variant === 'native',
      maxOutputTokens: 8192,
    }),
  };
  engine.userCreate(taskId, {
    ...model,
    priceProfile: { ...model.priceProfile, id: 'commander', inputTokenCeiling: 1048576 },
    mode: 'general',
    goal: '保留根任务。',
    hardConstraints: [{ id: 'fixed', text: '严禁变更源文件。' }],
    acceptanceCriteria: [{ id: 'deliver', text: '报告未解决的问题。' }],
    budgetMicroUsd: 80,
  });
  const task = () => engine.view(taskId).task;
  const texts = Array.from(
    { length: count },
    (_, i) =>
      i +
      '开头' +
      (variant === 'native' ? '"\\'.repeat(12000) : '甲🌿乙'.repeat(2000)) +
      '原文末尾' +
      i,
  );
  texts.push(latest);
  for (const message of texts)
    engine.userAppend({ taskId, expectedRevision: task().revision, message });
  let parentOnlyId: string | undefined;
  if (variant === 'fork') {
    const parentTaskId = taskId;
    const forkTaskId = randomUUID();
    const parent = engine.userGet({ taskId })!;
    const fork = engine.userFork({
      taskId,
      requestId: randomUUID(),
      forkTaskId,
      expectedRevision: task().revision,
      throughSequence: parent.messages.at(-1)!.sequence,
      budgetLimit: 80,
    });
    engine.userAppend({
      taskId: parentTaskId,
      expectedRevision: task().revision,
      message: 'PARENT_ONLY_AFTER_FORK',
    });
    parentOnlyId = engine.userGet({ taskId: parentTaskId })!.messages.at(-1)!.id;
    expect(fork.view.task.id).toBe(forkTaskId);
    taskId = forkTaskId;
  }
  const records = engine.userGet({ taskId })!.messages;
  engine.userClusterConfigure({
    taskId,
    expectedRevision: task().revision,
    strategy: 'ULTRA',
    roles: [{ id: 'worker', label: '检查', model, allowedTools: [], writePaths: [] }],
    reason: '测试历史压缩与作用域。',
  });
  f.start(taskId);
  const plan = engine.userCluster({ taskId }).plan!;
  engine.userClusterAction({
    id: randomUUID(),
    taskId,
    planId: plan.id,
    ownerEpoch: task().ownerEpoch,
    scopeId: 'root',
    scopeEpoch: plan.revision,
    action: {
      kind: 'spawn',
      scopeId: 'worker-a',
      roleId: 'worker',
      packet: {
        goal: '复核。',
        criterionIds: ['deliver'],
        acceptance: ['返回问题清单。'],
        facts: [],
        obligations: ['按最新输入复核。'],
        artifactHashes: [],
      },
    },
  });
  const scope = store.getRecord<ClusterScope>('cluster-scope', 'worker-a')!;
  const next = () =>
    engine.clusterNext({
      id: randomUUID(),
      taskId,
      planId: plan.id,
      ownerEpoch: task().ownerEpoch,
      scopeId: scope.id,
      scopeEpoch: scope.epoch,
    });
  return {
    store,
    artifacts,
    scope,
    task,
    next,
    texts,
    records,
    parentOnlyId,
    history: new ScopeHistoryAuthority(store, artifacts),
  };
}

describe('worker history and input grants', () => {
  it('fits a worker packet with escaped inputs into the serialized native request', () => {
    const e = fixture(262144, 4, 'native');
    const issued = e.next();
    expect(issued.reason).toBeNull();
    const request = issued.execution!.request;
    expect(request.native).toBeDefined();
    expect(estimateModelInput(request).inputTokens + request.maxOutputTokens).toBeLessThanOrEqual(
      262144,
    );
    const context = JSON.parse(e.artifacts.read(issued.turn!.contextArtifactHash).toString());
    expect(context.packet.userHistoryWindow.omittedCount).toBeGreaterThan(0);
    expect(context.packet.userSupplements.at(-1)).toBe(latest);
    expect(context.manifest.userSupplementSourceRefs).toHaveLength(
      context.packet.userSupplements.length,
    );
  });
  it('pages a long copied conversation while keeping the latest input and the fork boundary', () => {
    const e = fixture(262144, 16, 'fork');
    const first = e.records[0]!;
    const issued = e.next();
    expect(issued.reason).toBeNull();
    const context = JSON.parse(e.artifacts.read(issued.turn!.contextArtifactHash).toString());
    expect(context.packet.userHistoryWindow.omittedCount).toBeGreaterThan(0);
    expect(context.packet.userSupplements.at(-1)).toBe(latest);
    expect(context.prompt).not.toContain('PARENT_ONLY_AFTER_FORK');
    for (const id of [e.parentOnlyId!, e.records.at(-1)!.id])
      expect(() => e.history.view(e.task(), e.scope, { recallMessageIds: [id] })).toThrow(
        /outside this scope/,
      );
    const view = e.history.view(e.task(), e.scope, {
      history: { kind: 'messages', offset: 0 },
      recallSources: [
        {
          kind: 'message',
          id: first.id,
          expectedArtifactHash: first.artifactHash,
          offsetBytes: 0,
          maxBytes: 8192,
        },
      ],
    });
    expect(view.messages.entries[0]).toMatchObject({
      id: first.id,
      artifactHash: first.artifactHash,
    });
    expect(view.sourceRecallPages[0]!.content).toBe(
      Buffer.from(e.texts[0]!).subarray(0, view.sourceRecallPages[0]!.lengthBytes).toString(),
    );
  });
  it.each([262144, 1048576])('fits the actual %i window with aligned user sources', (size) => {
    const e = fixture(size);
    if (size === 262144)
      e.store.putRecord('cluster-scope', e.scope.id, {
        ...e.scope,
        localRecall: {
          history: { kind: 'messages', offset: 0 },
          recallSources: [
            {
              kind: 'message',
              id: e.records[0]!.id,
              expectedArtifactHash: e.records[0]!.artifactHash,
              offsetBytes: 0,
              maxBytes: 8192,
            },
          ],
        },
      });
    const issued = e.next();
    expect(issued.reason).toBeNull();
    const prompt = issued.execution!.request.prompt;
    const context = JSON.parse(e.artifacts.read(issued.turn!.contextArtifactHash).toString());
    const { packet, manifest } = context;
    expect(prompt).toBe(context.prompt);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(size - 8192);
    expect(manifest.contextBudget.hardByteLimit).toBe(size - 8192);
    expect(packet.rootAuthority.hardConstraints[0].text).toBe('严禁变更源文件。');
    expect(packet.rootAuthority.acceptanceCriteria[0].text).toBe('报告未解决的问题。');
    expect(packet.local.obligations).toEqual(['按最新输入复核。']);
    expect(packet.userSupplements.at(-1)).toBe(latest);
    expect(
      manifest.userSupplementSourceRefs.map((r: { artifactHash: string }) =>
        e.artifacts.read(r.artifactHash).toString(),
      ),
    ).toEqual(packet.userSupplements);
    expect(
      manifest.instructions.rootSources
        .filter((r: { kind: string }) => r.kind === 'user-supplement')
        .map((r: { id: string }) => r.id),
    ).toEqual(manifest.userSupplementSourceRefs.map((r: { id: string }) => r.id));
    expect(clusterContextArtifactRetentionPolicy('user-context', context)).toBeDefined();
    if (size === 1048576) {
      expect(Buffer.byteLength(prompt)).toBeGreaterThan(262144);
      expect(packet.userSupplements).toEqual(e.texts);
      expect(packet.userHistoryWindow).toBeUndefined();
      return;
    }
    const window = packet.userHistoryWindow;
    expect(window.omittedCount).toBeGreaterThan(0);
    expect(window.entries.length).toBeGreaterThan(0);
    expect(window.entries.length).toBeLessThanOrEqual(8);
    for (const ref of window.entries) {
      const source = e.artifacts.read(ref.artifactHash);
      expect(ref.excerpts).toHaveLength(2);
      for (const { offsetBytes, content } of ref.excerpts) {
        expect(content).not.toContain('\uFFFD');
        expect(
          source.subarray(offsetBytes, offsetBytes + Buffer.byteLength(content)).toString(),
        ).toBe(content);
      }
    }
    const page = e.history.view(e.task(), e.scope, {
      history: { kind: 'messages', offset: 0 },
    }).messages;
    expect(page.entries[0]!.id).toBe(e.records[0]!.id);
    expect(page.nextOffset).toBe(12);
    const source = page.entries[0]!;
    const recalled = e.history.view(e.task(), e.scope, {
      recallSources: [
        {
          kind: 'message',
          id: source.id,
          expectedArtifactHash: source.artifactHash,
          offsetBytes: 0,
          maxBytes: window.pageBytes,
        },
      ],
    }).sourceRecallPages[0]!;
    expect(recalled.content).toBe(
      Buffer.from(e.texts[0]!).subarray(0, recalled.lengthBytes).toString(),
    );
    expect(recalled.nextOffsetBytes).toBe(recalled.lengthBytes);
    expect(packet.localHistory.messages.entries[0].id).toBe(source.id);
    expect(packet.localHistory.sourceRecallPages[0]).toEqual(recalled);
    expect(packet.localHistory.loadedBytes).toBe(recalled.lengthBytes);
    expect(() =>
      e.history.view(e.task(), e.scope, {
        recallMessageIds: e.records.slice(0, 5).map((r) => r.id),
      }),
    ).toThrow(/96 KiB/);
  });

  it('rejects stale plans, private messages and wrong hashes, retaining the hard limit on required inputs', () => {
    const e = fixture(12288, 1);
    const message = e.records[0]!;
    const denied = (id: string) => e.history.view(e.task(), e.scope, { recallMessageIds: [id] });
    for (const [id, changes] of Object.entries({
      internal: { internal: true },
      reasoning: { reasoningWorkUnitId: 'private' },
      future: { inputVersion: 999 },
      assistant: { role: 'assistant' },
      foreign: { taskId: 'another-task' },
    })) {
      e.store.putRecord('user-message', id, { ...message, ...changes, id });
      expect(() => denied(id)).toThrow(/outside this scope history/);
    }
    expect(() => e.history.view({ ...e.task(), authorizationVersion: 999 }, e.scope)).toThrow(
      /current task/,
    );
    expect(() => e.history.view(e.task(), { ...e.scope, epoch: 999 })).toThrow(/current task/);
    expect(() => e.history.view(e.task(), { ...e.scope, id: 'unknown' })).toThrow(/current task/);
    expect(() =>
      e.history.view(e.task(), e.scope, {
        recallSources: [
          {
            kind: 'message',
            id: message.id,
            expectedArtifactHash: '0'.repeat(64),
            offsetBytes: 0,
            maxBytes: 32,
          },
        ],
      }),
    ).toThrow(/outside this scope/);
    expect(e.next()).toMatchObject({ execution: null, reason: 'CONTEXT_CAPACITY' });
  });

  it('retires only disclosed tool groups and never puts their parameters into the index', () => {
    const e = fixture(262144, 0);
    const scope = e.scope;
    const { taskId, planId, id: scopeId, epoch: scopeEpoch } = scope;
    const { authorizationVersion, inputVersion, contractVersion } = e.task();
    const identity = {
      taskId,
      planId,
      scopeId,
      scopeEpoch,
      authorizationVersion,
      inputVersion,
      contractVersion,
    };
    const results = Array.from({ length: 4 }, (_, i) => {
      const requestId = 'read-' + i;
      const result = { status: 'OK', content: 'sensitive-result-' + i + 'a'.repeat(8192) };
      const artifactHash = e.artifacts.put(canonicalJson(result)).hash;
      const call = { name: 'workspace.read', arguments: { path: 'private-argument-' + i } };
      e.store.putRecord('cluster-tool-result', requestId, {
        ...identity,
        call,
        artifactHash,
        requestId,
        turn: i < 2 ? 1 : 2,
        resultSequence: i + 1,
      });
      return { requestId, result, artifactHash, call };
    });
    const { recent: recentTools, lastCalls } = scopeToolWindow(e.store, scopeId, 3);
    expect(lastCalls).toHaveLength(2);
    expect(recentTools).toHaveLength(4);
    const run = () => {
      const packet = {
        userSupplements: [],
        toolResults: results,
        localHistory: { recalledMessages: [] },
      };
      fitScopeHistory(
        e.store,
        e.artifacts,
        scope,
        { recentTools, packet, supplementRecords: [] } as unknown as Parameters<
          typeof fitScopeHistory
        >[3],
        20000,
      );
      return packet;
    };
    expect(run().toolResults).toHaveLength(4);
    const contextArtifactHash = e.artifacts.put(
      canonicalJson({ packet: { ...identity, toolResults: results.slice(0, 2) } }),
    ).hash;
    e.store.putRecord('cluster-turn', 'settled', {
      ...identity,
      operationId: 'operation',
      id: 'settled',
      contextArtifactHash,
      ordinal: 2,
      observed: true,
      status: 'SETTLED',
      responseArtifactHash: 'f'.repeat(64),
    });
    const packet = run();
    expect(packet.toolResults).toEqual(results.slice(2));
    expect(packet.localHistory).toMatchObject({
      requiredToolResults: 2,
      retiredTools: results.slice(0, 2).map((r) => ({
        id: r.requestId,
        artifactHash: r.artifactHash,
        turn: 1,
        name: r.call.name,
      })),
    });
    expect(canonicalJson(packet.localHistory)).not.toMatch(/private-argument|sensitive-result/);
    const ownSources = results.slice(0, 2).map((r) => ({
      id: r.requestId,
      kind: 'tool',
      exposure: 'CONTENT',
      artifactHash: r.artifactHash,
      contentHash: r.artifactHash,
      offsetBytes: 0,
    }));
    const view = { ...identity, turnId: 'settled', contextArtifactHash, ownSources };
    e.store.putRecord('runtime-context-view', 'operation', {
      ...view,
      ownSources: ownSources.slice(0, 1),
    });
    expect(run().toolResults).toHaveLength(4);
    e.store.putRecord('runtime-context-view', 'operation', view);
    expect(run().toolResults).toEqual(results.slice(2));
    expect(e.history.view(e.task(), scope).tools.total).toBe(0);
    expect(
      workerContextBytes({
        ...scope.slot,
        modelBinding: { ...scope.slot.modelBinding, adapterProfile: 'native-client-tools-v1' },
      }),
    ).toBe(262144 - 8192 - 8192);
  });
});
