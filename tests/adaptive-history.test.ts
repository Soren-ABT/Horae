import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { RuntimeContextView } from '../packages/contracts/src/context-runtime.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { contextParts } from '../packages/kernel/src/context-candidates.js';
import { readContextSummary } from '../packages/kernel/src/context-summary.js';
import { rootContextBudget } from '../packages/kernel/src/context-user-window.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { createAndStartResourceTask } from '../packages/kernel/src/task-resource-open.js';
import { buildUserContext, type UserContextSource } from '../packages/kernel/src/user-context.js';
import {
  nativeHistoryDeclaration,
  nativeHistoryProposal,
  NATIVE_HISTORY_FUNCTION,
} from '../packages/kernel/src/native-history-control.js';
import { nativeCurrentPacket } from '../packages/kernel/src/native-current-packet.js';
import { estimateModelInput } from '../packages/providers/src/input-meter.js';
import { retentionContextFixture } from './helpers/retention-context-fixture.js';

function input(count: number, width: number): UserContextSource {
  return {
    adaptiveHistory: 'text',
    taskId: 'task',
    turnId: 'turn',
    turnOrdinal: count,
    mode: 'general',
    inputVersion: count,
    contractVersion: 1,
    root: {
      goal: '保留原始工程',
      hardConstraints: [{ id: 'read', text: '只读' }],
      acceptanceCriteria: [{ id: 'check', text: '核对内容' }],
    },
    messages: Array.from({ length: count }, (_, index) => {
      const text =
        '进度 ' +
        index +
        '\n' +
        '数据🙂'.repeat(width) +
        '\n决定：keep original ' +
        index +
        '\n' +
        '结论'.repeat(width) +
        '\nend ' +
        index;
      return {
        id: 'm' + index,
        sequence: index + 1,
        inputVersion: index + 1,
        contractVersion: 1,
        text,
        role: index === 0 || index === count - 1 ? 'user' : 'assistant',
        artifactHash: createHash('sha256').update(text).digest('hex'),
      };
    }),
  };
}

describe('window-aware history', () => {
  it('retains the whole short exchange, with no permanent three-reply cutoff', () => {
    const source = input(18, 4);
    const { packet } = contextParts(buildUserContext(source));
    expect(packet.messages.map((m: { text: string }) => m.text)).toEqual(
      source.messages.map((m) => m.text),
    );
    expect(packet.historyDigest).toBeUndefined();
  });
  it('preserves literal UTF-8 ranges, middle decisions, recall and current user instructions under pressure', () => {
    const source = input(38, 610);
    source.maxBytes = 96 * 1024;
    source.recallMessageIds = ['m1'];
    const before = structuredClone(source);
    const result = buildUserContext(source);
    const { packet } = contextParts(result);
    expect(source).toEqual(before);
    expect(result.manifest.byteLength).toBeLessThanOrEqual(source.maxBytes);
    expect(packet.rootAuthority).toEqual(source.root);
    expect(result.manifest.includedMessageIds).toEqual(
      expect.arrayContaining(['m0', 'm1', 'm36', 'm37']),
    );
    const entries = packet.historyDigest.entries;
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const original = source.messages[entry.sequence - 1]!;
      expect(entry.artifactHash).toBe(original.artifactHash);
      expect(result.manifest.omittedMessageIds).toContain(entry.id);
      expect(entry.ranges[1].content).toContain('keep original');
      for (const { offsetBytes, content } of entry.ranges) {
        expect(content).not.toContain('�');
        expect(
          Buffer.from(original.text)
            .subarray(offsetBytes, offsetBytes + Buffer.byteLength(content))
            .toString(),
        ).toBe(content);
      }
    }
    source.recallMessageIds = [entries[0].id];
    const recalled = contextParts(buildUserContext(source)).packet;
    expect(recalled.messages).toContainEqual(
      expect.objectContaining({
        id: entries[0].id,
        text: source.messages[entries[0].sequence - 1]!.text,
      }),
    );
    expect(recalled.historyDigest.entries.map((e: { id: string }) => e.id)).not.toContain(
      entries[0].id,
    );
  });
  it('binds native recall to digest sources even outside the current directory page', () => {
    const source = input(60, 620);
    source.maxBytes = 96 * 1024;
    const { packet } = contextParts(buildUserContext(source));
    const entry = packet.historyDigest.entries[0];
    expect(packet.omittedAssistantMessages.some((row: { id: string }) => row.id === entry.id)).toBe(
      false,
    );
    const name = NATIVE_HISTORY_FUNCTION;
    const key = 'message:' + entry.id;
    expect(JSON.stringify(nativeHistoryDeclaration(packet))).toContain(key);
    const read = (source: string) =>
      nativeHistoryProposal(
        [{ id: 'read', providerId: 'read', name, arguments: { source } }],
        packet,
        [name],
        { summary: '', nextSteps: [], unresolved: [] },
      );
    expect(read(key).recallSources).toMatchObject([
      { id: entry.id, expectedArtifactHash: entry.artifactHash, offsetBytes: 0 },
    ]);
    expect(read('message:unlisted').recallSources).toBeUndefined();
    packet.sourceRecallPages = [
      { kind: 'message', id: entry.id, artifactHash: entry.artifactHash, nextOffsetBytes: 4096 },
    ];
    expect(read(key).recallSources).toBeUndefined();
    expect(read(key + ':4096').recallSources).toMatchObject([{ id: entry.id, offsetBytes: 4096 }]);
  });
  it('includes more full replies as the configured window grows', () => {
    const source = input(100, 900);
    const lengths = [262144, 1048576].map((inputTokenCeiling) => {
      const budget = rootContextBudget({
        modelBinding: { adapterProfile: 'text-single-standard-no-tools-v1' },
        priceProfile: { unit: 'modelCalls', inputTokenCeiling },
        maxOutputTokens: 8192,
      });
      const { manifest } = buildUserContext({ ...source, ...budget });
      expect(manifest.maxBytes).toBe(inputTokenCeiling - 8192);
      expect(manifest.byteLength).toBeLessThanOrEqual(manifest.maxBytes);
      return manifest.includedMessageIds.length;
    });
    expect(lengths[1]!).toBeGreaterThan(lengths[0]! * 3);
  });

  it.each([false, true])(
    'uses the catalog setting on the issued request, native=%s',
    (nativeTools) => {
      const f = retentionContextFixture();
      try {
        const { store, engine, artifacts, owner, resources } = f;
        resources.savePreferences({
          expectedRevision: resources.catalog().preferences.revision,
          contextManagement: false,
        });
        const turns = Array.from(
          { length: 18 },
          (_, i) => '第' + i + '条 注意保留工程\n' + '中英 A🙂'.repeat(1500) + '\n实际编号 ' + i,
        );
        for (const contextTokens of [262144, 1048576]) {
          const id = 'offline-' + contextTokens;
          resources.saveModel({
            id,
            apiConnectionId: 'retention-api',
            model: id,
            maxOutputTokens: 4096,
            capabilities: { contextTokens, structuredText: true, nativeTools },
          });
          const taskId = randomUUID();
          store.transaction(() =>
            createAndStartResourceTask(
              engine,
              new NavigationAuthority(store, artifacts, owner),
              {
                taskId,
                requestId: randomUUID(),
                goal: 'Review only',
                strategy: 'SINGLE',
                pinnedModelEntryId: id,
                autoReasoning: false,
              },
              new ApprovalAuthority(store, { task: (id) => engine.view(id).task }),
              resources,
            ),
          );
          const revision = () => engine.view(taskId).task.revision;
          engine.userPause({ taskId, expectedRevision: revision() });
          for (const message of turns)
            engine.userAppend({ taskId, expectedRevision: revision(), message });
          f.start(taskId);
          const { request, operationId } = f.issue(taskId).execution!;
          const meter = estimateModelInput(request);
          expect(meter.inputTokens + meter.outputReserve).toBeLessThanOrEqual(contextTokens);
          const summary = readContextSummary(store, artifacts, { taskId }).latest!;
          expect(summary.inputCeiling).toBe(contextTokens);
          const packet = request.native
            ? nativeCurrentPacket(request.native)!.packet
            : contextParts({ prompt: request.prompt }).packet;
          const messages = packet.messages as Array<{ text: string }>;
          expect(messages.at(-1)?.text).toBe(turns.at(-1));
          if (contextTokens === 262144) {
            expect(summary.omittedUsers).toBeGreaterThan(0);
            expect(summary.summarizedMessages).toBeGreaterThan(0);
            expect(packet.historyDigest).toBeDefined();
            const view = store.getRecord<RuntimeContextView>('runtime-context-view', operationId)!;
            const digest = packet.historyDigest as {
              entries: Array<{
                id: string;
                artifactHash: string;
                ranges: Array<{ offsetBytes: number; content: string }>;
              }>;
            };
            for (const entry of digest.entries) {
              for (const range of entry.ranges)
                expect(view.sources).toContainEqual(
                  expect.objectContaining({
                    id: entry.id,
                    kind: 'message',
                    artifactHash: entry.artifactHash,
                    offsetBytes: range.offsetBytes,
                    lengthBytes: Buffer.byteLength(range.content),
                    contentHash: createHash('sha256').update(range.content).digest('hex'),
                    exposure: 'REFERENCE',
                  }),
                );
              expect(view.sources.some((r) => r.id === entry.id && r.exposure === 'CONTENT')).toBe(
                false,
              );
            }
          } else {
            expect(meter.inputBytes).toBeGreaterThan(262144);
            expect(messages.map((m) => m.text)).toEqual(turns);
            expect(packet.historyDigest).toBeUndefined();
          }
          expect(f.engine.userGet({ taskId })?.totalMessages).toBe(turns.length);
        }
      } finally {
        f.artifacts.close();
        f.close();
      }
    },
    30000,
  );
});
