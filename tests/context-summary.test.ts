import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeContextView } from '../packages/contracts/src/context-runtime.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { contextPacketCounts, readContextSummary } from '../packages/kernel/src/context-summary.js';
import { contextParts } from '../packages/kernel/src/context-candidates.js';
import type { UserContextPackage } from '../packages/kernel/src/user-context-types.js';
import {
  initializeDesktopMemory,
  manageGlobalMemory,
  selectGlobalMemory,
} from '../packages/kernel/src/global-memory.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { createAndStartResourceTask } from '../packages/kernel/src/task-resource-open.js';
import { stageVideoInput } from '../packages/kernel/src/video-input.js';
import { estimateModelInput } from '../packages/providers/src/input-meter.js';
import { proposal } from './helpers/backend-branches.js';
import { retentionContextFixture } from './helpers/retention-context-fixture.js';

const fixtures: ReturnType<typeof retentionContextFixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.artifacts.close();
    f.close();
  }
});
function fixture() {
  const f = retentionContextFixture();
  fixtures.push(f);
  const { store, artifacts } = f;
  initializeDesktopMemory(store, f.taskId, false);
  const profile = manageGlobalMemory(store, artifacts, {
    action: 'save',
    expectedRevision: 0,
    origin: 'manual',
    preference: { category: 'communication', text: '请保留重要的例外条件', domain: 'all' },
  }).profile;
  manageGlobalMemory(store, artifacts, {
    action: 'enable',
    expectedRevision: profile.revision,
    enabled: true,
  });
  return { ...f, summary: (taskId = f.taskId) => readContextSummary(store, artifacts, { taskId }) };
}
function openConversation(
  f: ReturnType<typeof fixture>,
  nativeTools: boolean,
  video = false,
  personal = true,
) {
  const { store, artifacts, engine, resources, owner } = f;
  resources.savePreferences({
    expectedRevision: resources.catalog().preferences.revision,
    contextManagement: false,
  });
  const model = 'offline-' + (nativeTools ? 'native' : 'text');
  resources.saveModel({
    id: model,
    apiConnectionId: 'retention-api',
    model,
    maxOutputTokens: 4096,
    capabilities: { contextTokens: 262144, structuredText: true, nativeTools },
  });
  const taskId = randomUUID(),
    goal = 'Inspect the report in detail.';
  if (video) {
    const file = artifacts.put('synthetic media for the local meter');
    stageVideoInput(store, artifacts, owner, {
      taskId,
      inputVersion: 1,
      promptHash: artifacts.put(goal).hash,
      mimeType: 'video/mp4',
      strategy: 'frames',
      artifactHash: file.hash,
      size: file.size,
      durationMs: 1500,
      frames: [
        { artifactHash: artifacts.put('sample').hash, timestampMs: 250, width: 128, height: 192 },
      ],
    });
  }
  store.transaction(() =>
    createAndStartResourceTask(
      engine,
      new NavigationAuthority(store, artifacts, owner),
      {
        taskId,
        requestId: randomUUID(),
        goal,
        strategy: 'SINGLE',
        pinnedModelEntryId: model,
        autoReasoning: false,
      },
      new ApprovalAuthority(store, { task: (id) => engine.view(id).task }),
      resources,
    ),
  );
  if (personal) initializeDesktopMemory(store, taskId, false);
  return {
    taskId,
    model,
    summary: () => f.summary(taskId),
    issue: () => f.issue(taskId).execution!,
  };
}

describe('main-model context summary', () => {
  it('leaves unmarked resource chats out of personal memory even when the global switch is on', () => {
    const f = fixture();
    const chat = openConversation(f, true, false, false);
    expect(chat.summary().scope.paused).toBe(true);
    expect(JSON.stringify(chat.issue().request)).not.toContain('请保留重要的例外条件');
    expect(chat.summary().latest!.globalEntries).toBe(0);
  });
  it.each([true, false])(
    'reads the last prepared resource-backed conversation with native tools %s',
    (native) => {
      const f = fixture();
      const chat = openConversation(f, native);
      expect(chat.summary().latest).toBeNull();
      expect(selectGlobalMemory(f.store, chat.taskId, 'general')?.entries).toHaveLength(1);
      const execution = chat.issue();
      expect(!!execution.request.native).toBe(native);
      expect(JSON.stringify(execution.request)).toContain('请保留重要的例外条件');
      const summary = chat.summary();
      expect(summary.latest).toMatchObject({
        model: chat.model,
        architecture: 'SINGLE',
        status: 'ADMITTED',
        ordinal: 1,
        globalEntries: 1,
        managed: false,
        summarizedMessages: 0,
        inputCeiling: 262144,
        outputReserve: 4096,
        inputEstimate: estimateModelInput(execution.request).inputTokens,
        packetBytes: Buffer.byteLength(execution.request.prompt),
      });
      expect(JSON.stringify(summary)).not.toMatch(
        /请保留重要的例外条件|credentialRef|Inspect the report/,
      );
      manageGlobalMemory(f.store, f.artifacts, {
        action: 'scope',
        taskId: chat.taskId,
        expectedRevision: 0,
        paused: true,
      });
      expect(chat.summary().scope.paused).toBe(true);
      expect(chat.summary().latest!.globalEntries).toBe(1);
      expect(selectGlobalMemory(f.store, chat.taskId, 'general')).toBeUndefined();
      expect(f.summary().latest).toBeNull();
    },
  );

  it('distinguishes a bound nonterminal context refusal from reported usage and unrelated results', () => {
    const f = fixture();
    const chat = openConversation(f, true);
    const { taskId, operationId } = chat.issue();
    const result = {
      taskId,
      operationId,
      hasErrors: true,
      contextWindowExceeded: true,
      terminal: false,
      nativeUsage: { input_tokens: 9000, output_tokens: 4 },
    };
    for (const identity of [{ taskId: randomUUID() }, { operationId: randomUUID() }]) {
      f.store.putRecord('model-result', operationId, { ...result, ...identity });
      expect(chat.summary().latest?.contextLimited).toBeUndefined();
    }
    f.store.putRecord('model-result', operationId, result);
    const { latest } = chat.summary();
    expect(latest?.contextLimited).toBe(true);
    expect(latest?.reported).toBeUndefined();
    expect(latest?.outputLimited).toBeUndefined();
  });

  it('meters video frames attached after the initial runtime view', () => {
    const f = fixture(),
      chat = openConversation(f, true, true);
    const execution = chat.issue();
    expect(execution.request.video?.frames).toHaveLength(1);
    const view = f.store.getRecord<RuntimeContextView>(
      'runtime-context-view',
      execution.operationId,
    )!;
    const meter = estimateModelInput(execution.request);
    expect(meter.inputTokens).toBeGreaterThan(view.inputTokens);
    expect(chat.summary().latest).toMatchObject({
      inputBytes: meter.inputBytes,
      inputEstimate: meter.inputTokens,
      outputReserve: meter.outputReserve,
      inputCeiling: 262144,
    });
  });

  it('distinguishes indexed user originals from loaded messages and optional preferences', () => {
    const f = fixture(),
      chat = openConversation(f, true);
    const taskId = chat.taskId;
    const revision = () => f.engine.view(taskId).task.revision;
    f.engine.userPause({ taskId, expectedRevision: revision() });
    const body = '汉'.repeat(3000);
    const count = Math.ceil(262_144 / Buffer.byteLength(body)) + 6;
    for (let index = 0; index < count; index++)
      f.engine.userAppend({
        taskId,
        expectedRevision: revision(),
        message: '历史消息' + index + body,
      });
    f.start(taskId);
    const issued = chat.issue();
    const summary = chat.summary();
    expect(summary.enabled).toBe(true);
    expect(summary.latest!.omittedUsers).toBeGreaterThan(0);
    expect(summary.latest!.includedMessages + summary.latest!.omittedUsers).toBe(count);
    expect(summary.latest!.omittedMessages).toBe(summary.latest!.omittedUsers);
    const { packet } = contextParts({ prompt: issued.request.prompt });
    expect(packet.historyDigest?.entries.length).toBeGreaterThan(0);
    expect(summary.latest!.summarizedMessages).toBe(packet.historyDigest.entries.length);
    expect(summary.latest!.summarizedMessages).toBeLessThanOrEqual(summary.latest!.omittedMessages);
    expect(summary.latest!.globalEntries).toBe(0);
    expect(summary.latest!.packetBytes).toBeLessThanOrEqual(summary.latest!.packetLimit);
    expect(issued.request.prompt).toContain('历史消息' + (count - 1));
    expect(JSON.stringify(summary)).not.toContain('历史消息');
  });

  it('counts distinct locally summarized history only while originals are absent from the final packet', () => {
    const f = fixture(),
      chat = openConversation(f, false);
    const issued = chat.issue();
    const { manifest } = JSON.parse(
      f.artifacts.read(issued.contextArtifactHash!).toString('utf8'),
    ) as UserContextPackage;
    manifest.sourceRefs = ['direct', 'managed', 'recalled', 'partial', 'summarized', 'missing'].map(
      (id) => ({
        id,
        artifactHash: 'hash-' + id,
        textHash: 'text-' + id,
        inputVersion: 1,
        contractVersion: 1,
      }),
    );
    const ids = [
      'direct',
      'managed',
      'recalled',
      'partial',
      'summarized',
      'summarized',
      'other-task',
    ];
    const counts = contextPacketCounts(manifest, {
      messages: [{ id: 'direct' }],
      historyDigest: { entries: ids.map((id) => ({ id })) },
      managedContext: {
        blocks: [{ kind: 'message', id: 'message:managed', representation: 'ORIGINAL' }],
      },
      sourceRecallPages: [
        { kind: 'message', id: 'recalled', offsetBytes: 0, nextOffsetBytes: null },
        { kind: 'message', id: 'partial', offsetBytes: 0, nextOffsetBytes: 12 },
      ],
    });
    expect(counts).toMatchObject({
      includedMessages: 3,
      omittedMessages: 3,
      summarizedMessages: 2,
      managed: true,
    });
    expect(contextPacketCounts(manifest, {}).summarizedMessages).toBe(0);
    expect(chat.summary().latest!.summarizedMessages).toBe(0);
  });

  it.each(['OMIT', 'REFERENCE', 'ORIGINAL'] as const)(
    'counts actual managed originals after %s',
    (mode) => {
      const f = fixture();
      const manage = (id?: string) => {
        const prepared = f.next();
        const issued = f.engine.contextNext({
          taskId: f.taskId,
          jobId: prepared.contextJobId!,
          ownerEpoch: f.task().ownerEpoch,
        });
        expect(JSON.stringify(issued.execution!.request)).not.toContain('请保留重要的例外条件');
        f.finish(issued.execution!, {
          version: 1,
          jobId: issued.job.id,
          snapshotHash: issued.job.snapshotHash,
          action: 'PROPOSE',
          selection:
            id && mode !== 'OMIT'
              ? [{ kind: 'SOURCE', blockId: 'message:' + id, representation: mode }]
              : [],
          summaries: [],
          gaps: [],
          memoryUpdates: [],
          compaction: { mode: 'KEEP' },
          reason: 'Use only required originals',
        });
      };
      manage();
      expect(f.summary().latest).toBeNull();
      const root = f.next().execution!;
      f.finish(root, proposal('candidate', 'Omit this earlier assistant result.'));
      expect(f.summary().latest).toMatchObject({
        status: 'SETTLED',
        globalEntries: 1,
        managed: true,
      });
      const prior = f.current(f.taskId).messages.find((m) => m.role === 'assistant')!;
      manageGlobalMemory(f.store, f.artifacts, {
        action: 'scope',
        taskId: f.taskId,
        expectedRevision: 0,
        paused: true,
      });
      f.engine.userAppend({
        taskId: f.taskId,
        expectedRevision: f.task().revision,
        message: 'Continue with the new input.',
      });
      f.start(f.taskId);
      manage(prior.id);
      expect(f.summary().latest!.ordinal).toBe(1);
      const second = f.next().execution!;
      expect(second.request.prompt.includes('Omit this earlier assistant result.')).toBe(
        mode === 'ORIGINAL',
      );
      expect(second.request.prompt).not.toContain('请保留重要的例外条件');
      expect(f.summary().latest).toMatchObject({
        model: 'executor',
        status: 'ADMITTED',
        ordinal: 2,
        managed: true,
        globalEntries: 0,
        includedMessages: mode === 'ORIGINAL' ? 2 : 1,
        omittedMessages: mode === 'ORIGINAL' ? 0 : 1,
        summarizedMessages: 0,
        omittedUsers: 0,
      });
    },
  );
});
