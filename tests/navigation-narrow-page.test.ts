import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import type {
  NavigationIndexPage,
  QueryNavigationIndexInput,
} from '../packages/contracts/src/navigation-query.js';
import { NavigationAuthority as FrozenNavigationAuthority } from '../research/lifecycle-architecture-audit-20261110/p05-p08-baseline-build/dist/packages/kernel/src/navigation-state.js';

const opened: ReturnType<typeof fixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const env of opened.splice(0)) {
    env.artifacts.close();
    env.store.close();
    if (
      dirname(resolve(env.directory)) !== resolve(tmpdir()) ||
      !basename(env.directory).startsWith('horae-navigation-narrow-')
    )
      throw Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-navigation-narrow-'));
  const store = new Store(directory),
    artifacts = new ArtifactStore(directory);
  return {
    directory,
    store,
    artifacts,
    navigation: new NavigationAuthority(store, artifacts),
    frozen: new FrozenNavigationAuthority(store, artifacts),
  };
}
function setup() {
  const env = fixture();
  opened.push(env);
  return env;
}
function conversation(env: ReturnType<typeof fixture>, id: string, title: string) {
  env.store.putRecord('task', id, {
    id,
    title,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:01.000Z',
  });
  env.store.putRecord('user-root', id, { taskId: id });
}
function organize(
  env: ReturnType<typeof fixture>,
  id: string,
  fields: Record<string, unknown> = {},
) {
  env.store.putRecord('navigation-conversation', id, {
    taskId: id,
    title: `Organized ${id}`,
    revision: 2,
    projectId: null,
    archived: false,
    pinned: false,
    updatedAt: '2026-11-01T00:00:02.000Z',
    ...fields,
  });
}
function compare(env: ReturnType<typeof fixture>, input: QueryNavigationIndexInput) {
  let before = env.frozen.query(input),
    after = env.navigation.query({ ...input, cursorVersion: 2 });
  for (let page = 0; ; page++) {
    expect(after.items).toEqual(before.items);
    expect(after.total).toBe(before.total);
    expect(after.searchScope).toBe(before.searchScope);
    expect(after.nextCursor?.offset).toBe(before.nextCursor?.offset);
    if (!before.nextCursor) return after;
    if (page > 100) throw Error('PAGING_DID_NOT_FINISH');
    before = env.frozen.query({ ...input, cursor: before.nextCursor });
    after = env.navigation.query({ ...input, cursor: after.nextCursor! });
  }
}

it('hydrates complete selected fields with last-record live project labels and authoritative timestamps', () => {
  const env = setup();
  for (const [id, name, deletedAt] of [
    ['a-record', 'First', null],
    ['m-record', 'Last live', ''],
    ['z-record', 'Deleted', 'yes'],
  ])
    env.store.putRecord('navigation-project', String(id), {
      id: 'shared',
      name,
      deletedAt,
      roots: [],
      primaryRootId: null,
    });
  for (let n = 0; n < 9; n++) {
    const id = `task-${n}`;
    conversation(env, id, `Fallback ${n}`);
    organize(env, id, {
      title: n % 2 ? 'İ Unicode' : 'ASCII Equal',
      projectId: 'shared',
      archived: n % 3 === 0,
    });
  }
  const task = env.store.getRecord<Record<string, unknown>>('task', 'task-0')!;
  env.store.putRecord('task', 'task-0', { ...task, updatedAt: '2027-01-01T00:00:00.000Z' });
  compare(env, { realm: 'conversations', archived: 'include', limit: 2 });
  const all = env.navigation.query({
    realm: 'conversations',
    archived: 'include',
    limit: 50,
    cursorVersion: 2,
  });
  expect(
    all.items.every((item) => item.kind === 'conversation' && item.projectLabel === 'Last live'),
  ).toBe(true);
  expect(
    all.items.find((item) => item.kind === 'conversation' && item.taskId === 'task-0'),
  ).toMatchObject({ updatedAt: '2027-01-01T00:00:00.000Z' });
});

it('keeps archive truthiness and typed filters while distinguishing missing from null project fields', () => {
  const env = setup();
  const archived = [false, 0, '', null, true, 1, 'false', [], {}];
  archived.forEach((value, index) => {
    const id = `truthy-${index}`;
    conversation(env, id, `Fallback ${index}`);
    organize(env, id, { archived: value, projectId: index % 2 ? '7' : 7 });
  });
  conversation(env, 'fallback', 'Fallback');
  conversation(env, 'explicit-null', 'Explicit null');
  organize(env, 'explicit-null');
  for (const filter of [
    { archived: 'include' },
    { archived: 'only' },
    { archived: 'exclude' },
    { archived: 'include', projectId: null },
    { archived: 'include', projectId: '7' },
  ] as const)
    compare(env, { realm: 'conversations', ...filter, limit: 2 });
  // Missing projectId is an imported malformed shape that v1 cannot canonicalize.
  // Keep the existing v2 predicate distinction without calling it a v1 gold item.
  conversation(env, 'missing', 'Missing project');
  organize(env, 'missing');
  const { projectId: _project, ...missing } = env.store.getRecord<Record<string, unknown>>(
    'navigation-conversation',
    'missing',
  )!;
  env.store.putRecord('navigation-conversation', 'missing', missing);
  const unfiled = env.navigation.query({
    realm: 'conversations',
    archived: 'include',
    projectId: null,
    cursorVersion: 2,
  });
  expect(
    unfiled.items.map((item) => (item.kind === 'conversation' ? item.taskId : '')).sort(),
  ).toEqual(['explicit-null', 'fallback']);
});

it('materializes only key/title/needed predicates before the selected page, with no organization payload', () => {
  const env = setup();
  for (let n = 0; n < 7; n++) {
    const id = `thin-${n}`;
    conversation(env, id, 'ASCII title');
    organize(env, id, {
      title: 'ASCII title',
      archived: true,
      projectId: 'p',
      privateMemo: 'x'.repeat(16_000),
    });
  }
  const prepare = vi.spyOn(env.store.db, 'prepare');
  const page = env.navigation.query({
    realm: 'conversations',
    query: 'ascii',
    archived: 'only',
    projectId: 'p',
    cursorVersion: 2,
    limit: 2,
  });
  expect(page.items).toHaveLength(2);
  expect(page.total).toBe(7);
  const sql = String(
    prepare.mock.calls.find(([sql]) => String(sql).includes('matching AS MATERIALIZED'))![0],
  );
  const metadata = /metadata AS MATERIALIZED \(([\s\S]*?)\),\s*matching AS MATERIALIZED/.exec(
    sql,
  )![1]!;
  const row = env.store.db.prepare(`SELECT * FROM (${metadata}) LIMIT 1`).get() as Record<
    string,
    unknown
  >;
  expect(Object.keys(row).sort()).toEqual([
    'navigation_archived',
    'navigation_project_id',
    'navigation_sort_title',
    'taskId',
  ]);
  expect(Object.values(row).every((value) => typeof value !== 'string' || value.length < 100)).toBe(
    true,
  );
  for (const item of page.items)
    expect(Object.keys(item).some((key) => key.startsWith('navigation_'))).toBe(false);
});

it('keeps byte-trimmed cursor offsets and the nonzero total sentinel at offset exactly total', () => {
  const env = setup();
  for (const id of ['a', 'b', 'c']) conversation(env, id, 'Title '.repeat(8_000));
  const input = { realm: 'conversations', archived: 'include', limit: 3 } as const;
  const first = env.navigation.query({ ...input, cursorVersion: 2 });
  expect(first.items.length).toBeLessThan(3);
  expect(first.nextCursor?.offset).toBe(first.items.length);
  compare(env, input);
  const end: NavigationIndexPage = env.navigation.query({
    ...input,
    cursor: { version: 2, catalogHash: first.catalogHash, offset: 3 },
  });
  expect(end).toMatchObject({ items: [], total: 3, nextCursor: null });
  expect(env.navigation.query({ ...input, query: 'missing', cursorVersion: 2 })).toMatchObject({
    items: [],
    total: 0,
    nextCursor: null,
  });
  expect(() =>
    env.navigation.query({
      ...input,
      cursor: { version: 2, catalogHash: first.catalogHash, offset: 4 },
    }),
  ).toThrow(expect.objectContaining({ code: 'INVALID_NAVIGATION_CURSOR' }));
});

it('retains the oversized single-item error after narrow selection', () => {
  const env = setup();
  conversation(env, 'huge', 'x'.repeat(140_000));
  const input = { realm: 'conversations', archived: 'include' } as const;
  expect(() => env.frozen.query(input)).toThrow(
    expect.objectContaining({ code: 'NAVIGATION_QUERY_ITEM_TOO_LARGE' }),
  );
  expect(() => env.navigation.query({ ...input, cursorVersion: 2 })).toThrow(
    expect.objectContaining({ code: 'NAVIGATION_QUERY_ITEM_TOO_LARGE' }),
  );
});
