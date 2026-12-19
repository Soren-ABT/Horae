import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { contextParts } from '../packages/kernel/src/context-candidates.js';
import { rootContextBudget } from '../packages/kernel/src/context-user-window.js';
import {
  buildUserContext,
  DEFAULT_USER_CONTEXT_BYTES,
  type UserContextSource,
} from '../packages/kernel/src/user-context.js';
import { nativeCurrentPacket } from '../packages/kernel/src/native-current-packet.js';
import { NATIVE_HISTORY_FUNCTION } from '../packages/kernel/src/native-history-control.js';
import {
  advertisedNativeControls,
  nativeToolProposal,
} from '../packages/kernel/src/native-tool-proposal.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

function source(count = 11): UserContextSource {
  return {
    taskId: 'task',
    turnId: 'turn',
    turnOrdinal: count,
    mode: 'general',
    inputVersion: count,
    contractVersion: 2,
    root: {
      goal: '精确复核旧结果。',
      hardConstraints: [{ id: 'privacy', text: '只读，不移除任何文件。' }],
      acceptanceCriteria: [{ id: 'source', text: '逐一标出来源。' }],
    },
    messages: Array.from({ length: count }, (_, index) => {
      const text = `前提${index}：` + '汉🙂'.repeat(1300) + `。结论${index}`;
      return {
        id: 'm' + index,
        sequence: index + 1,
        inputVersion: index + 1,
        contractVersion: index + 1 === count ? 2 : 1,
        role: 'user',
        artifactHash: createHash('sha256').update(text).digest('hex'),
        text,
      };
    }),
  };
}

describe('bounded continuity for long user conversations', () => {
  it.each([false, true])(
    'preserves embedded U+FEFF when a new recall page begins, forked=%s',
    (forked) => {
      const f = branchFixture();
      try {
        const text = 'x'.repeat(8192) + '\uFEFF保留这一段。';
        f.engine.userAppend({
          taskId: f.taskId,
          expectedRevision: f.engine.view(f.taskId).task.revision,
          message: text,
        });
        const parent = f.current().messages.at(-1)!;
        const taskId = forked ? randomUUID() : f.taskId;
        if (forked)
          f.engine.userFork({
            taskId: f.taskId,
            requestId: 'fork-request',
            forkTaskId: taskId,
            expectedRevision: f.engine.view(f.taskId).task.revision,
            throughSequence: parent.sequence,
            budgetLimit: 100,
          });
        const message = f.current(taskId).messages.at(-1)!;
        if (forked) expect(message.id).not.toBe(parent.id);
        f.start(taskId);
        f.settle(f.issue(taskId), {
          ...proposal('recall'),
          recallSources: [
            {
              kind: 'message',
              id: message.id,
              expectedArtifactHash: message.artifactHash,
              offsetBytes: 8192,
              maxBytes: 8192,
            },
          ],
        });
        const next = f.issue(taskId).execution!.request;
        const { packet } = contextParts({ prompt: next.prompt });
        const page = packet.sourceRecallPages[0];
        const original = Buffer.from(text).subarray(8192);
        expect(page.content).toBe(original.toString('utf8'));
        expect(page.lengthBytes).toBe(Buffer.byteLength(page.content));
        expect(page.contentHash).toBe(createHash('sha256').update(original).digest('hex'));
        expect(page.nextOffsetBytes).toBeNull();
      } finally {
        f.artifacts.close();
        f.close();
      }
    },
  );

  it('retains instructions, latest input and explicit recalls across contract versions', () => {
    const input = source();
    input.recallMessageIds = ['m0'];
    input.messages.push({
      ...input.messages[0]!,
      id: 'assistant',
      sequence: 12,
      role: 'assistant',
      text: 'the last response',
      artifactHash: createHash('sha256').update('the last response').digest('hex'),
    });
    const result = buildUserContext(input);
    const { packet } = contextParts(result);
    expect(result.manifest.byteLength).toBeLessThanOrEqual(DEFAULT_USER_CONTEXT_BYTES);
    expect(packet.rootAuthority).toEqual(input.root);
    expect(packet.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'm0', text: input.messages[0]!.text, currentVersion: false }),
        expect.objectContaining({
          id: 'm10',
          text: input.messages[10]!.text,
          currentVersion: true,
        }),
        expect.objectContaining({ id: 'assistant', text: 'the last response' }),
      ]),
    );
    const ids = result.manifest.omittedUserMessageIds!;
    expect(ids.length).toBeGreaterThan(0);
    expect(packet.userHistoryWindow.omittedCount).toBe(ids.length);
    expect(packet.omittedAssistantMessages).toEqual([]);
    expect(result.manifest.sourceRefs).toHaveLength(input.messages.length);
    expect(result.manifest.instructions.rootSources.some((r) => ids.includes(r.id))).toBe(false);
    const first = packet.userHistoryWindow.entries[0];
    const original = Buffer.from(input.messages.find((m) => m.id === first.id)!.text);
    expect(first.excerpts).toHaveLength(2);
    for (const part of first.excerpts) {
      expect(part.content).not.toContain('\uFFFD');
      expect(
        original.subarray(part.offsetBytes, part.offsetBytes + Buffer.byteLength(part.content)),
      ).toEqual(Buffer.from(part.content));
    }
    expect(buildUserContext(input)).toEqual(result);
  });

  it('pages older user originals and refuses an oversized latest input or explicit recall', () => {
    const input = source(150);
    input.maxBytes = 24576;
    input.history = { kind: 'messages', offset: 0 };
    const { packet } = contextParts(buildUserContext(input));
    expect(packet.historyPages.messages.total).toBe(150);
    expect(packet.historyPages.messages.nextOffset).toBeGreaterThan(0);
    expect(packet.userHistoryWindow.entries[0].id).toBe('m0');
    const newer = contextParts(
      buildUserContext({
        ...input,
        history: { kind: 'messages', offset: packet.historyPages.messages.nextOffset },
      }),
    ).packet;
    expect(newer.userHistoryWindow.entries[0].sequence).toBeGreaterThan(1);
    expect(newer.historyPages.messages.previousOffset).toBe(0);
    expect(() => buildUserContext({ ...input, maxBytes: 8192 })).toThrow(
      expect.objectContaining({ code: 'CONTEXT_LIMIT' }),
    );
    expect(() => buildUserContext({ ...input, recallMessageIds: ['m0', 'm2', 'm3'] })).toThrow(
      expect.objectContaining({ code: 'CONTEXT_LIMIT' }),
    );
  });

  it('removes optional preferences before moving any user message out of the packet', () => {
    const input = source(2);
    const baseline = buildUserContext(input);
    input.maxBytes = baseline.manifest.byteLength;
    input.personalMemory = { revision: 1, entries: [{ category: 'work', text: '偏好完整的报告' }] };
    expect(buildUserContext(input).prompt).toBe(baseline.prompt);
    expect(input.personalMemory.entries).toHaveLength(1);
  });

  it('budgets the model input after reserving output, with separate native headroom', () => {
    const slot = {
      priceProfile: { unit: 'modelCalls', inputTokenCeiling: 32768 },
      maxOutputTokens: 8192,
    };
    expect(
      rootContextBudget({
        ...slot,
        modelBinding: { adapterProfile: 'text-single-standard-no-tools-v1' },
      }).maxBytes,
    ).toBe(24576);
    expect(
      rootContextBudget({ ...slot, modelBinding: { adapterProfile: 'native-client-tools-v1' } })
        .maxBytes,
    ).toBeLessThan(24576);
    expect(() =>
      rootContextBudget({
        ...slot,
        maxOutputTokens: 32000,
        modelBinding: { adapterProfile: 'native-client-tools-v1' },
      }),
    ).toThrow(expect.objectContaining({ code: 'CONTEXT_LIMIT' }));
  });

  it('recompiles against a smaller model after an explicit handoff without erasing history', () => {
    const f = branchFixture(500, true);
    try {
      const turns = source(11).messages;
      for (const message of turns)
        f.engine.userAppend({
          taskId: f.taskId,
          expectedRevision: f.engine.view(f.taskId).task.revision,
          message: message.text,
        });
      f.engine.userMigrate({
        taskId: f.taskId,
        expectedRevision: f.engine.view(f.taskId).task.revision,
        connectionId: f.input.connectionId,
        connectionRevision: 1,
        mode: f.input.mode,
        priceProfile: { ...f.input.priceProfile, inputTokenCeiling: 32768 },
        maxOutputTokens: f.input.maxOutputTokens,
        reason: 'Use a smaller input window.',
      });
      f.start();
      const request = f.issue().execution!.request;
      const packet = nativeCurrentPacket(request.native!)!.packet;
      expect(packet.strategyHandoff).toMatchObject({ reason: 'Use a smaller input window.' });
      expect(packet.userHistoryWindow).toBeDefined();
      expect(Buffer.byteLength(JSON.stringify(request.native!.body))).toBeLessThan(32768);
      expect(JSON.stringify(packet)).toContain(turns.at(-1)!.text);
      expect(f.current().totalMessages).toBe(11);
    } finally {
      f.artifacts.close();
      f.close();
    }
  });

  it('appends past the former cap, then reopens a hash-bound range via the native actor', () => {
    const f = branchFixture(500, true);
    try {
      const turns = source(13).messages;
      for (const message of turns)
        f.engine.userAppend({
          taskId: f.taskId,
          expectedRevision: f.engine.view(f.taskId).task.revision,
          message: message.text,
        });
      f.start();
      const issued = f.issue();
      const request = issued.execution!.request;
      const packet = nativeCurrentPacket(request.native!)!.packet;
      const window = packet.userHistoryWindow as {
        entries: Array<{ id: string; artifactHash: string }>;
      };
      const item = window.entries[0]!;
      expect(item.artifactHash).toBe(turns[0]!.artifactHash);
      expect(JSON.stringify(packet)).toContain(turns.at(-1)!.text);
      const advertised = advertisedNativeControls(request.native);
      expect(advertised).toContain(NATIVE_HISTORY_FUNCTION);
      const recall = nativeToolProposal(
        {
          version: 1,
          provider: 'openai',
          items: [],
          calls: [
            {
              id: 'c1',
              providerId: 'c1',
              name: NATIVE_HISTORY_FUNCTION,
              arguments: { source: 'message:' + item.id },
            },
          ],
        },
        request.prompt,
        false,
        advertised,
      )!;
      expect(recall.recallSources).toMatchObject([
        { id: item.id, expectedArtifactHash: item.artifactHash, offsetBytes: 0 },
      ]);
      f.settle(issued, recall);
      const next = nativeCurrentPacket(f.issue().execution!.request.native!)!.packet;
      expect(next.sourceRecallPages).toMatchObject([
        {
          id: item.id,
          artifactHash: item.artifactHash,
          content: expect.stringContaining('前提0'),
          nextOffsetBytes: expect.any(Number),
        },
      ]);
    } finally {
      f.artifacts.close();
      f.close();
    }
  });
});
