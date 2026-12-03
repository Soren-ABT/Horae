import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NAVIGATION_QUERY_LIMITS,
  QueryNavigationIndexInputSchema,
  type NavigationIndexPage,
} from '../packages/contracts/src/navigation-query.js';
import { TaskSchema, canonicalJson } from '../packages/contracts/src/index.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { KernelClient } from '../dist/packages/kernel/src/index.js';

const fixtures: Array<{ directory: string; store: Store; closed: boolean; client?: KernelClient }> =
  [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.client?.close();
    if (!fixture.closed) fixture.store.close();
    if (
      dirname(resolve(fixture.directory)) !== resolve(tmpdir()) ||
      !basename(fixture.directory).startsWith('horae-navigation-query-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(fixture.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-navigation-query-'));
  const store = new Store(directory);
  const record = { directory, store, closed: false } as (typeof fixtures)[number];
  fixtures.push(record);
  const navigation = new NavigationAuthority(store, new ArtifactStore(directory));
  return { ...record, record, navigation };
}
type Fixture = ReturnType<typeof fixture>;
function conversation(env: Fixture, id: string, title: string) {
  // Persisted metadata fixture, including an older user task with no explicit
  // navigation-conversation row. Query must not mint that fallback record.
  env.store.putRecord('task', id, {
    id,
    title,
    mode: 'general',
    revision: 7,
    status: 'READY',
    ownerEpoch: 2,
    inputVersion: 3,
    contractVersion: 4,
    authorizationVersion: 5,
    budgetLimit: 1000,
    spent: 11,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:01.000Z',
    frontier: { summary: 'Do not disclose the work frontier', nextSteps: [], unresolved: [] },
    modelBinding: { credentialRef: 'SECRET-CREDENTIAL', model: 'SECRET-SLOT' },
  });
  env.store.putRecord('user-root', id, {
    taskId: id,
    goal: 'SECRET-GOAL',
    priceProfile: 'SECRET-PRICE',
  });
}
function project(env: Fixture, id: string, name = id) {
  return env.navigation.projectCreate({ id, name, roots: [], primaryRootId: null });
}
function persisted(env: Fixture) {
  return {
    records: env.store.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all(),
    events: env.store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    receipts: env.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    metadata: env.store.db.prepare('SELECT * FROM metadata ORDER BY key').all(),
  };
}

describe('opt-in revision navigation cursor', () => {
  it('reads titles and the continuation revision from one SQLite snapshot across connections', () => {
    const env = fixture();
    conversation(env, 'a', 'Alpha');
    conversation(env, 'b', 'Beta');
    const writer = new Store(env.directory);
    const input = { realm: 'conversations', cursorVersion: 2, limit: 1 };
    const before = env.navigation.query(input);
    const record = writer.getRecord<Record<string, unknown>>('task', 'a')!;
    const prepare = env.store.db.prepare.bind(env.store.db);
    let changed = false;
    const interleave = vi.spyOn(env.store.db, 'prepare').mockImplementation((sql: string) => {
      if (!changed && sql.includes('matching AS MATERIALIZED')) {
        changed = true;
        writer.putRecord('task', 'a', { ...record, title: 'Zulu' });
      }
      return prepare(sql);
    });
    try {
      expect(env.navigation.query(input)).toEqual(before);
      expect(changed).toBe(true);
      expect(() => env.navigation.query({ ...input, cursor: before.nextCursor })).toThrow(
        expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }),
      );
    } finally {
      interleave.mockRestore();
      writer.close();
    }
  });
  it('keeps uncommon valid IDs, Unicode titles and binary query edge cases equivalent to legacy', () => {
    const env = fixture();
    const ids = ['aa', 'aA', 'a-0', 'a@b', 'a\n', 'a\r\n', 'a\u2028', 'a\u2029', 'z', 'invalid id'];
    for (const id of ids) conversation(env, id, 'Equal title');
    expect(env.navigation.query({ realm: 'conversations', cursorVersion: 2 }).items).toEqual(
      env.navigation.query({ realm: 'conversations' }).items,
    );
    const titles = [
      'ASCII Mix',
      'İ dotted',
      'a\0b',
      'Emoji 😀 here',
      '\uE000 high BMP',
      '𐀀 supplementary',
      'Σ sigma',
    ];
    for (let n = 0; n < titles.length; n++) conversation(env, `text-${n}`, titles[n]!);
    for (const query of ['', 'ASCII', 'i\u0307', '\0', 'a\0b', '😀', '\uD83D', '\uDE00', 'σ']) {
      const legacy = env.navigation.query({ realm: 'conversations', query, limit: 50 });
      const current = env.navigation.query({
        realm: 'conversations',
        query,
        limit: 50,
        cursorVersion: 2,
      });
      expect(current.items).toEqual(legacy.items);
      expect(current.total).toBe(legacy.total);
    }
  });
  it('uses native predicates for ordinary ASCII metadata and retains the Unicode callback fallback', () => {
    const env = fixture();
    for (let n = 0; n < 37; n++) conversation(env, `ascii-${n}`, `ASCII ${n}`);
    const legacy = env.navigation.query({ realm: 'conversations' });
    const valid = vi.fn(() => 1),
      contains = vi.fn((value: string, needle: string) =>
        Number(value.toLowerCase().includes(needle)),
      );
    env.store.db.function('navigation_query_valid_id', { deterministic: true }, valid);
    env.store.db.function('navigation_query_contains', { deterministic: true }, contains);
    expect(env.navigation.query({ realm: 'conversations', cursorVersion: 2 }).items).toEqual(
      legacy.items,
    );
    expect(valid).not.toHaveBeenCalled();
    expect(contains).not.toHaveBeenCalled();
    conversation(env, 'unicode', 'İ title');
    expect(
      env.navigation.query({ realm: 'conversations', cursorVersion: 2, query: 'i\u0307' }).total,
    ).toBe(1);
    expect(contains).toHaveBeenCalled();
  });
  it('returns empty v2 pages for an empty catalog, no match and offset exactly at total', () => {
    const env = fixture();
    for (const realm of ['conversations', 'projects'] as const)
      expect(env.navigation.query({ realm, cursorVersion: 2 })).toMatchObject({
        items: [],
        total: 0,
        nextCursor: null,
      });
    conversation(env, 'a', 'Alpha');
    conversation(env, 'b', 'Beta');
    expect(
      env.navigation.query({ realm: 'conversations', query: 'no match', cursorVersion: 2 }),
    ).toMatchObject({ items: [], total: 0 });
    const first = env.navigation.query({ realm: 'conversations', cursorVersion: 2, limit: 1 });
    expect(
      env.navigation.query({
        realm: 'conversations',
        cursor: { version: 2, catalogHash: first.catalogHash, offset: 2 },
      }),
    ).toMatchObject({ items: [], total: 2, nextCursor: null });
    expect(() =>
      env.navigation.query({
        realm: 'conversations',
        cursor: { version: 2, catalogHash: first.catalogHash, offset: 3 },
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_NAVIGATION_CURSOR' }));
  });
  it('returns the same full Unicode order, filters, totals and project privacy as v1', () => {
    const env = fixture();
    project(env, 'p', 'İ Research 𐀀');
    project(env, 'q', 'Ａ Project');
    const titles = [
      'Alpha',
      'alpha',
      '中文',
      '𐀀 Supplementary',
      '\uE000 Private',
      'İ dotted',
      'i\u0307 dotted',
    ];
    for (let n = 0; n < 83; n++) {
      const id = `revision-${String(n).padStart(3, '0')}`;
      conversation(env, id, `${titles[n % titles.length]} ${n}`);
      env.navigation.conversationUpdate({
        taskId: id,
        expectedRevision: 1,
        archived: n % 3 === 0,
        projectId: n % 2 ? 'p' : null,
      });
    }
    for (const input of [
      { realm: 'conversations', archived: 'include' },
      { realm: 'conversations', archived: 'only' },
      { realm: 'conversations', query: 'I\u0307', archived: 'include' },
      { realm: 'conversations', projectId: 'p', archived: 'include' },
      { realm: 'conversations', projectId: null },
      { realm: 'projects', query: 'research' },
    ] as const) {
      const old = env.navigation.query({ ...input, limit: 50 });
      const next = env.navigation.query({ ...input, limit: 50, cursorVersion: 2 });
      expect(next.items).toEqual(old.items);
      expect(next.total).toBe(old.total);
      if (next.nextCursor) {
        expect(next.nextCursor.version).toBe(2);
        const nextPage = env.navigation.query({ ...input, cursor: next.nextCursor, limit: 50 });
        expect(nextPage.items).toEqual(
          env.navigation.query({ ...input, cursor: old.nextCursor!, limit: 50 }).items,
        );
      }
    }
  });
  it('keeps v1 issued cursors usable while materializing only a page for v2', () => {
    const env = fixture();
    for (let n = 0; n < 121; n++) {
      conversation(env, `c-${n}`, `Title ${n}`);
      env.navigation.conversationUpdate({ taskId: `c-${n}`, expectedRevision: 1, pinned: false });
    }
    const legacy = env.navigation.query({ realm: 'conversations', limit: 1 });
    const before = persisted(env),
      parse = vi.spyOn(JSON, 'parse');
    const page = env.navigation.query({ realm: 'conversations', cursorVersion: 2, limit: 20 });
    expect(parse.mock.calls.length).toBeLessThanOrEqual(20);
    parse.mockRestore();
    expect(page.items).toHaveLength(20);
    expect(page.total).toBe(121);
    expect(
      env.navigation.query({
        realm: 'conversations',
        cursorVersion: 2,
        cursor: legacy.nextCursor!,
        limit: 1,
      }),
    ).toEqual(
      env.navigation.query({ realm: 'conversations', cursor: legacy.nextCursor!, limit: 1 }),
    );
    expect(persisted(env)).toEqual(before);
  });
  it('rolls revision changes back with the authority write and ignores ordinary task progress', () => {
    const env = fixture();
    conversation(env, 'a', 'Alpha');
    conversation(env, 'b', 'Beta');
    const page = env.navigation.query({ realm: 'conversations', cursorVersion: 2, limit: 1 });
    const next = () => env.navigation.query({ realm: 'conversations', cursor: page.nextCursor! });
    expect(() =>
      env.store.transaction(() => {
        const task = env.store.getRecord<Record<string, unknown>>('task', 'b')!;
        env.store.putRecord('task', 'b', { ...task, title: 'Changed' });
        expect(next).toThrow(expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }));
        throw Error('EVENT_WRITE_FAILED');
      }),
    ).toThrow('EVENT_WRITE_FAILED');
    expect(next().items).toHaveLength(1);
    const task = env.store.getRecord<Record<string, unknown>>('task', 'b')!;
    env.store.putRecord('task', 'b', {
      ...task,
      updatedAt: '2026-11-12T00:00:00.000Z',
      revision: 99,
    });
    expect(next().items).toHaveLength(1);
    env.store.putRecord('task', 'b', { ...task, id: 'different-json-id' });
    expect(next).toThrow(expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }));
  });
  it('installs the revision metadata on an existing database without rewriting authority records', () => {
    const env = fixture();
    conversation(env, 'old', 'Old database');
    const records = env.store.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all();
    env.store.db
      .exec(`DROP TRIGGER navigation_query_v2_insert; DROP TRIGGER navigation_query_v2_update;
      DROP TRIGGER navigation_query_v2_delete; DELETE FROM metadata WHERE key='navigation-query-revision-v2';`);
    env.store.close();
    env.record.closed = true;
    const reopened = new Store(env.directory),
      artifacts = new ArtifactStore(env.directory);
    try {
      const navigation = new NavigationAuthority(reopened, artifacts);
      expect(navigation.query({ realm: 'conversations', cursorVersion: 2 }).items).toMatchObject([
        { taskId: 'old' },
      ]);
      expect(
        reopened.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all(),
      ).toEqual(records);
    } finally {
      artifacts.close();
      reopened.close();
    }
  });
});

describe('read-only bounded navigation search', () => {
  it.each([
    { realm: 'unknown' },
    { realm: 'conversations', query: 'x'.repeat(257) },
    { realm: 'conversations', limit: 0 },
    { realm: 'projects', limit: 51 },
    { realm: 'conversations', cursor: { catalogHash: 'bad', offset: 0 } },
    { realm: 'conversations', cursor: { catalogHash: 'a'.repeat(64), offset: -1 } },
    { realm: 'projects', extra: true },
  ])('contract: rejects invalid or unrecognized query fields %j', (input) => {
    expect(QueryNavigationIndexInputSchema.safeParse(input).success).toBe(false);
  });
  it.each([
    { includeArchived: false },
    { includeArchived: true },
    { projectId: null },
    { projectId: 'p' },
  ])('contract: rejects conversation-only filters for projects %j', (filter) => {
    expect(
      QueryNavigationIndexInputSchema.safeParse({ realm: 'projects', ...filter }).success,
    ).toBe(false);
  });
  it('contract: defaults to twenty results and an empty normalized query', () => {
    expect(QueryNavigationIndexInputSchema.parse({ realm: 'conversations' })).toEqual({
      realm: 'conversations',
      query: '',
      limit: 20,
    });
  });
  it('source: searches beyond the first fifty fallback conversations and pages the full index without duplicates', () => {
    const env = fixture();
    for (let index = 0; index < 137; index++)
      conversation(
        env,
        `task-${String(index).padStart(3, '0')}`,
        `Conversation ${String(index).padStart(3, '0')}`,
      );
    conversation(env, 'last-match', '中文 Beyond the first 137 entries');
    const match = env.navigation.query({ realm: 'conversations', query: 'BEYOND' });
    expect(match).toMatchObject({
      total: 1,
      searchScope: 'registered-user-conversation-titles',
      items: [{ taskId: 'last-match' }],
    });
    const all: string[] = [];
    let page = env.navigation.query({ realm: 'conversations', limit: 50 });
    expect(page.total).toBe(138);
    for (;;) {
      if (page.realm !== 'conversations') throw new Error('Wrong realm');
      all.push(...page.items.map((item) => item.taskId));
      if (!page.nextCursor) break;
      page = env.navigation.query({ realm: 'conversations', limit: 50, cursor: page.nextCursor });
    }
    expect(all).toHaveLength(138);
    expect(new Set(all).size).toBe(138);
    expect(env.store.listRecords('navigation-conversation')).toEqual([]);
  });
  it('source: indexes only registered user roots and returns no goal, slot, credentials or ledger', () => {
    const env = fixture();
    conversation(env, 'valid', 'Visible title');
    env.store.putRecord('task', 'non-user-task', {
      id: 'non-user-task',
      title: 'Fixture must not appear',
    });
    env.store.putRecord('user-root', 'orphan', { taskId: 'orphan' });
    env.store.putRecord('user-root', 'wrong-key', { taskId: 'unregistered-key' });
    const result = env.navigation.query({ realm: 'conversations' });
    expect(result.items).toEqual([
      {
        kind: 'conversation',
        taskId: 'valid',
        revision: 1,
        title: 'Visible title',
        projectId: null,
        projectLabel: null,
        archived: false,
        pinned: false,
        updatedAt: result.items[0]!.updatedAt,
      },
    ]);
    expect(Number.isNaN(Date.parse(result.items[0]!.updatedAt))).toBe(false);
    const serialized = JSON.stringify(result);
    for (const secret of [
      'SECRET',
      'goal',
      'budget',
      'modelBinding',
      'credential',
      'frontier',
      'priceProfile',
    ])
      expect(serialized).not.toContain(secret);
  });
  it('source: archive and project filters apply before paging, including explicit unassociated scope', () => {
    const env = fixture();
    project(env, 'one');
    project(env, 'two');
    for (const id of ['a', 'b', 'c', 'd']) conversation(env, id, 'Query ' + id);
    env.navigation.conversationUpdate({ taskId: 'a', expectedRevision: 1, projectId: 'one' });
    env.navigation.conversationUpdate({
      taskId: 'b',
      expectedRevision: 1,
      projectId: 'one',
      archived: true,
    });
    env.navigation.conversationUpdate({ taskId: 'c', expectedRevision: 1, projectId: 'two' });
    expect(env.navigation.query({ realm: 'conversations' }).total).toBe(3);
    expect(env.navigation.query({ realm: 'conversations', projectId: 'one' })).toMatchObject({
      total: 1,
      items: [{ taskId: 'a' }],
    });
    expect(
      env.navigation.query({ realm: 'conversations', projectId: 'one', includeArchived: true }),
    ).toMatchObject({ total: 2 });
    expect(env.navigation.query({ realm: 'conversations', projectId: null })).toMatchObject({
      total: 1,
      items: [{ taskId: 'd' }],
    });
    expect(env.navigation.query({ realm: 'conversations', projectId: 'missing' }).items).toEqual(
      [],
    );
  });
  it.each(['rename', 'archive', 'pin', 'move', 'delete-project'] as const)(
    'source: invalidates a cursor after relevant organization change %s',
    (action) => {
      const env = fixture();
      project(env, 'one');
      project(env, 'two');
      conversation(env, 'a', 'Alpha');
      conversation(env, 'b', 'Beta');
      const organized = env.navigation.conversationUpdate({
        taskId: 'a',
        expectedRevision: 1,
        projectId: 'one',
      });
      const before = env.navigation.query({
        realm: 'conversations',
        includeArchived: true,
        limit: 1,
      });
      expect(before.nextCursor).not.toBeNull();
      if (action === 'delete-project')
        env.navigation.projectDelete({ projectId: 'one', expectedRevision: 1 });
      else
        env.navigation.conversationUpdate({
          taskId: 'a',
          expectedRevision: organized.revision,
          ...(action === 'rename'
            ? { title: 'Renamed' }
            : action === 'archive'
              ? { archived: true }
              : action === 'pin'
                ? { pinned: true }
                : { projectId: 'two' }),
        });
      expect(() =>
        env.navigation.query({
          realm: 'conversations',
          includeArchived: true,
          limit: 1,
          cursor: before.nextCursor!,
        }),
      ).toThrow(expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }));
    },
  );
  it('source: ordinary run progress does not change title cursor, sorting or its next page', () => {
    const env = fixture();
    conversation(env, 'a', 'Alpha');
    conversation(env, 'b', 'Beta');
    const before = env.navigation.query({ realm: 'conversations', limit: 1 });
    const task = env.store.getRecord<Record<string, unknown>>('task', 'a')!;
    env.store.putRecord('task', 'a', {
      ...task,
      revision: 80,
      status: 'RUNNING',
      ownerEpoch: 9,
      spent: 99,
      updatedAt: '2026-11-02T00:00:00.000Z',
      frontier: { summary: 'New progress' },
    });
    env.store.putRecord('user-run', 'run-a', {
      id: 'run-a',
      taskId: 'a',
      state: 'ACTIVE',
      stepsAllocated: 8,
    });
    const after = env.navigation.query({
      realm: 'conversations',
      limit: 1,
      cursor: before.nextCursor!,
    });
    expect(after.catalogHash).toBe(before.catalogHash);
    expect(after.items).toMatchObject([{ taskId: 'b' }]);
    // Order and identity are what a cursor promises. `updatedAt` legitimately
    // moves when the task advances, which is exactly why it is not hashed.
    expect(
      env.navigation
        .query({ realm: 'conversations', limit: 1 })
        .items.map((item) => [item.taskId, item.title]),
    ).toEqual(before.items.map((item) => [item.taskId, item.title]));
  });
  it('source: cursors bind the realm, query and semantic filter identity but not requested page size', () => {
    const env = fixture();
    conversation(env, 'a', 'Alpha');
    conversation(env, 'b', 'Beta');
    const page = env.navigation.query({ realm: 'conversations', limit: 1 });
    for (const filter of [{ query: 'a' }, { includeArchived: true }, { projectId: null }])
      expect(() =>
        env.navigation.query({
          realm: 'conversations',
          limit: 1,
          cursor: page.nextCursor!,
          ...filter,
        }),
      ).toThrow(expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }));
    expect(() => env.navigation.query({ realm: 'projects', cursor: page.nextCursor! })).toThrow(
      expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }),
    );
    expect(
      env.navigation.query({ realm: 'conversations', limit: 50, cursor: page.nextCursor! }).items,
    ).toHaveLength(1);
    expect(() =>
      env.navigation.query({
        realm: 'conversations',
        cursor: { catalogHash: page.catalogHash, offset: 3 },
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_NAVIGATION_CURSOR' }));
    expect(
      env.navigation.query({
        realm: 'conversations',
        cursor: { catalogHash: page.catalogHash, offset: 2 },
      }),
    ).toMatchObject({ items: [], total: 2, nextCursor: null });
  });
  it('source: the archive scope filters server-side so an archive page is not empty by accident', () => {
    const env = fixture();
    conversation(env, 'a', 'Alpha');
    conversation(env, 'b', 'Beta');
    conversation(env, 'c', 'Gamma');
    env.navigation.conversationUpdate({ taskId: 'b', expectedRevision: 1, archived: true });
    const only = env.navigation.query({ realm: 'conversations', archived: 'only' });
    expect(only).toMatchObject({ total: 1 });
    expect(only.items.map((item) => item.taskId)).toEqual(['b']);
    const exclude = env.navigation.query({ realm: 'conversations', archived: 'exclude' });
    expect(exclude.items.map((item) => item.taskId)).toEqual(['a', 'c']);
    const include = env.navigation.query({ realm: 'conversations', archived: 'include' });
    expect(include.total).toBe(3);
    // The scope is part of the cursor identity, so a cursor cannot leak across it.
    expect(() =>
      env.navigation.query({
        realm: 'conversations',
        archived: 'exclude',
        cursor: only.nextCursor ?? { catalogHash: only.catalogHash, offset: 0 },
      }),
    ).toThrow(expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }));
    // Legacy and new spellings cannot disagree silently.
    expect(
      QueryNavigationIndexInputSchema.safeParse({
        realm: 'conversations',
        includeArchived: true,
        archived: 'only',
      }).success,
    ).toBe(false);
    expect(
      QueryNavigationIndexInputSchema.safeParse({ realm: 'projects', archived: 'only' }).success,
    ).toBe(false);
  });
  it('source: project search matches primary labels and paths but never returns absolute paths or secondary sources', () => {
    const env = fixture();
    env.store.putRecord('project-snapshot', 'snapshot', {
      id: 'snapshot',
      label: 'registered metadata fixture',
      manifestHash: 'a'.repeat(64),
      createdAt: '2026-11-01T00:00:00.000Z',
      fileCount: 0,
      totalBytes: 0,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    });
    env.navigation.projectCreate({
      id: 'p',
      name: 'Research',
      roots: [
        {
          id: 'primary',
          label: 'Evidence primary',
          path: 'E:\\PRIVATE-PATH\\Captured',
          snapshotId: 'snapshot',
        },
        { id: 'secondary', label: 'SecondaryOnly', path: 'E:\\SecondaryOnly' },
      ],
      primaryRootId: 'primary',
    });
    project(env, 'empty', 'Empty project');
    for (const query of ['RESEARCH', 'evidence primary', 'private-path']) {
      const result = env.navigation.query({ realm: 'projects', query });
      expect(result).toMatchObject({
        realm: 'projects',
        total: 1,
        items: [
          {
            kind: 'project',
            id: 'p',
            revision: 1,
            name: 'Research',
            primaryRootLabel: 'Evidence primary',
            hasSnapshot: true,
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain('PRIVATE-PATH');
      expect(JSON.stringify(result)).not.toContain('snapshot');
    }
    expect(env.navigation.query({ realm: 'projects', query: 'SecondaryOnly' }).total).toBe(0);
    expect(env.navigation.query({ realm: 'projects', query: 'empty' }).items).toMatchObject([
      { primaryRootLabel: null, hasSnapshot: false },
    ]);
  });
  it('source: project rename or deletion invalidates its paged catalog', () => {
    const env = fixture();
    project(env, 'a', 'Alpha');
    project(env, 'b', 'Beta');
    const before = env.navigation.query({ realm: 'projects', limit: 1 });
    env.navigation.projectUpdate({ projectId: 'a', expectedRevision: 1, name: 'Renamed' });
    expect(() => env.navigation.query({ realm: 'projects', cursor: before.nextCursor! })).toThrow(
      expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }),
    );
    const updated = env.navigation.query({ realm: 'projects', limit: 1 });
    env.navigation.projectDelete({ projectId: 'b', expectedRevision: 1 });
    expect(() => env.navigation.query({ realm: 'projects', cursor: updated.nextCursor! })).toThrow(
      expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }),
    );
    expect(env.navigation.query({ realm: 'projects' }).total).toBe(1);
  });
  it('source: enforces the serialized byte cap by shortening pages with exact continuation and no title truncation', () => {
    const env = fixture(),
      title = '\u0001'.repeat(512);
    // This title fits the historical Task title schema, but JSON escaping makes
    // fifty complete rows larger than the page byte cap.
    expect(TaskSchema.shape.title.parse(title)).toBe(title);
    for (let index = 0; index < 50; index++)
      conversation(env, `large-${String(index).padStart(3, '0')}`, title);
    const ids: string[] = [];
    let page = env.navigation.query({ realm: 'conversations', limit: 50 });
    expect(page.items.length).toBeLessThan(50);
    for (;;) {
      expect(Buffer.byteLength(canonicalJson(page))).toBeLessThanOrEqual(
        NAVIGATION_QUERY_LIMITS.responseBytes,
      );
      if (page.realm !== 'conversations') throw new Error('Wrong realm');
      for (const item of page.items) {
        expect(item.title).toBe(title);
        ids.push(item.taskId);
      }
      if (!page.nextCursor) break;
      page = env.navigation.query({ realm: 'conversations', limit: 50, cursor: page.nextCursor });
    }
    expect(ids).toHaveLength(50);
    expect(new Set(ids).size).toBe(50);
  });
  it('source: rejects a persisted overlarge single item instead of silently hiding it', () => {
    const env = fixture();
    conversation(env, 'old-import', 'x'.repeat(NAVIGATION_QUERY_LIMITS.responseBytes));
    expect(() => env.navigation.query({ realm: 'conversations' })).toThrow(
      expect.objectContaining({ code: 'NAVIGATION_QUERY_ITEM_TOO_LARGE' }),
    );
  });
  it('source: querying leaves all records, events, receipts, run identity and budget untouched', () => {
    const env = fixture();
    conversation(env, 'a', 'Alpha');
    project(env, 'p');
    env.store.putRecord('user-run', 'run-a', {
      id: 'run-a',
      taskId: 'a',
      state: 'PAUSED',
      stepsAllocated: 9,
    });
    env.store.putRecord('operation', 'op-a', {
      id: 'op-a',
      taskId: 'a',
      status: 'UNKNOWN',
      reserve: 99,
      actualCost: null,
    });
    const before = persisted(env);
    env.navigation.query({ realm: 'conversations', query: 'alpha' });
    env.navigation.query({ realm: 'projects' });
    expect(persisted(env)).toEqual(before);
  });
  it('source: keeps the exact pre-extraction v1 fingerprint and accepts its next-page cursor', () => {
    const env = fixture();
    conversation(env, 'a', 'Alpha');
    conversation(env, 'b', 'Beta');
    const catalog = ['a', 'b'].map((taskId, index) => ({
      kind: 'conversation',
      taskId,
      revision: 1,
      title: index === 0 ? 'Alpha' : 'Beta',
      projectId: null,
      projectLabel: null,
      archived: false,
      pinned: false,
    }));
    const oldHash = createHash('sha256')
      .update(
        canonicalJson({
          version: 1,
          realm: 'conversations',
          query: '',
          filters: { archived: 'exclude', projectId: { kind: 'all' } },
          sort: 'lowercase-name-then-id-v1',
          catalog,
        }),
      )
      .digest('hex');
    expect(env.navigation.query({ realm: 'conversations' }).catalogHash).toBe(oldHash);
    expect(
      env.navigation.query({
        realm: 'conversations',
        cursor: { catalogHash: oldHash, offset: 1 },
      }),
    ).toMatchObject({ total: 2, items: [{ taskId: 'b' }] });

    project(env, 'p', 'Project');
    const oldProjectHash = createHash('sha256')
      .update(
        canonicalJson({
          version: 1,
          realm: 'projects',
          query: '',
          filters: null,
          sort: 'lowercase-name-then-id-v1',
          catalog: [
            {
              item: {
                kind: 'project',
                id: 'p',
                revision: 1,
                name: 'Project',
                primaryRootLabel: null,
                hasSnapshot: false,
              },
              primaryRootId: null,
              primaryPath: null,
            },
          ],
        }),
      )
      .digest('hex');
    expect(env.navigation.query({ realm: 'projects' }).catalogHash).toBe(oldProjectHash);
  });
  it('source: preserves Unicode lowercase matching and JavaScript UTF-16 title/name order', () => {
    const env = fixture();
    // SQLite lower() misses Ä, and its UTF-8 order places the supplementary
    // character after U+E000. Historical JS comparison promises the opposite.
    const titles = ['\uE000', '😀', 'Äpfel', 'äPFEL', 'Zebra', 'İstanbul'];
    titles.forEach((title, index) => {
      conversation(env, `c${index}`, title);
      project(env, `p${index}`, title);
    });
    const expected = ['İstanbul', 'Zebra', 'Äpfel', 'äPFEL', '😀', '\uE000'];
    const conversations = env.navigation.query({ realm: 'conversations' });
    const projects = env.navigation.query({ realm: 'projects' });
    expect(conversations.items.map((item) => ('title' in item ? item.title : item.name))).toEqual(
      expected,
    );
    expect(projects.items.map((item) => ('name' in item ? item.name : item.title))).toEqual(
      expected,
    );
    expect(env.navigation.query({ realm: 'conversations', query: 'ÄPFEL' }).items).toHaveLength(2);
    expect(env.navigation.query({ realm: 'projects', query: 'İSTANBUL' }).items).toHaveLength(1);
  });
  it('source: streams metadata without full record arrays, preserving invalidation beyond the requested page and filter', () => {
    const env = fixture();
    for (let index = 0; index < 1000; index++)
      conversation(env, `c${String(index).padStart(4, '0')}`, `Title ${index}`);
    const before = env.navigation.query({ realm: 'conversations', query: 'Title 0', limit: 1 });
    const list = vi.spyOn(env.store, 'listRecords').mockImplementation(() => {
      throw new Error('FULL_RECORD_ARRAY');
    });
    const get = vi.spyOn(env.store, 'getRecord').mockImplementation(() => {
      throw new Error('FULL_RECORD_PARSE');
    });
    try {
      expect(
        env.navigation.query({ realm: 'conversations', query: 'Title 0', limit: 1 }),
      ).toMatchObject({
        total: 1,
        items: [{ taskId: 'c0000' }],
        catalogHash: before.catalogHash,
      });
    } finally {
      list.mockRestore();
      get.mockRestore();
    }
    // This renamed row is neither in the first page nor in the current result.
    // The original complete-catalog cursor still must reject the mutation.
    env.navigation.conversationUpdate({
      taskId: 'c0999',
      expectedRevision: 1,
      title: 'Outside query',
    });
    expect(() =>
      env.navigation.query({
        realm: 'conversations',
        query: 'Title 0',
        cursor: { catalogHash: before.catalogHash, offset: 1 },
      }),
    ).toThrow(expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }));
  });
  it('source: retains legacy project deletion truthiness and last-record label resolution', () => {
    const env = fixture();
    conversation(env, 'a', 'Alpha');
    project(env, 'p', 'First');
    env.navigation.conversationUpdate({ taskId: 'a', expectedRevision: 1, projectId: 'p' });
    const original = env.store.getRecord<Record<string, unknown>>('navigation-project', 'p')!;
    env.store.putRecord('navigation-project', 'z-alias', {
      ...original,
      name: 'Alias label',
      deletedAt: false,
    });
    env.store.putRecord('navigation-project', 'deleted-alias', {
      ...original,
      name: 'Hidden',
      deletedAt: 'not-a-date',
    });
    expect(env.navigation.query({ realm: 'conversations' }).items).toMatchObject([
      { projectLabel: 'Alias label' },
    ]);
    expect(env.navigation.query({ realm: 'projects' }).total).toBe(2);
  });
  it('source: retains historical snapshot-field presence semantics, including explicit null and empty strings', () => {
    const env = fixture();
    for (const [id, snapshot] of [
      ['missing', undefined],
      ['null', null],
      ['empty', ''],
    ] as const) {
      const base = project(env, id);
      env.store.putRecord('navigation-project', id, {
        ...base,
        primaryRootId: 'primary',
        roots: [
          {
            id: 'primary',
            label: 'Primary',
            path: 'E:\\source',
            ...(snapshot === undefined ? {} : { snapshotId: snapshot }),
          },
        ],
      });
    }
    const result = env.navigation.query({ realm: 'projects' });
    expect(result.items).toMatchObject([
      { id: 'empty', hasSnapshot: true },
      { id: 'missing', hasSnapshot: false },
      { id: 'null', hasSnapshot: true },
    ]);
  });
  it('actor: exposes the thin read route without model execution or new navigation records', async () => {
    const env = fixture();
    conversation(env, 'a', 'Actor result');
    env.store.close();
    env.record.closed = true;
    env.record.client = await KernelClient.open(env.directory);
    const result = await env.record.client.request<NavigationIndexPage>('control.navigationQuery', {
      realm: 'conversations',
      query: 'actor',
    });
    expect(result).toMatchObject({ total: 1, items: [{ taskId: 'a', title: 'Actor result' }] });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(await env.record.client.request('events', { taskId: 'a', after: 0 })).toEqual([]);
  });
});
