import { afterEach, expect, it } from 'vitest';
import type { UserMessageRecord } from '../packages/contracts/src/user-task.js';
import { USER_TASK_LIMITS } from '../packages/contracts/src/user-task-shared.js';
import { exportSessionArchive } from '../packages/kernel/src/session-transfer.js';
import { exportSessionBundle, readSessionBundle } from '../packages/kernel/src/session-bundle.js';
import { CompanionAuthority } from '../packages/kernel/src/companion-state.js';
import type { CompanionView } from '../packages/contracts/src/companion.js';
import { publicSessionHistory } from '../packages/kernel/src/session-public-history.js';
import { readSessionMessages } from '../packages/kernel/src/session-message-page.js';
import {
  readSessionInfo,
  readSessionRunResult,
  readSessionRunEvents,
} from '../packages/kernel/src/session-read.js';
import { unexecutedToolMessage } from '../packages/kernel/src/text-tool-proposal.js';
import { HistoricalToolOutcome } from '../packages/kernel/src/historical-tool-outcome.js';
import { readSessionCheckpoints } from '../packages/kernel/src/session-rewind.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((fixture) => fixture.close()));

function history() {
  const fixture = branchFixture();
  fixtures.push(fixture);
  const { store, taskId, artifacts, engine } = fixture;
  const artifactHash = artifacts.put('public answer').hash;
  const message = (id: string, sequence: number, options: Partial<UserMessageRecord> = {}) =>
    store.putRecord('user-message', id, {
      id,
      taskId,
      sequence,
      role: 'assistant',
      inputVersion: 1,
      contractVersion: 1,
      artifactHash,
      operationId: null,
      turnId: null,
      kind: 'answer',
      ...options,
    } satisfies UserMessageRecord);
  return {
    fixture,
    engine,
    store,
    message,
    taskId,
    artifacts,
    archive: () => exportSessionArchive(store, artifacts, { taskId }),
    bundle: () =>
      readSessionBundle(artifacts, exportSessionBundle(store, artifacts, { taskId }).hash),
    fork: () =>
      engine.userFork({
        requestId: 'fork-request',
        forkTaskId: 'forked',
        taskId,
        boundary: 'latest',
      }),
  };
}

function frozenAssistantReply(wire: string) {
  const h = history();
  h.fixture.start();
  const issued = h.fixture.issue();
  h.fixture.settle(issued, proposal('candidate'));
  const view = h.fixture.current();
  const turn = view.turns.at(-1)!;
  const message = view.messages.find((m) => m.turnId === turn.id)!;
  const hash = h.artifacts.put(wire).hash;
  const legacy = { ...view.run!, state: 'STOPPED', reason: 'DELIVERED' };
  h.store.putRecord('user-run', legacy.id, legacy);
  h.store.putRecord('user-turn', turn.id, {
    ...turn,
    proposalKind: null,
    responseArtifactHash: hash,
  });
  const stored = h.store.getRecord<UserMessageRecord>('user-message', message.id)!;
  h.store.putRecord('user-message', message.id, {
    ...stored,
    kind: 'answer',
    artifactHash: hash,
  });
  return { h, turn, message, hash, legacy, stored };
}

it.each([true, false])(
  'only advertises expansion when the public diagnosis matches its stored source, partial=%s',
  (partial) => {
    const diagnosis = '等待模型回复超时。';
    const raw = (partial ? diagnosis + '\n' : '') + 'x'.repeat(USER_TASK_LIMITS.excerptBytes + 5);
    const { h, turn, message, hash, stored } = frozenAssistantReply(raw);
    h.store.putRecord('user-message', message.id, {
      ...stored,
      kind: 'invalid',
      artifactHash: hash,
    });
    const result = h.store.getRecord<object>('model-result', turn.operationId);
    h.store.putRecord('model-result', turn.operationId, {
      ...result,
      taskId: h.taskId,
      failure: { code: 'TIMEOUT', status: null },
    });
    const item = h.fixture.current().messages.find((row) => row.id === message.id)!;
    expect(item.excerpt.startsWith(diagnosis)).toBe(true);
    expect(item.truncated).toBe(partial);
    if (!partial) expect(item.excerpt).toBe(diagnosis);
    expect(h.artifacts.read(hash).toString() === raw).toBe(true);
  },
);

const listMessage = '我先读取 kernel 头文件，确认计算逻辑。';
const listWire = JSON.stringify({
  ...proposal('tool', listMessage),
  toolCall: { name: 'workspace.list', arguments: { limit: 10, cursor: 0 } },
});
const searchMessage = '我会先核对几篇经典论文的正式出处，然后撰写可直接编译的 LaTeX 综述。';
const searchWire = JSON.stringify({
  ...proposal('tool', searchMessage.replace('我会先', '我先')),
  tool: { name: 'net.search', arguments: { query: 'LeNet AlexNet VGG ResNet', limit: 5 } },
});

function frozenToolNote(wire: string) {
  const { h, turn, message, hash, stored } = frozenAssistantReply(wire);
  const recorded = { ...stored, kind: 'tool' as const, artifactHash: hash };
  h.store.putRecord('user-message', message.id, recorded);
  h.store.putRecord('user-turn', turn.id, { ...turn, proposalKind: 'tool' });
  const model = h.store.getRecord<{ request: object }>('model-execution', turn.operationId)!;
  h.store.putRecord('model-execution', turn.operationId, {
    ...model,
    request: { ...model.request, native: {} },
  });
  const completed = h.store.getRecord<object>('model-result', turn.operationId);
  h.store.putRecord('model-result', turn.operationId, {
    ...completed,
    taskId: h.taskId,
    nativeCompletionHash: h.artifacts.put(JSON.stringify({ calls: [{ id: 'actual' }] })).hash,
    responseArtifactHash: hash,
  });
  return { h, message, hash, recorded };
}

it.each(['reply', 'tool-commentary'] as const)(
  'identifies the projected body of a long historical %s without rewriting its source',
  (bodyProjection) => {
    const visible = '🌿'.repeat(2147) + ' No test results recorded.';
    const wire =
      bodyProjection === 'reply'
        ? JSON.stringify(proposal('candidate', visible))
        : visible +
          '\n\n' +
          JSON.stringify({
            ...proposal('tool', visible),
            toolCall: { name: 'workspace.list', arguments: { limit: 10, cursor: 0 } },
          });
    const { h, message, hash } =
      bodyProjection === 'reply' ? frozenAssistantReply(wire) : frozenToolNote(wire);
    const row = h.fixture.current().messages.find((m) => m.id === message.id)!;
    expect(row.excerpt === '🌿'.repeat(2048)).toBe(true);
    expect(row.truncated).toBe(true);
    expect(row.bodyProjection).toBe(bodyProjection);
    expect(row.artifactHash).toBe(hash);
    expect(h.artifacts.read(hash).toString() === wire).toBe(true);
    expect(h.archive().transcript.messages.at(-1)?.text === visible).toBe(true);
  },
);

it('does not copy the JSON mirror of a real native call into forks, archives or recall', () => {
  const { h, message, hash, recorded } = frozenToolNote(listWire);
  const projection = new HistoricalToolOutcome(h.store, h.artifacts, h.taskId);
  const visible = h.archive().transcript.messages.at(-1)?.text;
  expect(visible).toBeTruthy();
  expect(visible).not.toContain('arguments');
  expect(h.fixture.current().messages.find((m) => m.id === message.id)).toMatchObject({
    kind: 'tool',
    excerpt: visible,
    truncated: false,
  });
  const [recalled] = projection.context([recorded], h.artifacts);
  expect(recalled?.kind).toBe('tool');
  expect(h.artifacts.read(recalled!.artifactHash).toString()).toBe(visible);
  expect(projection.message({ ...recorded, role: 'user' })).toBeUndefined();
  h.fork();
  expect(
    readSessionMessages(h.store, h.artifacts, { taskId: 'forked' }).messages.at(-1)?.text,
  ).toBe(visible);
  expect(h.artifacts.read(hash).toString()).toBe(listWire);
});

it.each([
  [
    'fenced example with similar narration',
    [searchMessage, '```json', searchWire, '```'].join('\n'),
  ],
  [
    'nested example',
    listWire + '以下是一个嵌套示例。' + JSON.stringify({ example: JSON.parse(searchWire) }),
  ],
  ['sample array', listWire + '也可保存为数组。' + JSON.stringify([JSON.parse(searchWire)])],
])('retains a %s in the public transcript', (_shape, wire) => {
  const { h, legacy } = frozenAssistantReply(wire);
  const ref = { taskId: h.taskId, runId: legacy.id };
  expect(readSessionRunResult(h.store, h.artifacts, ref)).toMatchObject({
    run: { reason: 'DELIVERED' },
    lastMessage: { text: wire },
  });
  expect(h.archive().transcript.messages.at(-1)?.text).toBe(wire);
  expect(h.store.recordsForTask('user-tool-request', h.taskId)).toHaveLength(0);
});

it.each([
  ['standalone envelope', '', listWire],
  ['escaped tool kind', listMessage, listWire.replace('"tool"', '"\\u0074ool"')],
  [
    'tool with a conflicting kind',
    listMessage,
    listWire.replace('"kind":"tool"', '"kind":"tool","k\\u0069nd":"candidate"'),
  ],
  ['commentary and repeated envelope', listMessage, listWire],
  ['near repetition before a search', searchMessage, searchWire],
  ['pair of requests without opening prose', '', listWire + searchMessage + searchWire],
  [
    'pair of requests joined without line breaks',
    listMessage,
    listWire + searchMessage + searchWire,
  ],
  [
    'pair of requests separated by prose',
    listMessage,
    [listWire, searchMessage, searchWire].join('\n\n'),
  ],
])(
  'projects a frozen legacy %s consistently without dispatching or rewriting its receipts',
  (_shape, prefix, body) => {
    const wire = prefix ? prefix + '\n\n' + body : body;
    const { h, turn, message, hash, legacy, stored } = frozenAssistantReply(wire);
    const ref = { taskId: h.taskId, runId: legacy.id };
    const outcome = { reason: 'MODEL_TOOL_PROTOCOL_ERROR', outcome: 'FAILED' };
    expect(h.fixture.current().messages.find((m) => m.id === message.id)).toMatchObject({
      kind: 'invalid',
      excerpt: unexecutedToolMessage,
    });
    for (const lookup of [{ taskId: h.taskId }, { title: h.engine.view(h.taskId).task.title }])
      expect(readSessionInfo(h.store, h.artifacts, lookup)?.run).toMatchObject(outcome);
    expect(readSessionRunResult(h.store, h.artifacts, ref)).toMatchObject({
      run: outcome,
      lastMessage: { text: unexecutedToolMessage },
    });
    const page = readSessionRunEvents(h.store, h.artifacts, { ...ref, after: 0 });
    expect(page.run).toMatchObject(outcome);
    expect(page.events).toContainEqual(
      expect.objectContaining({
        type: 'message',
        message: expect.objectContaining({ text: unexecutedToolMessage }),
      }),
    );
    expect(
      readSessionMessages(h.store, h.artifacts, { taskId: h.taskId }).messages.at(-1)?.text,
    ).toBe(unexecutedToolMessage);
    expect(h.archive().transcript.messages.at(-1)?.text).toBe(unexecutedToolMessage);
    for (const query of ['workspace.list', 'net.search', 'AlexNet'])
      expect(h.engine.queryUserMessages({ taskId: h.taskId, query }).items).toHaveLength(0);
    expect(() =>
      h.engine.openUserMessageSearchSource({
        source: {
          kind: 'MESSAGE',
          taskId: h.taskId,
          messageId: message.id,
          sequence: stored.sequence,
          artifactHash: hash,
        },
      }),
    ).toThrow(expect.objectContaining({ code: 'MESSAGE_SEARCH_SOURCE_CHANGED' }));
    const bundle = h.bundle();
    expect(h.artifacts.read(bundle.messages.at(-1)!.artifactHash).toString()).toBe(
      unexecutedToolMessage,
    );
    expect(bundle.executionSources[0]?.turns.at(-1)?.responseHash).toBe(hash);
    const companion = new CompanionAuthority(
      h.store,
      h.artifacts,
      (action) => h.store.transaction(action),
      h.engine,
    );
    const { code } = companion.admin({ action: 'pair', taskId: h.taskId }) as { code: string };
    const { token } = companion.device({ action: 'redeem', code }) as { token: string };
    const paired = companion.device({ action: 'view', token, after: 0 }) as CompanionView;
    expect(paired.messages.at(-1)?.text).toBe(unexecutedToolMessage);
    h.fork();
    expect(
      readSessionMessages(h.store, h.artifacts, { taskId: 'forked' }).messages.at(-1)?.text,
    ).toBe(unexecutedToolMessage);
    expect(h.artifacts.read(hash).toString()).toBe(wire);
    expect(h.store.getRecord('user-run', legacy.id)).toEqual(legacy);
    expect(h.store.recordsForTask('user-tool-request', h.taskId)).toHaveLength(0);
    const projection = () => new HistoricalToolOutcome(h.store, h.artifacts, h.taskId);
    const answer = { ...stored, kind: 'answer' as const };
    const ranges = { readRange: h.artifacts.readRange.bind(h.artifacts) };
    expect(new HistoricalToolOutcome(h.store, ranges, h.taskId).message(answer)).toBe(
      unexecutedToolMessage,
    );
    expect(projection().message({ ...answer, role: 'user' })).toBeUndefined();
    expect(projection().message({ ...answer, operationId: 'another-operation' })).toBeUndefined();
    h.store.putRecord('user-tool-request', 'elsewhere', {
      id: 'elsewhere',
      taskId: 'another-session',
      sourceTurnId: turn.id,
    });
    expect(projection().message(answer)).toBe(unexecutedToolMessage);
    const model = h.store.getRecord<{ request: object }>('model-execution', turn.operationId)!;
    h.store.putRecord('model-execution', turn.operationId, {
      ...model,
      request: { ...model.request, native: {} },
    });
    expect(projection().message(answer)).toBe(prefix ? unexecutedToolMessage : undefined);
    const completed = h.store.getRecord<object>('model-result', turn.operationId);
    const nativeCompletionHash = h.artifacts.put(
      JSON.stringify({ calls: [{ id: 'actual-call' }] }),
    ).hash;
    h.store.putRecord('model-result', turn.operationId, {
      ...completed,
      taskId: h.taskId,
      nativeCompletionHash,
    });
    expect(projection().message(answer)).toBeUndefined();
    h.store.putRecord('model-execution', turn.operationId, model);
    h.store.putRecord('user-tool-request', 'actual', {
      id: 'actual',
      taskId: h.taskId,
      sourceTurnId: turn.id,
    });
    expect(projection().message(answer)).toBeUndefined();
  },
);

it('uses public source turns and physical message IDs for exports, forks and paired observers', () => {
  const h = history();
  const secret = h.artifacts.put('private report scratchpad').hash;
  const request = h.artifacts.put('public request provenance').hash;
  h.store.putRecord('user-turn', 'report-turn', {
    id: 'report-turn',
    taskId: h.taskId,
    runId: 'report-run',
    operationId: 'op',
    ordinal: 1,
    status: 'SETTLED',
    requestArtifactHash: request,
    responseArtifactHash: null,
    dialogueReportWorkUnitId: '',
    legacyDialogueReportWorkUnitId: 'older-report',
  });
  h.message('visible-user', 1, { role: 'user', kind: 'supplement' });
  h.message('control-only', 2, {
    role: 'user',
    kind: 'supplement',
    internal: true,
    artifactHash: secret,
  });
  h.message('legacy-work', 3, {
    kind: 'progress',
    turnId: 'report-turn',
    operationId: 'op',
    artifactHash: secret,
  });
  h.message('wrong-row', 4, { id: 'other-id', artifactHash: secret });
  h.message('private-unit', 5, { reasoningWorkUnitId: 'scope', artifactHash: secret });
  h.message('delivered-report', 6, { kind: 'answer', turnId: 'report-turn', operationId: 'op' });
  h.message('imported-answer', 7);
  const ids = ['visible-user', 'delivered-report', 'imported-answer'];
  expect(
    readSessionMessages(h.store, h.artifacts, { taskId: h.taskId, afterSequence: 0 }).messages.map(
      (row) => row.id,
    ),
  ).toEqual(ids);
  expect.soft(h.archive().transcript.messages.map((row) => row.sequence)).toEqual([1, 6, 7]);
  expect.soft(h.bundle().executionSources[0]?.messages.map((row) => row.id)).toEqual(ids);
  expect.soft(publicSessionHistory(h.store, h.taskId, 'fork').map((row) => row.id)).toEqual(ids);
  const companion = new CompanionAuthority(
    h.store,
    h.artifacts,
    (action) => h.store.transaction(action),
    h.engine,
  );
  const { code } = companion.admin({ action: 'pair', taskId: h.taskId }) as { code: string };
  const { token } = companion.device({ action: 'redeem', code }) as { token: string };
  const view = companion.device({ action: 'view', token, after: 0 }) as CompanionView;
  expect.soft(view.messages.map((row) => row.id)).toEqual(ids);
  expect(view.messages.some((row) => row.text === 'private report scratchpad')).toBe(false);
});

it('replays knowledge, rejected and delegated calls with their actual outcome and run ownership', () => {
  const h = history();
  h.fixture.start();
  const issued = h.fixture.issue();
  const turn = issued.execution!.turnId!;
  const runId = h.fixture.current().run!.id;
  for (const [id, name] of [
    ['read', 'knowledge.read'],
    ['child-call', 'agent.delegate'],
    ['bad', 'workspace.read'],
  ]) {
    h.store.putRecord('user-tool-request', id!, {
      id,
      taskId: h.taskId,
      sourceTurnId: turn,
      call: { name },
    });
  }
  h.store.putRecord('subagent', 'child', {
    id: 'child',
    taskId: h.taskId,
    toolRequestId: 'child-call',
  });
  h.store.putRecord('subagent', 'foreign', {
    id: 'foreign',
    taskId: 'other',
    toolRequestId: 'child-call',
  });
  for (const [type, detail] of [
    ['UserKnowledgeToolReleased', { requestId: 'read', name: 'knowledge.read' }],
    ['UserKnowledgeToolSettled', { requestId: 'read', status: 'OK', current: false }],
    ['UserToolDenied', { requestId: 'bad', reason: 'INVALID_REQUEST' }],
    ['SubagentStarted', { subagentId: 'child', requestId: 'child-call' }],
    ['SubagentSettled', { subagentId: 'foreign', state: 'SUCCEEDED' }],
    ['SubagentSettled', { subagentId: 'child', state: 'CANCELLED' }],
  ] as const)
    h.store.appendEvent({ taskId: h.taskId, type, payload: { detail } });
  const { events } = readSessionRunEvents(h.store, h.artifacts, {
    taskId: h.taskId,
    runId,
    after: 0,
  });
  expect(
    events.flatMap((event) =>
      event.type === 'tool.started'
        ? [[event.toolId, event.name]]
        : event.type === 'tool.finished'
          ? [[event.toolId, event.status]]
          : [],
    ),
  ).toEqual([
    ['read', 'knowledge.read'],
    ['read', 'STALE'],
    ['bad', 'DENIED'],
    ['child-call', 'agent.delegate'],
    ['child-call', 'CANCELLED'],
  ]);
});

it('pages the goal and every UTF-8 byte of a long imported message across character boundaries', () => {
  const h = history();
  const original = '\uFEFF' + 'x'.repeat(65532) + '🌿' + '中'.repeat(24000);
  h.message('large', 4, { artifactHash: h.artifacts.put(original).hash });
  h.message('later', 9);
  const page = (options: { cursor?: string; afterSequence?: number; limit?: number } = {}) =>
    readSessionMessages(h.store, h.artifacts, { taskId: h.taskId, ...options });
  const initial = page({ limit: 1 });
  expect(initial.messages).toMatchObject([
    {
      id: h.taskId,
      sequence: 0,
      role: 'user',
      truncated: false,
      byteOffset: 0,
      text: 'Inspect the supplied source.',
    },
  ]);
  const first = page({ cursor: initial.nextCursor!, limit: 1 });
  expect(first.messages[0]).toMatchObject({
    id: 'large',
    byteOffset: 0,
    byteLength: Buffer.byteLength(original),
    truncated: true,
  });
  const second = page({ cursor: first.nextCursor! });
  const third = page({ cursor: second.nextCursor! });
  const parts = [...first.messages, ...second.messages, ...third.messages].filter(
    (m) => m.id === 'large',
  );
  expect(parts.map((m) => m.text).join('')).toBe(original);
  expect(parts.map((m) => m.byteOffset)).toEqual([
    0,
    Buffer.byteLength(parts[0]!.text),
    Buffer.byteLength(parts[0]!.text + parts[1]!.text),
  ]);
  expect(third.messages.at(-1)?.id).toBe('later');
  expect(third.nextCursor).toBeNull();
  expect(page({ afterSequence: 9 })).toMatchObject({ messages: [], nextCursor: null });
  expect(() => page({ cursor: first.nextCursor!, afterSequence: 4 })).toThrow();
  expect(() => page({ cursor: 'malformed' })).toThrow(
    expect.objectContaining({ code: 'INVALID_SESSION_CURSOR' }),
  );
  expect(() =>
    readSessionMessages(h.store, h.artifacts, { taskId: 'elsewhere', cursor: first.nextCursor! }),
  ).toThrow(expect.objectContaining({ code: 'INVALID_SESSION_CURSOR' }));
  h.message('large', 4, { artifactHash: h.artifacts.put('replacement').hash });
  expect(() => page({ cursor: first.nextCursor! })).toThrow(
    expect.objectContaining({ code: 'SESSION_HISTORY_CHANGED' }),
  );
});

it('fits escaped text to the wire budget and resumes at the first unreturned message', () => {
  const h = history();
  const hash = h.artifacts.put('\u0001'.repeat(65536)).hash;
  for (let i = 1; i <= 4; i++) h.message('escaped-' + i, i, { artifactHash: hash });
  let page = readSessionMessages(h.store, h.artifacts, { taskId: h.taskId });
  const sequences: number[] = [];
  for (;;) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(512 * 1024);
    sequences.push(...page.messages.map((m) => m.sequence));
    if (!page.nextCursor) break;
    page = readSessionMessages(h.store, h.artifacts, { taskId: h.taskId, cursor: page.nextCursor });
  }
  expect(sequences).toEqual([0, 1, 2, 3, 4]);
});

it.each(['task', 'user-root'] as const)(
  'checks the physical %s owner before returning a session or its history',
  (kind) => {
    const h = history();
    const original = h.store.getRecord<Record<string, unknown>>(kind, h.taskId)!;
    h.store.putRecord(kind, h.taskId, {
      ...original,
      [kind === 'task' ? 'id' : 'taskId']: 'other',
    });
    expect(readSessionInfo(h.store, h.artifacts, { taskId: h.taskId })).toBeNull();
    for (const read of [
      h.archive,
      h.bundle,
      () => readSessionCheckpoints(h.store, h.artifacts, { taskId: h.taskId }),
      () => readSessionMessages(h.store, h.artifacts, { taskId: h.taskId }),
    ])
      expect(read).toThrow(expect.objectContaining({ code: 'SESSION_NOT_FOUND' }));
  },
);

it('exports all public messages and real source positions even when private record IDs sort first', () => {
  const h = history();
  h.store.transaction(() => {
    for (let i = 0; i < 2003; i++)
      h.message('a-' + i, i + 2, i % 2 ? { internal: true } : { reasoningWorkUnitId: 'private' });
    h.message('z-second', 2005);
    h.message('z-first', 1);
  });
  const sequences = [1, 2005];
  expect.soft(h.archive().transcript.messages.map((m) => m.sequence)).toEqual(sequences);
  const bundle = h.bundle();
  expect.soft(bundle.messages.map((m) => m.sequence)).toEqual(sequences);
  expect(bundle.executionSources[0]?.messages.map((m) => m.id)).toEqual(['z-first', 'z-second']);
  h.message('z-last-private', 2006, { internal: true, attachmentAssociationId: 'f'.repeat(64) });
  expect(() => h.archive()).toThrow(
    expect.objectContaining({ code: 'SESSION_ARCHIVE_ATTACHMENTS' }),
  );
});

it('retains native attachments on public targets after a large private history and checks message ownership', () => {
  const h = history();
  const original = h.artifacts.put('selected original');
  const item = {
    id: 'file',
    fileName: 'note.txt',
    originalHash: original.hash,
    originalSize: original.size,
    binding: {
      collectionId: 'library',
      generationHash: original.hash,
      catalogHash: original.hash,
      documentIds: [original.hash],
    },
    document: {
      id: original.hash,
      path: 'note.txt',
      title: 'note.txt',
      artifactHash: original.hash,
      size: original.size,
      mediaType: 'text/plain',
      provenance: 'user-imported-text',
      extractor: 'utf8-identity-v1',
    },
  };
  const attach = (id: string, messageId: string) =>
    h.store.putRecord('task-attachment', id, {
      id,
      taskId: h.taskId,
      target: { kind: 'MESSAGE', messageId },
      state: 'ACTIVE',
      createdAt: '2025-01-01T00:00:00.000Z',
      authorizationVersion: 1,
      artifactHash: original.hash,
      items: [item],
      selections: [
        { requestId: 'selection', manifestHash: original.hash, selectedItemIds: ['file'] },
      ],
    });
  const publicId = 'f'.repeat(64);
  h.store.transaction(() => {
    for (let i = 0; i < 2003; i++) {
      const id = 'private-' + i;
      h.message(id, i + 1, { internal: true, role: 'user' });
      attach(i.toString(16).padStart(64, '0'), id);
    }
    h.message('public', 2004, { role: 'user', attachmentAssociationId: publicId });
    attach(publicId, 'public');
  });
  expect(h.bundle().attachments).toMatchObject([
    { sequence: 2004, items: [{ originalHash: original.hash }] },
  ]);
  h.message('misdirected', 2005, { role: 'user', attachmentAssociationId: publicId });
  expect(() => h.bundle()).toThrow(expect.objectContaining({ code: 'SESSION_BUNDLE_INVALID' }));
});

it('refuses an over-capacity public history without publishing a truncated transcript or child', () => {
  const h = history();
  h.store.transaction(() => {
    for (let i = 1; i <= USER_TASK_LIMITS.messages + 1; i++) h.message('public-' + i, i);
  });
  expect
    .soft(() => h.archive())
    .toThrow(expect.objectContaining({ code: 'SESSION_ARCHIVE_LIMIT' }));
  expect.soft(() => h.bundle()).toThrow(expect.objectContaining({ code: 'SESSION_BUNDLE_LIMIT' }));
  expect(() => h.fork()).toThrow(expect.objectContaining({ code: 'FORK_HISTORY_LIMIT' }));
  expect(h.store.getRecord('task', 'forked')).toBeUndefined();
});

it.each(['candidate', 'proposal', 'needs_input'])(
  'projects only the public portion of a legacy fenced %s through all readers',
  (kind) => {
    const visible = '老会话的公开结果。';
    const wire = [
      '\x60\x60\x60json',
      JSON.stringify({
        version: 1,
        kind,
        message: visible,
        frontier: { summary: 'PRIVATE_FIELD_038', nextSteps: [] },
      }),
      '\x60\x60\x60',
    ].join('\n');
    const { h, legacy, message, hash } = frozenAssistantReply(wire);
    const ref = { taskId: h.taskId, runId: legacy.id };
    expect(h.fixture.current().messages.find((m) => m.id === message.id)).toMatchObject({
      kind: 'answer',
      excerpt: visible,
    });
    expect(
      readSessionMessages(h.store, h.artifacts, { taskId: h.taskId }).messages.at(-1)?.text,
    ).toBe(visible);
    expect(readSessionRunResult(h.store, h.artifacts, ref).lastMessage?.text).toBe(visible);
    expect(h.archive().transcript.messages.at(-1)?.text).toBe(visible);
    expect(
      h.engine.queryUserMessages({ taskId: h.taskId, query: 'PRIVATE_FIELD_038' }).items,
    ).toHaveLength(0);
    const results = h.engine.queryUserMessages({ taskId: h.taskId, query: '公开结果' }).items;
    expect(results).toHaveLength(1);
    expect(h.engine.openUserMessageSearchSource({ source: results[0]!.source }).text).toBe(visible);
    const bundle = h.bundle();
    expect(h.artifacts.read(bundle.messages.at(-1)!.artifactHash).toString()).toBe(visible);
    expect(h.artifacts.read(hash).toString()).toBe(wire);
    h.fork();
    expect(
      readSessionMessages(h.store, h.artifacts, { taskId: 'forked' }).messages.at(-1)?.text,
    ).toBe(visible);
  },
);
