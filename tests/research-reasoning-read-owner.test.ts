import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserResearchView } from '../packages/contracts/src/research.js';
import type { UserResearchSourcesPage } from '../packages/contracts/src/research-source-query.js';
import { createReasoningQueryReader } from '../apps/desktop/src/renderer/reasoning-query-driver.js';
import { ReasoningRequestScope } from '../apps/desktop/src/renderer/reasoning-request-scope.js';
import { createResearchStateReader } from '../apps/desktop/src/renderer/research-read-driver.js';
import { createResearchSourceReader } from '../apps/desktop/src/renderer/research-source-driver.js';

type Kind = 'reasoning' | 'research' | 'sources';
function sourcePage(serial = 1): UserResearchSourcesPage {
  return {
    items: [],
    total: 0,
    complete: true,
    catalogHash: 'c'.repeat(64),
    nextCursor: null,
    scannedBytes: serial,
    unavailableCount: 0,
    unavailable: [],
    assurance: 'registered-read-candidates-require-independent-check',
  };
}
function fixture(kind: Kind) {
  let identity = 'authority-a',
    serial = 0,
    active = 0,
    maximum = 0;
  const generation = { current: 0 },
    alive = { current: true };
  const publications: number[] = [],
    errors: string[] = [],
    loading: boolean[] = [];
  const reject = new Set<number>();
  const scope = new ReasoningRequestScope(identity);
  let roster: UserResearchSourcesPage | null = null;
  const read = async () => {
    const id = ++serial;
    maximum = Math.max(maximum, ++active);
    await new Promise((resolve) => setTimeout(resolve, 8000));
    active--;
    if (reject.has(id)) throw new Error('late-' + id);
    return id;
  };
  function reasoningReader() {
    const selected = identity;
    return createReasoningQueryReader({
      taskId: 'task-a',
      offset: 0,
      selectedId: null,
      generation,
      selectedRef: { current: null },
      pendingRef: { current: null },
      setOffset: vi.fn(),
      setList: (value) => publications.push((value as unknown as { serial: number }).serial),
      setDetail: vi.fn(),
      setCurrent: vi.fn(),
      setSelectedId: vi.fn(),
      storedPending: { error: '' },
      setError: (value) => {
        if (typeof value === 'string' && value) errors.push(value);
      },
      rejectedRef: { current: null },
      acknowledge: async () => {},
      revision: 1,
      scope,
      api: {
        getUserReasoningHistory: async () => ({
          units: [],
          total: 0,
          offset: 0,
          latestId: null,
          nextOffset: null,
          serial: await read(),
        }),
        getUserReasoningChanges: async () => {
          throw new Error('No unit expected');
        },
      },
      isSelected: () => selected === identity,
    });
  }
  const stateReader =
    kind === 'research'
      ? createResearchStateReader({
          taskId: 'task-a',
          identity: () => identity,
          generation,
          alive,
          read: async () =>
            ({
              policy: null,
              dossier: null,
              check: null,
              serial: await read(),
            }) as unknown as UserResearchView,
          loading: (value) => loading.push(value),
          publish: (value) => publications.push((value as unknown as { serial: number }).serial),
          failed: (message) => errors.push(message),
        })
      : null;
  const sourceReader =
    kind === 'sources'
      ? createResearchSourceReader({
          taskId: 'task-a',
          identity: () => identity,
          query: () => '',
          generation,
          alive,
          roster: () => roster,
          read: async () => sourcePage(await read()),
          publish: (update) => {
            roster = typeof update === 'function' ? update(roster) : update;
            if (roster) publications.push(roster.scannedBytes);
          },
          loading: (value) => loading.push(value),
          failed: (message) => errors.push(message),
        })
      : null;
  let queryReader = kind === 'reasoning' ? reasoningReader() : null;
  const refresh = () =>
    queryReader?.refresh() ?? stateReader?.refresh() ?? sourceReader!.invalidate();
  return {
    publications,
    errors,
    loading,
    reject,
    initial: () => sourceReader?.load() ?? refresh(),
    refresh,
    changeScope() {
      identity = 'authority-b';
      generation.current++;
      scope.setIdentity(identity);
      if (queryReader) {
        queryReader.dispose();
        queryReader = reasoningReader();
      }
      return sourceReader?.load() ?? refresh();
    },
    dispose() {
      alive.current = false;
      queryReader?.dispose();
      stateReader?.dispose();
      sourceReader?.dispose();
    },
    stats: () => ({ started: serial, active, maximum }),
  };
}
afterEach(() => vi.useRealTimers());

describe.each<Kind>(['reasoning', 'research', 'sources'])(
  'actual %s product read driver',
  (kind) => {
    it('publishes each slow result during 3-second invalidations with one physical request and no permanent background loading lock', async () => {
      vi.useFakeTimers();
      const f = fixture(kind);
      void f.initial();
      const timer = setInterval(() => void f.refresh(), 3000);
      try {
        await vi.advanceTimersByTimeAsync(8000);
        expect(f.publications).toEqual([1]);
        const publishedLoading = f.loading.length;
        await vi.advanceTimersByTimeAsync(24000);
        expect(f.publications).toEqual([1, 2, 3, 4]);
        expect(f.stats()).toMatchObject({ started: 5, maximum: 1 });
        expect(f.loading.slice(publishedLoading).every((value) => value === false)).toBe(true);
        clearInterval(timer);
        f.dispose();
        await vi.advanceTimersByTimeAsync(8000);
        expect(f.stats().active).toBe(0);
        expect(f.publications).toEqual([1, 2, 3, 4]);
      } finally {
        clearInterval(timer);
        f.dispose();
      }
    });
    it('suppresses an old authority result and publishes only the newly selected scope', async () => {
      vi.useFakeTimers();
      const f = fixture(kind);
      void f.initial();
      await vi.advanceTimersByTimeAsync(1000);
      void f.changeScope();
      await vi.advanceTimersByTimeAsync(8000);
      expect(f.publications).toEqual([2]);
      expect(f.errors).toEqual([]);
      f.dispose();
    });
    it('publishes no success, error or loading-finally after its owner is disposed', async () => {
      vi.useFakeTimers();
      const f = fixture(kind);
      f.reject.add(1);
      void f.initial();
      await vi.advanceTimersByTimeAsync(1000);
      f.dispose();
      const loading = [...f.loading];
      await vi.advanceTimersByTimeAsync(8000);
      expect(f.publications).toEqual([]);
      expect(f.errors).toEqual([]);
      expect(f.loading).toEqual(loading);
      expect(f.stats().active).toBe(0);
    });
  },
);

describe('actual source pagination driver', () => {
  it('keeps an explicit next-page cursor queued ahead of background invalidations', async () => {
    vi.useFakeTimers();
    const calls: Array<{ cursor?: string }> = [];
    const cursor = 'd'.repeat(64);
    let roster: UserResearchSourcesPage | null = null;
    const reader = createResearchSourceReader({
      taskId: 'task',
      identity: () => 'scope',
      query: () => '',
      generation: { current: 0 },
      alive: { current: true },
      roster: () => roster,
      read: async (input) => {
        calls.push(input);
        await new Promise((resolve) => setTimeout(resolve, 8000));
        return {
          ...sourcePage(),
          nextCursor: input.cursor ? null : cursor,
          items: [{ source: { id: input.cursor ? 'two' : 'one' } }],
        } as UserResearchSourcesPage;
      },
      publish: (update) => {
        roster = typeof update === 'function' ? update(roster) : update;
      },
      loading: () => {},
      failed: (message) => {
        throw new Error(message);
      },
    });
    void reader.load();
    await vi.advanceTimersByTimeAsync(8000);
    void reader.invalidate();
    await vi.advanceTimersByTimeAsync(1000);
    void reader.load(cursor);
    void reader.invalidate();
    void reader.invalidate();
    await vi.advanceTimersByTimeAsync(7000);
    expect(calls[2]?.cursor).toBe(cursor);
    await vi.advanceTimersByTimeAsync(8000);
    expect(roster?.items.map((item) => item.source.id)).toEqual(['one', 'two']);
    reader.dispose();
  });
  it('rejects a changed catalog during pagination instead of weakening the original cursor fence', async () => {
    const cursor = 'd'.repeat(64);
    let roster: UserResearchSourcesPage | null = { ...sourcePage(), nextCursor: cursor };
    const errors: string[] = [];
    const reader = createResearchSourceReader({
      taskId: 'task',
      identity: () => 'scope',
      query: () => '',
      generation: { current: 0 },
      alive: { current: true },
      roster: () => roster,
      read: async () => ({ ...sourcePage(), catalogHash: 'e'.repeat(64) }),
      publish: (update) => {
        roster = typeof update === 'function' ? update(roster) : update;
      },
      loading: () => {},
      failed: (message) => errors.push(message),
    });
    await reader.load(cursor);
    expect(errors).toEqual(['读取来源列表已变化，请重新载入。']);
    expect(roster).toBeNull();
    reader.dispose();
  });
});
