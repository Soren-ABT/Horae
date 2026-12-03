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
      !basename(env.directory).startsWith('horae-navigation-adaptive-')
    )
      throw Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-navigation-adaptive-'));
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
function pages(
  reader: { query(input: unknown): NavigationIndexPage },
  input: QueryNavigationIndexInput,
) {
  const result: NavigationIndexPage[] = [];
  let page = reader.query(input);
  for (;;) {
    result.push(page);
    if (!page.nextCursor) return result;
    if (result.length > 100) throw Error('PAGING_DID_NOT_FINISH');
    page = reader.query({ ...input, cursor: page.nextCursor });
  }
}
function equivalent(env: ReturnType<typeof fixture>, input: QueryNavigationIndexInput) {
  const expected = pages(env.frozen, input),
    actual = pages(env.navigation, { ...input, cursorVersion: 2 });
  expect(actual.length).toBe(expected.length);
  for (let n = 0; n < actual.length; n++) {
    expect(actual[n]!.items).toEqual(expected[n]!.items);
    expect(actual[n]!.total).toBe(expected[n]!.total);
    expect(actual[n]!.searchScope).toBe(expected[n]!.searchScope);
    expect(actual[n]!.nextCursor?.offset).toBe(expected[n]!.nextCursor?.offset);
  }
}
function observeSort(env: ReturnType<typeof fixture>) {
  // Configure both real readers before replacing the registered SQL callback.
  env.navigation.query({ realm: 'conversations', cursorVersion: 2 });
  env.frozen.query({ realm: 'conversations' });
  const sort = vi.fn((value: string, lower: number) =>
    Buffer.from(lower ? value.toLowerCase() : value, 'utf16le').swap16(),
  );
  env.store.db.function('navigation_query_sort', { deterministic: true }, sort);
  return sort;
}
function ledger(env: ReturnType<typeof fixture>) {
  return ['records', 'events', 'receipts', 'metadata'].map((table) =>
    env.store.db.prepare(`SELECT * FROM ${table}`).all(),
  );
}

it.each([
  ['ASCII', ['Alpha', 'alpha', 'Zebra', 'a! punctuation', 'A0', 'a\tcontrol']],
  ['BMP', ['Äpfel', 'äPFEL', 'İstanbul', 'i\u0307stanbul', 'Σ', 'σ', '中文']],
  ['astral', ['𐀀', '😀', '𐀀 same', '😀 same']],
  ['mixed', ['Alpha', 'alpha', '\uE000', '𐀀', '😀', 'İ dotted', 'i\u0307 dotted']],
  ['NUL', ['Alpha', 'a\0b', 'a\0A', '\0first', 'a', 'A\0b']],
] as const)('matches frozen v1 pages and complete fields for %s titles', (_label, titles) => {
  const env = setup();
  const ids = ['same-z', 'same-A', 'same-a', 'same-0', 'same\n', 'same\u2028', 'same\u2029'];
  titles.forEach((title, index) => conversation(env, ids[index]!, title));
  for (const query of ['', 'A', 'i\u0307', '😀', 'absent'])
    equivalent(env, { realm: 'conversations', archived: 'include', query, limit: 2 });
});

it('uses no JS sort callback for the complete filtered ASCII set, including equal-title IDs', () => {
  const env = setup();
  env.navigation.projectCreate({ id: 'p', name: 'Project', roots: [], primaryRootId: null });
  for (const id of ['same-z', 'same-A', 'same-a', 'same-0', 'same\n', 'same\u2028']) {
    conversation(env, id, 'ASCII Equal');
    env.store.putRecord('navigation-conversation', id, {
      taskId: id,
      title: 'ASCII Equal',
      revision: 2,
      archived: true,
      pinned: false,
      projectId: 'p',
      updatedAt: '2026-11-01T00:00:02.000Z',
    });
  }
  conversation(env, 'excluded-unicode', 'İ ASCII excluded');
  conversation(env, 'excluded-nul', 'ASCII\0excluded');
  const input = {
    realm: 'conversations',
    query: 'ascii',
    archived: 'only',
    projectId: 'p',
    limit: 2,
  } as const;
  const expected = pages(env.frozen, input),
    sort = observeSort(env);
  const actual = pages(env.navigation, { ...input, cursorVersion: 2 });
  expect(actual.map((page) => page.items)).toEqual(expected.map((page) => page.items));
  expect(actual.map((page) => page.total)).toEqual(expected.map((page) => page.total));
  expect(sort).not.toHaveBeenCalled();
});

it('uses the original UTF16 BLOB key for every row when the matching set is mixed', () => {
  const env = setup();
  const titles = ['Alpha', 'alpha', '\uE000', '𐀀', '😀', 'İ dotted', 'i\u0307 dotted'];
  titles.forEach((title, index) => conversation(env, `mixed-${index}`, title));
  const expected = env.frozen.query({ realm: 'conversations', limit: 50 });
  const sort = observeSort(env);
  expect(
    env.navigation.query({ realm: 'conversations', cursorVersion: 2, limit: 50 }).items,
  ).toEqual(expected.items);
  expect(sort.mock.calls.map(([title]) => title)).toEqual(expect.arrayContaining(titles));
  expect(sort.mock.calls.every(([, lower]) => lower === 1)).toBe(true);
});

it('keeps empty pages, total boundaries, old cursors and every persisted ledger unchanged', () => {
  const env = setup();
  const sort = observeSort(env);
  expect(env.navigation.query({ realm: 'conversations', cursorVersion: 2 })).toMatchObject({
    items: [],
    total: 0,
    nextCursor: null,
  });
  conversation(env, 'a', 'Alpha');
  conversation(env, 'b', 'Beta');
  const before = ledger(env);
  const first = env.navigation.query({ realm: 'conversations', cursorVersion: 2, limit: 1 });
  expect(
    env.navigation.query({ realm: 'conversations', cursor: { ...first.nextCursor!, offset: 2 } }),
  ).toMatchObject({ items: [], total: 2, nextCursor: null });
  expect(() =>
    env.navigation.query({ realm: 'conversations', cursor: { ...first.nextCursor!, offset: 3 } }),
  ).toThrow(expect.objectContaining({ code: 'INVALID_NAVIGATION_CURSOR' }));
  expect(
    env.navigation.query({ realm: 'conversations', query: 'missing', cursorVersion: 2 }),
  ).toMatchObject({ items: [], total: 0 });
  expect(sort).not.toHaveBeenCalled();
  const old = env.frozen.query({ realm: 'conversations', limit: 1 });
  const request = { realm: 'conversations', cursor: old.nextCursor!, limit: 1 } as const;
  expect(env.navigation.query(request)).toEqual(env.frozen.query(request));
  expect(ledger(env)).toEqual(before);
});

it('keeps revision cursor invalidation and rollback when the matching sort domain changes', () => {
  const env = setup();
  conversation(env, 'a', 'Alpha');
  conversation(env, 'b', 'Beta');
  const first = env.navigation.query({ realm: 'conversations', cursorVersion: 2, limit: 1 });
  const request = { realm: 'conversations', cursor: first.nextCursor!, limit: 1 } as const;
  const oldNext = env.navigation.query(request),
    before = ledger(env);
  expect(() =>
    env.store.transaction(() => {
      conversation(env, 'c', '𐀀');
      expect(() => env.navigation.query(request)).toThrow(
        expect.objectContaining({ code: 'NAVIGATION_INDEX_CHANGED' }),
      );
      equivalent(env, { realm: 'conversations', limit: 2 });
      throw Error('ROLLBACK');
    }),
  ).toThrow('ROLLBACK');
  expect(env.navigation.query(request)).toEqual(oldNext);
  expect(ledger(env)).toEqual(before);
});

it('retains legacy routing for NUL and unpaired-surrogate queries', () => {
  const env = setup();
  ['a\0b', '😀 supplementary', 'Alpha'].forEach((title, index) =>
    conversation(env, `edge-${index}`, title),
  );
  for (const query of ['\0', 'a\0b', '\uD83D', '\uDE00']) {
    const input = { realm: 'conversations', query, limit: 1 } as const;
    expect(env.navigation.query({ ...input, cursorVersion: 2 })).toEqual(env.frozen.query(input));
  }
});

it('does not convert a malformed non-text organization title into a valid ASCII sort key', () => {
  const env = setup();
  conversation(env, 'a', 'Alpha');
  env.navigation.conversationUpdate({ taskId: 'a', expectedRevision: 1, title: 'Alpha' });
  const organization = env.store.getRecord<Record<string, unknown>>(
    'navigation-conversation',
    'a',
  )!;
  env.store.putRecord('navigation-conversation', 'a', { ...organization, title: 123 });
  expect(() => env.frozen.query({ realm: 'conversations' })).toThrow();
  expect(() => env.navigation.query({ realm: 'conversations', cursorVersion: 2 })).toThrow();
});
