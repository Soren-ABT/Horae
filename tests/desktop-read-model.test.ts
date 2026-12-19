import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { DesktopReadModel } from '../packages/kernel/src/desktop-read.js';
import { queryNavigation } from '../packages/kernel/src/navigation-query.js';
import { readSessionInfo } from '../packages/kernel/src/session-read.js';

const opened: Array<{ directory: string; stores: Store[] }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const item of opened.splice(0)) {
    for (const store of item.stores) store.close();
    if (
      dirname(resolve(item.directory)) !== resolve(tmpdir()) ||
      !basename(item.directory).startsWith('horae-read-model-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(item.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-read-model-'));
  const state = { directory, stores: [] as Store[] };
  opened.push(state);
  const open = () => {
    const store = new Store(directory);
    state.stores.push(store);
    return store;
  };
  const store = open();
  const task = (id: string) => ({
    id,
    title: id,
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    status: 'READY',
  });
  store.transaction(() => {
    for (const id of ['task-a', 'task-b', 'task-c']) {
      store.putRecord('task', id, task(id));
      store.putRecord('user-root', id, { taskId: id });
    }
  });
  const reader = (active = store) =>
    new DesktopReadModel(active, {
      view() {
        throw Error('unexpected detail');
      },
      preset() {
        throw Error('unexpected preset');
      },
    });
  const counts = (active = store) =>
    active.db
      .prepare('SELECT archived,total FROM desktop_conversation_totals ORDER BY archived')
      .all();
  return { directory, store, task, reader, open, counts };
}
function removeDerivedModel(store: Store) {
  store.transaction(() => {
    store.db.exec(`DROP TRIGGER desktop_navigation_insert; DROP TRIGGER desktop_navigation_update;
      DROP TRIGGER desktop_navigation_delete; DROP TABLE desktop_conversations; DROP TABLE desktop_conversation_totals;
      DELETE FROM metadata WHERE key='desktop-read-model-version';`);
  });
}

describe('transactional, rebuildable desktop read model', () => {
  it('holds a consistent title, count and desktop revision when another connection renames a task', () => {
    const f = fixture(),
      writer = f.open(),
      reader = f.reader();
    const before = reader.read({ limit: 1 });
    const prepare = f.store.db.prepare.bind(f.store.db);
    let committed = false;
    const interleave = vi.spyOn(f.store.db, 'prepare').mockImplementation((sql: string) => {
      if (!committed && sql.includes('SELECT total FROM desktop_conversation_totals')) {
        committed = true;
        writer.putRecord('task', 'task-a', { ...f.task('task-a'), title: 'New title' });
      }
      return prepare(sql);
    });
    try {
      expect(reader.read({ limit: 1 })).toEqual(before);
      expect(committed).toBe(true);
      expect(() => reader.read({ limit: 1, cursor: before.nextCursor })).toThrow(
        expect.objectContaining({ code: 'DESKTOP_NAVIGATION_CHANGED' }),
      );
      expect(reader.read({ limit: 1 }).navigation.conversations[0]?.title).toBe('New title');
    } finally {
      interleave.mockRestore();
    }
  });
  it('keeps foreign organization and task identities out of pages, title lookup and totals across a v1 upgrade', () => {
    const f = fixture();
    const key = 'task-a',
      foreign = 'task-b';
    const bad = {
      taskId: foreign,
      title: 'Private other title',
      pinned: true,
      archived: true,
      revision: 117,
    };
    f.store.putRecord('navigation-conversation', key, bad);
    const verify = (store: Store) => {
      const visible = f.reader(store).read({});
      expect(visible.total).toBe(3);
      expect(visible.navigation.conversations.find((c) => c.taskId === key)).toMatchObject({
        taskId: key,
        title: key,
        revision: 1,
        pinned: false,
      });
      expect(f.reader(store).read({ archived: true }).total).toBe(0);
      for (const cursorVersion of [undefined, 2])
        expect(
          queryNavigation(store, {
            realm: 'conversations',
            query: bad.title,
            archived: 'include',
            cursorVersion,
          }).total,
        ).toBe(0);
      expect(
        readSessionInfo(store, new ArtifactStore(store.dataDir), { title: bad.title }),
      ).toBeNull();
      expect(
        readSessionInfo(store, new ArtifactStore(store.dataDir), { title: key }),
      ).toMatchObject({
        id: key,
        title: key,
        organizationRevision: 1,
      });
    };
    verify(f.store);
    const cursor = queryNavigation(f.store, {
      realm: 'conversations',
      cursorVersion: 2,
      limit: 1,
    }).nextCursor!;
    f.store.db.prepare("UPDATE metadata SET json='1' WHERE key='desktop-read-model-version'").run();
    f.store.db
      .prepare(
        'UPDATE desktop_conversations SET organization_json=?, archived=1,pinned=1 WHERE task_id=?',
      )
      .run(JSON.stringify(bad), key);
    f.store.close();
    const migrated = f.open();
    verify(migrated);
    expect(migrated.getRecord('navigation-conversation', key)).toEqual(bad);
    expect(() => queryNavigation(migrated, { realm: 'conversations', cursor, limit: 1 })).toThrow(
      expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }),
    );
    migrated.putRecord('task', key, { ...f.task(key), id: foreign });
    expect(f.reader(migrated).read({}).total).toBe(2);
    expect(
      readSessionInfo(migrated, new ArtifactStore(migrated.dataDir), { taskId: key }),
    ).toBeNull();
    migrated.putRecord('task', key, f.task(key));
    verify(migrated);
  });
  it('tracks registration, child exclusion, archive changes and removal in the writing transaction', () => {
    const f = fixture(),
      model = f.reader();
    expect(f.counts()).toEqual([
      { archived: 0, total: 3 },
      { archived: 1, total: 0 },
    ]);
    const record = model.read({}).navigation.conversations[0]!;
    f.store.putRecord('navigation-conversation', record.taskId, { ...record, archived: true });
    expect(f.counts()).toEqual([
      { archived: 0, total: 2 },
      { archived: 1, total: 1 },
    ]);
    f.store.putRecord('subagent-child', 'task-b', { childTaskId: 'task-b' });
    expect(model.read({}).total).toBe(1);
    f.store.deleteRecord('subagent-child', 'task-b');
    expect(model.read({}).total).toBe(2);
    f.store.deleteRecord('navigation-conversation', record.taskId);
    expect(model.read({}).total).toBe(3);
    f.store.putRecord('user-root', 'task-b', { taskId: 'wrong-task' });
    expect(model.read({}).total).toBe(2);
    f.store.putRecord('user-root', 'task-b', { taskId: 'task-b' });
    f.store.deleteRecord('task', 'task-c');
    expect(model.read({}).total).toBe(2);
    f.store.deleteRecord('user-root', 'task-a');
    expect(model.read({}).navigation.conversations.map((row) => row.taskId)).toEqual(['task-b']);
  });

  it('rolls records, receipts, events, count and cursor revision back together', () => {
    const f = fixture(),
      model = f.reader(),
      before = model.read({ limit: 1 });
    const events = f.store.events();
    expect(() =>
      f.store.transaction(() => {
        f.store.putReceipt('failed-command', 'hash', { applied: true });
        f.store.appendEvent({ taskId: 'task-a', type: 'fixture', payload: {} });
        f.store.putRecord('task', 'task-a', { ...f.task('task-a'), title: 'Changed', spent: 99 });
        f.store.putRecord('user-root', 'task-b', { taskId: 'wrong' });
        f.store.putRecord('navigation-conversation', 'task-c', {
          ...before.navigation.conversations[0],
          taskId: 'task-c',
          archived: true,
        });
        throw Error('injected rollback');
      }),
    ).toThrow('injected rollback');
    expect(f.store.getRecord('task', 'task-a')).toEqual(f.task('task-a'));
    expect(f.store.getReceipt('failed-command')).toBeUndefined();
    expect(f.store.events()).toEqual(events);
    expect(f.counts()).toEqual([
      { archived: 0, total: 3 },
      { archived: 1, total: 0 },
    ]);
    expect(
      model.read({ cursor: before.nextCursor!, limit: 1 }).navigation.conversations[0]?.taskId,
    ).toBe('task-b');
  });

  it('does not publish an authoritative write if its derived count update fails', () => {
    const f = fixture(),
      model = f.reader(),
      first = model.read({ limit: 1 });
    f.store.db
      .exec(`CREATE TEMP TRIGGER fail_read_count BEFORE UPDATE ON desktop_conversation_totals
      BEGIN SELECT RAISE(ABORT,'injected projection failure'); END;`);
    expect(() =>
      f.store.transaction(() => {
        f.store.putReceipt('command', 'hash', { applied: true });
        f.store.putRecord('task', 'task-a', { ...f.task('task-a'), title: 'Changed' });
      }),
    ).toThrow('injected projection failure');
    expect(f.store.getRecord('task', 'task-a')).toEqual(f.task('task-a'));
    expect(f.store.getReceipt('command')).toBeUndefined();
    expect(model.read({ cursor: first.nextCursor!, limit: 1 }).total).toBe(3);
  });

  it('rebuilds existing schema-5 records without rewriting authority, then preserves cursors on reopen', () => {
    const f = fixture();
    f.store.putReceipt('saved', 'hash', { result: 'durable' });
    const records = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    removeDerivedModel(f.store);
    f.store.close();
    const reopened = f.open(),
      first = f.reader(reopened).read({ limit: 1 });
    expect(reopened.db.pragma('user_version', { simple: true })).toBe(7);
    expect(reopened.db.prepare('SELECT * FROM records ORDER BY kind,id').all()).toEqual(records);
    expect(reopened.getReceipt('saved')).toEqual({ hash: 'hash', result: { result: 'durable' } });
    reopened.close();
    const again = f.open();
    expect(
      f.reader(again).read({ cursor: first.nextCursor!, limit: 1 }).navigation.conversations[0]
        ?.taskId,
    ).toBe('task-b');
    expect(f.counts(again)).toEqual([
      { archived: 0, total: 3 },
      { archived: 1, total: 0 },
    ]);
  });

  it('rolls back interrupted table backfill and trigger installation, then safely retries', () => {
    const f = fixture();
    removeDerivedModel(f.store);
    f.store.close();
    const exec = Database.prototype.exec;
    const fault = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (sql) {
      if (sql.includes('CREATE TRIGGER desktop_navigation_insert'))
        throw Error('interrupted migration');
      return exec.call(this, sql);
    });
    expect(() => f.open()).toThrow('interrupted migration');
    fault.mockRestore();
    const raw = new Database(join(f.directory, 'horae.db'));
    expect(
      raw.prepare("SELECT name FROM sqlite_master WHERE name='desktop_conversations'").get(),
    ).toBeUndefined();
    expect(
      raw.prepare("SELECT json FROM metadata WHERE key='desktop-read-model-version'").get(),
    ).toBeUndefined();
    expect(raw.prepare("SELECT COUNT(*) AS count FROM records WHERE kind='task'").get()).toEqual({
      count: 3,
    });
    raw.close();
    const restored = f.open();
    expect(f.reader(restored).read({}).total).toBe(3);
  });
});
