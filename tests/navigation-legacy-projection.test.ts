import { describe, expect, it, vi } from 'vitest';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { legacyConversationCatalogSql } from '../packages/kernel/src/navigation-legacy-projection.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { TaskSchema } from '../packages/contracts/src/index.js';
import type { QueryNavigationIndexInput } from '../packages/contracts/src/navigation-query.js';
import { NavigationAuthority as FrozenNavigationAuthority } from '../research/lifecycle-architecture-audit-20261110/p05-p08-baseline-build/dist/packages/kernel/src/navigation-state.js';
import { branchFixture } from './helpers/backend-branches.js';

function fixture(count = 31) {
  const base = branchFixture();
  const navigation = new NavigationAuthority(base.store, base.artifacts, base.owner);
  const frozen = new FrozenNavigationAuthority(base.store, base.artifacts);
  navigation.projectCreate({
    id: 'project-a',
    name: 'Ä Evidence 𐀀',
    roots: [{ id: 'primary', label: 'Primary 中文', path: 'E:\\Oracle-Evidence' }],
    primaryRootId: 'primary',
  });
  navigation.projectCreate({
    id: 'project-b',
    name: 'Other Project',
    roots: [],
    primaryRootId: null,
  });
  const titles = [
    'Alpha',
    'alpha',
    'Äpfel',
    'äPFEL',
    'İstanbul',
    'i\u0307 dotted',
    '中文',
    '😀',
    '𐀀',
    '\uE000',
  ];
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    const id = `oracle-${String(index).padStart(3, '0')}`;
    ids.push(id);
    base.engine.userCreate(id, {
      ...base.input,
      title: titles[index % titles.length] + ' ' + index,
    });
    if (index % 2 === 0)
      navigation.conversationUpdate({
        taskId: id,
        expectedRevision: 1,
        archived: index % 4 === 0,
        pinned: index % 3 === 0,
        projectId: index % 6 ? 'project-a' : 'project-b',
      });
  }
  return { ...base, navigation, frozen, ids };
}

function comparePages(
  current: NavigationAuthority,
  frozen: FrozenNavigationAuthority,
  input: QueryNavigationIndexInput,
) {
  let oldPage = frozen.query(input),
    pages = 0;
  for (;;) {
    const request = pages === 0 ? input : { ...input, cursor: oldPage.nextCursor! };
    if (pages !== 0) oldPage = frozen.query(request);
    const page = current.query(request);
    expect(page).toEqual(oldPage);
    pages++;
    if (!oldPage.nextCursor) return pages;
    if (pages > 100) throw new Error('ORACLE_PAGING_DID_NOT_FINISH');
  }
}

function ledger(store: Store) {
  return {
    records: store.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all(),
    events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
  };
}

describe('legacy navigation metadata projection against frozen P01-P04 application', () => {
  it('matches every page, content hash, field, Unicode order and semantic filter', () => {
    const env = fixture();
    try {
      const before = ledger(env.store);
      for (const input of [
        { realm: 'conversations', archived: 'include' },
        { realm: 'conversations', archived: 'only' },
        { realm: 'conversations', archived: 'exclude' },
        { realm: 'conversations', includeArchived: true, query: 'ALPHA' },
        { realm: 'conversations', archived: 'include', projectId: 'project-a' },
        { realm: 'conversations', projectId: null },
        { realm: 'conversations', archived: 'include', query: 'I\u0307' },
        { realm: 'projects', query: '' },
        { realm: 'projects', query: 'ORACLE-evidence' },
        { realm: 'projects', query: 'primary 中文' },
        { realm: 'conversations', query: 'absent title' },
      ] as const)
        comparePages(env.navigation, env.frozen, { ...input, limit: 7 });
      expect(ledger(env.store)).toEqual(before);
      const old = env.frozen.query({ realm: 'conversations', archived: 'include', limit: 1 });
      const next = {
        realm: 'conversations',
        archived: 'include',
        cursor: old.nextCursor!,
        limit: 11,
      } as const;
      expect(env.navigation.query(next)).toEqual(env.frozen.query(next));
    } finally {
      env.artifacts.close();
      env.close();
    }
  });

  it('keeps progress out of the old hash while restoring exact latest authority timestamps', () => {
    const env = fixture(5);
    try {
      const before = env.frozen.query({ realm: 'conversations', archived: 'include', limit: 2 });
      const id = env.ids[0]!;
      const saved = env.store.getRecord<{ updatedAt: string }>('navigation-conversation', id)!;
      const now = Date.now();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now + 2_000);
      env.start(id);
      env.engine.userPause({ taskId: id, expectedRevision: env.engine.view(id).task.revision });
      vi.useRealTimers();
      const task = env.store.getRecord<{ updatedAt: string }>('task', id)!;
      expect(task.updatedAt > saved.updatedAt).toBe(true);
      const current = env.navigation.query({ realm: 'conversations', archived: 'include' });
      expect(current.catalogHash).toBe(before.catalogHash);
      expect(current).toEqual(env.frozen.query({ realm: 'conversations', archived: 'include' }));
      if (current.realm !== 'conversations') throw new Error('WRONG_REALM');
      expect(current.items.find((item) => item.taskId === id)?.updatedAt).toBe(task.updatedAt);
      comparePages(env.navigation, env.frozen, {
        realm: 'conversations',
        archived: 'include',
        limit: 1,
      });
      expect(
        env.navigation.query({
          realm: 'conversations',
          archived: 'include',
          cursor: before.nextCursor!,
        }),
      ).toEqual(
        env.frozen.query({
          realm: 'conversations',
          archived: 'include',
          cursor: before.nextCursor!,
        }),
      );

      const fallbackId = env.ids[1]!,
        fallback = TaskSchema.parse(env.store.getRecord('task', fallbackId));
      env.store.putRecord(
        'task',
        fallbackId,
        TaskSchema.parse({ ...fallback, title: 'Changed fallback task title' }),
      );
      expect(() =>
        env.navigation.query({
          realm: 'conversations',
          archived: 'include',
          cursor: before.nextCursor!,
        }),
      ).toThrow(expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }));
      comparePages(env.navigation, env.frozen, {
        realm: 'conversations',
        archived: 'include',
        limit: 2,
      });
    } finally {
      vi.useRealTimers();
      env.artifacts.close();
      env.close();
    }
  });

  it('preserves organization/project invalidation and rolls both projection and old cursor back', () => {
    const env = fixture(7);
    try {
      const request = { realm: 'conversations', archived: 'include', limit: 2 } as const;
      const before = env.frozen.query(request),
        originalLedger = ledger(env.store);
      expect(() =>
        env.store.transaction(() => {
          env.navigation.conversationUpdate({
            taskId: env.ids[1]!,
            expectedRevision: 1,
            title: 'Renamed 中文',
            projectId: 'project-a',
            pinned: true,
            archived: true,
          });
          env.navigation.projectUpdate({
            projectId: 'project-a',
            expectedRevision: 1,
            name: 'New label Ä',
          });
          comparePages(env.navigation, env.frozen, request);
          expect(() => env.navigation.query({ ...request, cursor: before.nextCursor! })).toThrow(
            expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }),
          );
          throw new Error('LEGACY_NAV_EVENT_FAULT');
        }),
      ).toThrow('LEGACY_NAV_EVENT_FAULT');
      expect(ledger(env.store)).toEqual(originalLedger);
      expect(env.navigation.query({ ...request, cursor: before.nextCursor! })).toEqual(
        env.frozen.query({ ...request, cursor: before.nextCursor! }),
      );
      env.navigation.projectUpdate({
        projectId: 'project-a',
        expectedRevision: 1,
        name: 'Committed label 𐀀',
      });
      comparePages(env.navigation, env.frozen, request);
      comparePages(env.navigation, env.frozen, { realm: 'projects', limit: 1 });
    } finally {
      env.artifacts.close();
      env.close();
    }
  });

  it('rebuilds missing derived metadata without changing the authority ledger or old content cursor', () => {
    const env = fixture(7);
    let reopened: Store | undefined, artifacts: ArtifactStore | undefined;
    try {
      const before = ledger(env.store),
        old = env.frozen.query({ realm: 'conversations', archived: 'include', limit: 1 });
      env.store.db.prepare("DELETE FROM metadata WHERE key='desktop-read-model-version'").run();
      env.store.releaseOwner(env.owner.id, env.owner.epoch);
      env.artifacts.close();
      env.store.close();
      reopened = new Store(env.directory);
      artifacts = new ArtifactStore(env.directory);
      const navigation = new NavigationAuthority(reopened, artifacts),
        frozen = new FrozenNavigationAuthority(reopened, artifacts);
      expect(ledger(reopened)).toEqual(before);
      const request = {
        realm: 'conversations',
        archived: 'include',
        cursor: old.nextCursor!,
        limit: 2,
      } as const;
      expect(navigation.query(request)).toEqual(frozen.query(request));
      comparePages(navigation, frozen, { realm: 'conversations', archived: 'include', limit: 3 });
    } finally {
      artifacts?.close();
      reopened?.close();
      env.artifacts.close();
      env.close();
    }
  });

  it('uses metadata for the catalog and one authority timestamp batch bounded by the selected page', () => {
    const env = fixture(31);
    try {
      const expected = env.frozen.query({ realm: 'conversations', archived: 'include', limit: 20 });
      const prepare = env.store.db.prepare.bind(env.store.db),
        batches: number[] = [];
      const spy = vi.spyOn(env.store.db, 'prepare').mockImplementation((sql: string) => {
        const statement = prepare(sql);
        if (sql.includes("json_extract(json,'$.updatedAt') AS updatedAt")) {
          const all = statement.all.bind(statement);
          statement.all = ((...parameters: unknown[]) => {
            batches.push(parameters.length);
            return all(...parameters);
          }) as typeof statement.all;
        }
        return statement;
      });
      try {
        expect(
          env.navigation.query({ realm: 'conversations', archived: 'include', limit: 20 }),
        ).toEqual(expected);
        expect(batches).toEqual([20]);
        batches.length = 0;
        expect(env.navigation.query({ realm: 'conversations', query: 'absent' }).items).toEqual([]);
        expect(batches).toEqual([]);
      } finally {
        spy.mockRestore();
      }
      const plan = env.store.db
        .prepare('EXPLAIN QUERY PLAN ' + legacyConversationCatalogSql)
        .all() as Array<{ detail: string }>;
      expect(plan.some((row) => row.detail.includes('records_task_json_identity'))).toBe(true);
      expect(legacyConversationCatalogSql).toContain('c.task_title AS title');
      expect(legacyConversationCatalogSql).not.toContain("json_extract(t.json,'$.updatedAt')");
      expect(legacyConversationCatalogSql).not.toContain("json_extract(t.json,'$.title')");
    } finally {
      env.artifacts.close();
      env.close();
    }
  });

  it('uses the frozen JS comparison for NUL/unpaired queries and keeps valid astral v2 reachable', () => {
    const env = fixture(0);
    try {
      for (let n = 0; n < 2; n++) {
        const id = 'unicode-boundary-' + n;
        env.engine.userCreate(id, { ...env.input, title: 'Unicode ' + n });
        env.navigation.conversationUpdate({
          taskId: id,
          expectedRevision: 1,
          title: `Literal\0 😀 \uD800 \uDFFF ${n}`,
        });
      }
      for (const query of ['\0', '\uD83D', '\uDE00', '\uD800', '\uDFFF']) {
        const request = { realm: 'conversations', query, limit: 1 } as const;
        const old = env.frozen.query(request),
          current = env.navigation.query({ ...request, cursorVersion: 2 });
        expect(current).toEqual(old);
        expect(current.nextCursor?.version).toBeUndefined();
        expect(current.total).toBe(2);
        expect(
          env.navigation.query({ ...request, cursorVersion: 2, cursor: old.nextCursor! }),
        ).toEqual(env.frozen.query({ ...request, cursor: old.nextCursor! }));
      }
      const astral = env.navigation.query({
        realm: 'conversations',
        query: '😀',
        limit: 1,
        cursorVersion: 2,
      });
      expect(astral.nextCursor?.version).toBe(2);
      expect(astral.items).toEqual(
        env.frozen.query({ realm: 'conversations', query: '😀', limit: 1 }).items,
      );
      expect(() =>
        env.navigation.query({
          realm: 'conversations',
          query: '\uD83D',
          cursor: astral.nextCursor!,
        }),
      ).toThrow(expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }));
    } finally {
      env.artifacts.close();
      env.close();
    }
  });
});
