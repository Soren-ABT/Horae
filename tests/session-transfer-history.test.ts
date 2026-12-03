import { afterEach, expect, it } from 'vitest';
import type { UserMessageRecord } from '../packages/contracts/src/user-task.js';
import { USER_TASK_LIMITS } from '../packages/contracts/src/user-task-shared.js';
import { exportSessionArchive } from '../packages/kernel/src/session-transfer.js';
import { exportSessionBundle, readSessionBundle } from '../packages/kernel/src/session-bundle.js';
import { CompanionAuthority } from '../packages/kernel/src/companion-state.js';
import type { CompanionView } from '../packages/contracts/src/companion.js';
import { publicSessionHistory } from '../packages/kernel/src/session-public-history.js';
import { readSessionMessages } from '../packages/kernel/src/session-message-page.js';
import { readSessionInfo } from '../packages/kernel/src/session-read.js';
import { readSessionCheckpoints } from '../packages/kernel/src/session-rewind.js';
import { branchFixture } from './helpers/backend-branches.js';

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
    expect(readSessionInfo(h.store, { taskId: h.taskId })).toBeNull();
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
