import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readRecentLibraryPage,
  refreshLibraryDirectory,
  subscribeLibrary,
} from '../apps/desktop/src/renderer/features/library/library-reads.js';
import { ReaderPages } from '../apps/desktop/src/renderer/features/library/reader-pages.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('library catalog reads', () => {
  it('shares the sidebar and catalog read and only repeats it when a generation changes', async () => {
    vi.useFakeTimers();
    const folder = 'papers-' + 'a'.repeat(20);
    const id = folder + '-' + 'b'.repeat(24);
    let version = 'v1';
    let emit = () => {};
    const off = vi.fn();
    const queryKnowledgeLibrary = vi.fn(async () => ({ items: [] }));
    const listKnowledgeCollections = vi.fn(async ({ offset }: { offset: number }) =>
      offset === 0
        ? { collections: [{ id, generationHash: version, documentCount: 1 }], nextOffset: 1 }
        : {
            collections: [{ id: id + '-pdf', generationHash: 'v1', documentCount: 2 }],
            nextOffset: null,
          },
    );
    vi.stubGlobal('window', {
      horae: {
        onChange: (listener: () => void) => {
          emit = listener;
          return off;
        },
        listKnowledgeCollections,
        queryKnowledgeLibrary,
      },
    });
    const onFolders = vi.fn();
    const stopSidebar = subscribeLibrary({ onChange: readRecentLibraryPage, onFolders });
    const stopCatalog = subscribeLibrary({ onChange: readRecentLibraryPage });
    try {
      await Promise.all([readRecentLibraryPage(), readRecentLibraryPage()]);
      await vi.advanceTimersByTimeAsync(0);
      expect(queryKnowledgeLibrary).toHaveBeenCalledExactlyOnceWith({ sort: 'recent', limit: 50 });
      expect(onFolders).toHaveBeenCalledWith([
        expect.objectContaining({ id: folder, documentCount: 3 }),
      ]);
      for (let i = 0; i < 5; i++) {
        emit();
        emit();
        await vi.advanceTimersByTimeAsync(610);
      }
      expect(queryKnowledgeLibrary).toHaveBeenCalledTimes(1);
      expect(listKnowledgeCollections).toHaveBeenCalledTimes(12);
      version = 'v2';
      refreshLibraryDirectory();
      await vi.advanceTimersByTimeAsync(0);
      expect(queryKnowledgeLibrary).toHaveBeenCalledTimes(2);
      expect(onFolders).toHaveBeenCalledTimes(2);
    } finally {
      stopSidebar();
      stopCatalog();
    }
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('releases failed or completed first pages for explicit retry and refresh', async () => {
    const queryKnowledgeLibrary = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [1] })
      .mockResolvedValueOnce({ items: [2] });
    vi.stubGlobal('window', { horae: { queryKnowledgeLibrary } });
    await expect(readRecentLibraryPage()).rejects.toThrow('offline');
    expect((await readRecentLibraryPage()).items).toEqual([1]);
    expect((await readRecentLibraryPage()).items).toEqual([2]);
  });

  it('stops directory pagination as soon as the last library surface leaves', async () => {
    vi.useFakeTimers();
    const listKnowledgeCollections = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { collections: [], nextOffset: 100 };
    });
    vi.stubGlobal('window', {
      horae: { onChange: () => () => {}, listKnowledgeCollections },
    });
    const stop = subscribeLibrary({ onChange: vi.fn() });
    await vi.advanceTimersByTimeAsync(1);
    stop();
    await vi.advanceTimersByTimeAsync(40);
    expect(listKnowledgeCollections).toHaveBeenCalledTimes(1);
  });
});

describe('per-reader page scheduling', () => {
  it('runs only the latest waiting catalog query after a slow failed scan', async () => {
    const reads = new ReaderPages<object>(0);
    const scan = vi.fn().mockRejectedValueOnce(new Error('catalog changed')).mockResolvedValue({});
    const read = (query: string) => reads.read(0, () => scan(query));
    const results = await Promise.allSettled([read('a'), read('ab'), read('abc')]);
    expect(scan.mock.calls).toEqual([['a'], ['abc']]);
    expect(results[0]?.status).toBe('rejected');
    expect(results[1]).toEqual({ status: 'fulfilled', value: undefined });
    expect(results[2]).toEqual({ status: 'fulfilled', value: {} });
  });

  it('only reads the initial and last of 20 rapid jumps, and reuses a validated back page', async () => {
    const pages = new ReaderPages<{ page: number }>(2);
    const fetchPage = vi.fn(async (page: number) => ({ page }));
    const read = (key: number) => pages.read(key, () => fetchPage(key));
    const results = await Promise.all(Array.from({ length: 20 }, (_, key) => read(key)));
    expect(results.at(-1)).toEqual({ page: 19 });
    expect(fetchPage.mock.calls).toEqual([[0], [19]]);
    await read(0);
    await read(1);
    await read(19);
    expect(fetchPage.mock.calls).toEqual([[0], [19], [1], [19]]);
  });

  it('rechecks restricted pages, including a second request while one is in flight', async () => {
    const pages = new ReaderPages<object>(0);
    const check = vi.fn().mockResolvedValueOnce({}).mockRejectedValue(new Error('revoked'));
    const first = pages.read(1, check);
    const second = pages.read(1, check);
    await expect(first).resolves.toEqual({});
    await expect(second).rejects.toThrow('revoked');
    await expect(pages.read(1, check)).rejects.toThrow('revoked');
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('drops queued work on close and never repopulates the cache from invalidated requests', async () => {
    const pages = new ReaderPages<object>(2);
    const fetchPage = vi.fn(async () => ({}));
    const first = pages.read(0, fetchPage);
    const next = pages.read(1, fetchPage);
    pages.cancel();
    await first;
    await expect(next).resolves.toBeUndefined();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    await pages.read(0, fetchPage);
    pages.invalidate();
    await pages.read(0, fetchPage);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('shares the same pending library page, and skips failed data on retry', async () => {
    const pages = new ReaderPages<object>(2);
    const fetchPage = vi.fn().mockRejectedValueOnce(new Error('bad hash')).mockResolvedValue({});
    const results = await Promise.allSettled([pages.read(0, fetchPage), pages.read(0, fetchPage)]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    await expect(pages.read(0, fetchPage)).resolves.toEqual({});
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });
});
