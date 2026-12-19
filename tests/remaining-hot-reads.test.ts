import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { openStore, type Store } from '../packages/storage/src/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  publicMessagePage,
  publicMessageResults,
  recentTurnOperations,
} from '../packages/kernel/src/task-read-queries.js';
import { NetOperationAuthority } from '../packages/kernel/src/net-operations.js';
import type { UserMessageRecord } from '../packages/contracts/src/user-task.js';
import { GetUserTaskInputSchema } from '../packages/contracts/src/user-task.js';
import { branchFixture, proposal } from './helpers/backend-branches.js';
import { decisionFeedback } from '../packages/kernel/src/work-decisions.js';
import { workTiming } from '../packages/kernel/src/work-timing.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
const reopened: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  reopened.splice(0).forEach((store) => store.close());
  fixtures.splice(0).forEach((f) => f.close());
});
function fixture() {
  const f = branchFixture();
  fixtures.push(f);
  return f;
}

describe('remaining hot task reads', () => {
  it('batches only public page results for the bound task and operation', () => {
    const { store, taskId } = fixture();
    const ids = ['shown', 'other', 'mismatch', 'private', 'offpage', 'work', 'failed'];
    for (const id of ids)
      store.putRecord('model-result', id, {
        taskId: id === 'other' ? 'other-task' : taskId,
        operationId: id === 'mismatch' ? 'wrong' : id,
        ...(id === 'failed' ? { failure: { code: 'TEST_ERROR' } } : { reasoningSummary: id }),
        responseArtifactHash: 'not for display',
      });
    const prepare = vi.spyOn(store.db, 'prepare');
    const lookup = publicMessageResults(
      store,
      taskId,
      ids
        .filter((id) => id !== 'offpage')
        .map((id) => ({
          role: 'assistant' as const,
          operationId: id,
          internal: id === 'private',
          ...(id === 'work' ? { reasoningWorkUnitId: 'private' } : {}),
        })),
    );
    expect(lookup('shown')).toEqual({ taskId, reasoningSummary: 'shown' });
    expect(lookup('failed')).toEqual({ taskId, failure: { code: 'TEST_ERROR' } });
    for (const id of ['private', 'other', 'mismatch', 'offpage', 'work'])
      expect(lookup(id)).toBeUndefined();
    expect(prepare).toHaveBeenCalledTimes(1);
  });
  it('uses the first committed timing endpoint, keeps open waits and only reads timing events', () => {
    const { store, taskId } = fixture();
    const insert = store.db.prepare(
      'INSERT INTO events(task_id,type,json,created_at) VALUES(?,?,?,?)',
    );
    const append = (type: string, payload: unknown, at: number) =>
      insert.run(taskId, type, JSON.stringify(payload), at);
    store.putRecord('model-execution', 'timed', { taskId, operationId: 'timed' });
    store.putRecord('user-tool-request', 'read', { taskId, id: 'read', state: 'SUCCEEDED' });
    append('OperationAdmitted', { operationId: 'timed' }, 0);
    append('OperationAdmitted', { detail: { operationId: 'timed' } }, 1000);
    append('OperationReleased', { detail: { operationId: 'timed' } }, 15);
    insert.run('foreign-task', 'OperationSettled', '{"operationId":"timed"}', 16);
    append('UserKnowledgeToolReleased', { requestId: 'read' }, 1);
    append('UserToolReleased', { detail: { requestId: 'read' } }, 3);
    append('UserKnowledgeToolSettled', { requestId: 'read' }, 22);
    append('UserProposalRecorded', { detail: { kind: 'candidate' } }, 5);
    append('UserRunPauseRequested', {}, 6);
    append('HumanReviewRecorded', {}, 9);
    append('UserRunPauseRequested', {}, 12);
    for (let i = 0; i < 36; i++) append('WorkPlanRevised', {}, 50 + i);
    vi.spyOn(store, 'events').mockImplementation(() => {
      throw new Error('Timing loaded the whole task history');
    });
    const timing = workTiming(store, taskId);
    expect(timing.calls.find((c) => c.operationId === 'timed')).toMatchObject({
      queueMs: 15,
      executionMs: null,
      status: 'UNKNOWN',
    });
    expect(timing.tools.find((t) => t.requestId === 'read')?.elapsedMs).toBe(19);
    expect(timing.userWaits).toEqual([
      { start: 5, end: 9, kind: 'UserProposalRecorded' },
      { start: 12, end: null, kind: 'UserRunPauseRequested' },
    ]);
    expect(timing.progress.map((e) => e.at)).toEqual(Array.from({ length: 32 }, (_, i) => 54 + i));
  });

  it('orders feedback by observed decisions, excludes foreign receipts, and keeps the latest change unknown', () => {
    const f = fixture(),
      taskId = f.taskId;
    for (const [operationId, actualAction, createdSequence] of [
      ['z-first', 'READ', 10],
      ['a-second', 'VERIFY', 20],
    ] as const) {
      f.store.putRecord('work-decision', operationId, {
        taskId,
        scopeId: null,
        operationId,
        actualAction,
        createdSequence,
      });
    }
    f.store.putRecord('user-tool-request', 'other', {
      id: 'other',
      taskId: 'other-task',
      sourceOperationId: 'z-first',
      state: 'SUCCEEDED',
      resultArtifactHash: 'a'.repeat(64),
    });
    const rows = decisionFeedback(f.store, taskId);
    expect(rows.map((row) => [row.operationId, row.decisionChanged])).toEqual([
      ['z-first', true],
      ['a-second', null],
    ]);
    expect(rows[0]!.toolResults).toEqual([]);
    expect(rows[0]!.observationHashes).toEqual([]);
  });

  it('uses a recorded legacy operation settlement to order decisions without manufacturing chronology for unbound records', () => {
    const f = fixture(),
      taskId = f.taskId;
    for (const id of ['z-first', 'a-last', 'unbound'])
      f.store.putRecord('work-decision', id, {
        taskId,
        scopeId: null,
        operationId: id,
        actualAction: id === 'z-first' ? 'READ' : 'VERIFY',
      });
    for (const operationId of ['z-first', 'a-last'])
      f.store.appendEvent({
        taskId,
        type: 'OperationSettled',
        payload: { detail: { operationId } },
      });
    const changes = decisionFeedback(f.store, taskId).map((row) => [
      row.operationId,
      row.decisionChanged,
    ]);
    expect(changes).toEqual([
      ['unbound', null],
      ['z-first', true],
      ['a-last', null],
    ]);
  });

  it('recovers active domains without enumerating historical attachments, clusters, tools or delegates', () => {
    const f = fixture();
    f.store.putRecord('attachment-intake', 'terminal', { state: 'READY', ownerEpoch: 1 });
    f.store.putRecord('knowledge-pdf-import', 'terminal', { state: 'FAILED', ownerEpoch: 1 });
    f.store.putRecord('cluster-plan', 'terminal', { state: 'PAUSED' });
    f.store.putRecord('subagent', 'terminal', { settledAt: '2000-01-01T00:00:00.000Z' });
    f.store.putRecord('user-tool-request', 'terminal', { state: 'SUCCEEDED' });
    const scan = vi.spyOn(f.store, 'listRecords');
    f.engine.recoverUserRuns();
    const domains = scan.mock.calls.map(([kind]) => kind);
    for (const kind of [
      'attachment-intake',
      'knowledge-pdf-import',
      'cluster-plan',
      'subagent',
      'user-tool-request',
    ])
      expect(domains).not.toContain(kind);
  });
  it('installs indexes on an existing schema6 store without rewriting authority records', () => {
    const f = fixture();
    const data = () =>
      ['records', 'receipts', 'events', 'metadata'].map((table) =>
        f.store.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all(),
      );
    const before = data();
    f.store.db.exec(
      'DROP INDEX records_public_message_page; DROP INDEX records_inbox_task; DROP INDEX records_user_turn_page;',
    );
    f.store.close();
    const store = openStore(f.directory);
    reopened.push(store);
    expect(store.db.pragma('user_version', { simple: true })).toBe(7);
    expect(
      ['records', 'receipts', 'events', 'metadata'].map((table) =>
        store.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all(),
      ),
    ).toEqual(before);
    expect(
      publicMessagePage(store, { taskId: f.taskId, afterSequence: 0, limit: 20, latest: true })
        .totalMessages,
    ).toBe(0);
  });

  it('rolls interrupted additive index installation back and retries the unchanged data', () => {
    const f = fixture();
    f.store.db.exec(
      'DROP INDEX records_public_message_page; DROP INDEX records_inbox_task; DROP INDEX records_user_turn_page;',
    );
    f.store.db.exec('CREATE VIEW records_user_turn_page AS SELECT 1');
    f.store.close();
    expect(() => openStore(f.directory)).toThrow();
    const raw = new Database(join(f.directory, 'horae.db'));
    try {
      expect(
        raw
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('records_inbox_task','records_public_message_page')",
          )
          .all(),
      ).toEqual([]);
      expect(raw.pragma('user_version', { simple: true })).toBe(7);
      raw.exec('DROP VIEW records_user_turn_page');
    } finally {
      raw.close();
    }
    const store = openStore(f.directory);
    reopened.push(store);
    expect(store.inboxRecords(f.taskId)).toEqual([]);
  });

  it('matches legacy public pages across sequence gaps, ties, reasoning rows and empty tails', () => {
    const f = fixture();
    f.store.transaction(() => {
      for (let n = 0; n < 83; n++) {
        const id = `message-${String(n).padStart(3, '0')}`;
        f.store.putRecord('user-message', id, {
          id,
          taskId: f.taskId,
          sequence: Math.floor(n / 2) * 3,
          reasoningWorkUnitId: n % 5 === 0 ? 'private' : n % 7 === 0 ? '' : null,
        });
      }
      for (let n = 0; n < 2000; n++)
        f.store.putRecord('user-message', `other-${n}`, {
          id: `other-${n}`,
          taskId: 'other',
          sequence: n,
          reasoningWorkUnitId: null,
        });
    });
    const legacy = f.store
      .recordsForTask<UserMessageRecord>('user-message', f.taskId)
      .sort((a, b) => a.sequence - b.sequence)
      .filter((m) => !m.reasoningWorkUnitId);
    const prepare = f.store.db.prepare.bind(f.store.db);
    const statements: string[] = [];
    vi.spyOn(f.store.db, 'prepare').mockImplementation((sql: string) => {
      statements.push(sql);
      return prepare(sql);
    });
    vi.spyOn(f.store, 'recordsForTask').mockImplementation(() => {
      throw new Error('FULL_MESSAGE_ARRAY');
    });
    for (const limit of [1, 7, 20])
      for (const afterSequence of [0, 3, 49, 999]) {
        const input = { taskId: f.taskId, afterSequence, limit, latest: false };
        const all = legacy.filter((m) => m.sequence > afterSequence),
          page = all.slice(0, limit);
        const earlier = legacy.some((m) => m.sequence <= afterSequence);
        expect(publicMessagePage(f.store, input)).toEqual({
          page,
          totalMessages: legacy.length,
          messagePage: { afterSequence, atStart: !earlier, hasEarlier: earlier, latest: false },
          hasMore: all.length > page.length,
        });
      }
    for (const limit of [1, 20]) {
      const page = legacy.slice(-limit),
        earlier = legacy.length > limit;
      expect(
        publicMessagePage(f.store, { taskId: f.taskId, afterSequence: 0, limit, latest: true }),
      ).toEqual({
        page,
        totalMessages: legacy.length,
        hasMore: false,
        messagePage: {
          afterSequence: earlier ? page[0]!.sequence - 1 : 0,
          atStart: !earlier,
          hasEarlier: earlier,
          latest: true,
        },
      });
    }
    expect(
      publicMessagePage(f.store, { taskId: 'empty', afterSequence: 0, limit: 20, latest: true }),
    ).toMatchObject({
      page: [],
      totalMessages: 0,
      messagePage: { atStart: true, afterSequence: 0 },
    });
    const query = statements.find((sql) => sql.startsWith('SELECT json FROM records'))!;
    const plan = JSON.stringify(prepare(`EXPLAIN QUERY PLAN ${query}`).all(f.taskId, 0, 21));
    expect(plan).toContain('records_public_message_page');
    expect(plan).not.toContain('TEMP B-TREE');
  });

  it('walks older public pages by the actual boundary across reasoning gaps with no overlap or authority writes', () => {
    const f = fixture();
    const publicSequences = [1, ...Array.from({ length: 44 }, (_, n) => 1000 + n * 7)];
    f.store.transaction(() => {
      for (const [n, sequence] of publicSequences.entries())
        f.store.putRecord('user-message', `public-${String(n).padStart(3, '0')}`, {
          id: `public-${String(n).padStart(3, '0')}`,
          taskId: f.taskId,
          sequence,
        });
      for (let n = 2; n < 1000; n++)
        f.store.putRecord('user-message', `private-${n}`, {
          id: `private-${n}`,
          taskId: f.taskId,
          sequence: n,
          reasoningWorkUnitId: 'private',
        });
    });
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    vi.spyOn(f.store, 'recordsForTask').mockImplementation(() => {
      throw new Error('FULL_HISTORY');
    });
    let current = publicMessagePage(f.store, {
      taskId: f.taskId,
      afterSequence: 0,
      limit: 20,
      latest: true,
    });
    const pages = [current.page.map((row) => row.sequence)];
    for (let n = 0; n < 3 && current.messagePage.hasEarlier; n++) {
      current = publicMessagePage(f.store, {
        taskId: f.taskId,
        afterSequence: 0,
        beforeSequence: current.page[0]!.sequence,
        limit: 20,
        latest: false,
      });
      expect(current.page.length).toBeLessThanOrEqual(20);
      expect(current.hasMore).toBe(true);
      expect(current.totalMessages).toBe(45);
      pages.unshift(current.page.map((row) => row.sequence));
    }
    expect(pages.map((page) => page.length)).toEqual([5, 20, 20]);
    expect(pages.flat()).toEqual(publicSequences);
    expect(current.messagePage).toMatchObject({
      atStart: true,
      hasEarlier: false,
      afterSequence: 0,
      latest: false,
    });
    const empty = publicMessagePage(f.store, {
      taskId: f.taskId,
      afterSequence: 0,
      beforeSequence: 1,
      limit: 20,
      latest: false,
    });
    expect(empty).toMatchObject({ page: [], hasMore: true, messagePage: { atStart: true } });
    const future = publicMessagePage(f.store, {
      taskId: f.taskId,
      afterSequence: 0,
      beforeSequence: 99999,
      limit: 20,
      latest: false,
    });
    expect(future.hasMore).toBe(false);
    expect(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all()).toEqual(before);
    const plan = JSON.stringify(
      f.store.db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT json FROM records INDEXED BY records_public_message_page
      WHERE kind='user-message' AND COALESCE(json_extract(json,'$.reasoningWorkUnitId'),0) IN (0,'')
        AND json_extract(json,'$.taskId')=? AND json_extract(json,'$.sequence')<?
      ORDER BY json_extract(json,'$.sequence') DESC,id DESC LIMIT ?`,
        )
        .all(f.taskId, 1100, 21),
    );
    expect(plan).toContain('records_public_message_page');
    expect(plan).not.toContain('TEMP B-TREE');
    for (const invalid of [
      { beforeSequence: 0 },
      { beforeSequence: 5, afterSequence: 1 },
      { beforeSequence: 5, latest: true },
    ])
      expect(GetUserTaskInputSchema.safeParse({ taskId: f.taskId, ...invalid }).success).toBe(
        false,
      );
    expect(GetUserTaskInputSchema.parse({ taskId: f.taskId, beforeSequence: 5 })).toMatchObject({
      beforeSequence: 5,
      afterSequence: 0,
      latest: false,
    });
  });

  it('scopes the complete inbox ledger, preserving terminal receipts and transactional rollback', () => {
    const f = fixture();
    f.store.transaction(() => {
      for (let n = 0; n < 2000; n++)
        f.store.putRecord('user-inbox', `other-${n}`, {
          receipt: { taskId: 'other', sequence: n, status: 'APPLIED' },
        });
      for (const status of ['RECEIVED', 'QUEUED', 'APPLIED', 'REJECTED'])
        f.store.putRecord('user-inbox', status, { receipt: { taskId: f.taskId, status } });
    });
    vi.spyOn(f.store, 'listRecords').mockImplementation(() => {
      throw new Error('GLOBAL_INBOX_ARRAY');
    });
    const records = f.store.inboxRecords<{ receipt: { status: string } }>(f.taskId);
    expect(records.map((row) => row.receipt.status)).toEqual([
      'APPLIED',
      'QUEUED',
      'RECEIVED',
      'REJECTED',
    ]);
    expect(() =>
      f.store.transaction(() => {
        f.store.putRecord('user-inbox', 'QUEUED', {
          receipt: { taskId: 'other', status: 'QUEUED' },
        });
        expect(f.store.inboxRecords(f.taskId)).toHaveLength(3);
        throw new Error('ROLLBACK');
      }),
    ).toThrow('ROLLBACK');
    expect(f.store.inboxRecords(f.taskId)).toEqual(records);
  });

  it('keeps the selected metadata view usable when an unrelated message preview is corrupt', () => {
    const f = fixture();
    f.engine.userAppend({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
      message: 'Unique user message for a missing diagnostic artifact.',
    });
    const before = f.current();
    unlinkSync(f.artifacts.pathFor(before.messages[0]!.artifactHash));
    expect(() => f.current()).toThrow();
    expect(f.engine.selectedTaskView(f.taskId)).toEqual(before.view);
    f.cancel();
    expect(f.engine.selectedTaskView(f.taskId).task.status).toBe('CANCELLED');
  });

  it('matches the selected last-20 operation projection while preserving the complete spent budget', () => {
    const f = fixture();
    for (let n = 0; n < 23; n++) {
      f.start();
      f.settle(f.issue(), proposal('candidate', `Delivered result ${n}`));
    }
    const complete = f.engine.view(f.taskId),
      dto = f.current();
    expect(complete.operations).toHaveLength(23);
    expect(f.engine.selectedTaskView(f.taskId)).toEqual(dto.view);
    expect(dto.view.operations).toHaveLength(20);
    expect(dto.view.budget.spent).toBe(230);
    expect(dto.view.budget).toEqual(complete.budget);
    expect(recentTurnOperations(f.store, f.taskId)).toEqual(
      new Set(dto.turns.map((t) => t.operationId)),
    );
  });

  it('streams the full network schema check and refuses corrupt terminal rows instead of hiding debt', () => {
    const f = fixture();
    f.engine.userEnableNetwork({
      taskId: f.taskId,
      expectedRevision: f.engine.view(f.taskId).task.revision,
      domains: ['public.example.test'],
    });
    const authority = new NetOperationAuthority(f.store, f.artifacts, f.owner);
    const input = {
      taskId: f.taskId,
      operationId: 'stream-read',
      url: 'https://public.example.test/',
    };
    const active = authority.prepare(input).attempt!;
    authority.release({ id: active.id, token: randomUUID() });
    f.store.transaction(() => {
      for (let n = 0; n < 1000; n++)
        f.store.putRecord('net-fetch-attempt', `old-${n}`, {
          ...active,
          id: `old-${n}`,
          state: 'UNKNOWN',
          reason: 'HISTORICAL',
        });
    });
    vi.spyOn(f.store, 'listRecords').mockImplementation(() => {
      throw new Error('FULL_NETWORK_ARRAY');
    });
    expect(authority.releasedIds()).toEqual([active.id]);
    f.store.putRecord('net-fetch-attempt', 'corrupt-terminal', { state: 'SUCCEEDED' });
    expect(() => authority.releasedIds()).toThrow();
    f.store.deleteRecord('net-fetch-attempt', 'corrupt-terminal');
    expect(authority.releasedIds()).toEqual([active.id]);
  });
});
