import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browser, render } from './fixtures/renderer-hooks.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import { LibraryDocumentRows } from '../apps/desktop/src/renderer/features/library/knowledge-library.js';
import { LibrarySearch } from '../apps/desktop/src/renderer/features/library/library-controls.js';
import { KnowledgeDocumentPreview } from '../apps/desktop/src/renderer/features/library/knowledge-document-preview.js';
import {
  focusMatch,
  matchLocation,
  matchSelection,
} from '../apps/desktop/src/renderer/features/library/library-match.js';
import { useLibraryQuery } from '../apps/desktop/src/renderer/features/library/library-query.js';
import { PDF_KNOWLEDGE_EXTRACTOR } from '../packages/contracts/src/pdf.js';
import type { KnowledgeLibraryPage } from '../packages/contracts/src/knowledge-library.js';

const bytes = (text: string) => new TextEncoder().encode(text).length;
const header = '📄 序章\r\n';
const quote = '正文🪴\n下一行';
const source = header + quote + '\n结尾';
const match = {
  excerpt: quote,
  offsetBytes: bytes(header),
  bytesRead: bytes(quote),
  startLine: 2,
  endLine: 3,
  score: 2.3,
};
const hash = 'a'.repeat(64);
const item = {
  collectionId: 'guides',
  collectionLabel: 'Guides',
  generationHash: hash,
  id: 'b'.repeat(64),
  artifactHash: 'c'.repeat(64),
  path: 'docs/manual.md',
  title: 'Manual',
  importedAt: '2026-12-20T00:00:00.000Z',
  size: bytes(source),
  mediaType: 'text/markdown' as const,
  provenance: 'user-imported-text' as const,
  extractor: 'utf8-identity-v1' as const,
};
const pdf = {
  ...item,
  id: 'd'.repeat(64),
  path: 'manual.pdf',
  mediaType: 'application/pdf' as const,
  provenance: 'user-imported-pdf' as const,
  extractor: PDF_KNOWLEDGE_EXTRACTOR,
  match: { ...match, pageIndex: 2 },
  origin: {
    pageCount: 3,
    originalSize: 3210,
    originalHash: 'e'.repeat(64),
    extractionHash: 'f'.repeat(64),
    coverage: {
      extractedPages: 3,
      noTextPages: 0,
      failedPages: 0,
      notAttemptedPages: 0,
      limitExceededPages: 0,
      complete: true,
    },
  },
};
const metadata: KnowledgeLibraryPage = {
  items: [item],
  total: 1,
  nextCursor: null,
  catalogHash: hash,
  searchScope: 'all-registered-document-names-and-sources',
};
const body: KnowledgeLibraryPage = {
  ...metadata,
  items: [{ ...item, match }],
  searchScope: 'all-registered-document-content',
};
const listKnowledgeCollections = async () => ({ collections: [], nextOffset: null });
const search = (query: string, scope: 'content' | 'metadata' = 'content') =>
  render(() => useLibraryQuery(query.trim(), 'recent', 'all', undefined, undefined, 0, scope));
const neverFetch = vi.fn(() => {
  throw new Error('Unexpected network request');
});
beforeEach(() => {
  vi.useFakeTimers();
  browser({});
  neverFetch.mockClear();
  vi.stubGlobal('fetch', neverFetch);
});
afterEach(() => {
  setInterfaceLanguage('zh-CN');
  expect(neverFetch).not.toHaveBeenCalled();
});

describe('local library query', () => {
  it('keeps metadata and empty searches on the original protocol even with the same catalog hash', async () => {
    const queryKnowledgeLibrary = vi.fn(async (input: { scope?: string }) =>
      input.scope === 'content' ? body : metadata,
    );
    browser({ listKnowledgeCollections, queryKnowledgeLibrary });
    search('manual', 'metadata');
    await vi.advanceTimersByTimeAsync(0);
    expect(queryKnowledgeLibrary).toHaveBeenCalledExactlyOnceWith({
      query: 'manual',
      sort: 'recent',
      limit: 50,
    });
    expect(search('manual', 'metadata').items).toEqual([item]);
    expect(search('manual').items).toEqual([]);
    await vi.advanceTimersByTimeAsync(400);
    expect(search('manual').items[0]?.match).toEqual(match);
    search('  ');
    await vi.advanceTimersByTimeAsync(0);
    expect(queryKnowledgeLibrary).toHaveBeenLastCalledWith({ sort: 'recent', limit: 50 });
    expect(search('').items).toEqual([item]);
  });

  it('collapses typing, applies folder, sort and media filters and appends pages in relevance order', async () => {
    const cursor = { catalogHash: hash, offset: 1 };
    const queryKnowledgeLibrary = vi.fn(async (input: { cursor?: unknown }) => ({
      ...body,
      total: 2,
      nextCursor: input.cursor ? null : cursor,
      items: input.cursor
        ? [{ ...item, path: 'aaa.md', match: { ...match, score: 0.2 } }]
        : body.items,
    }));
    browser({ listKnowledgeCollections, queryKnowledgeLibrary });
    const update = (query: string) =>
      render(() => useLibraryQuery(query, 'name', 'markdown', 'guides', undefined, 0, 'content'));
    update('正');
    await vi.advanceTimersByTimeAsync(300);
    update('正文');
    await vi.advanceTimersByTimeAsync(399);
    expect(queryKnowledgeLibrary).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const request = {
      scope: 'content',
      query: '正文',
      folder: 'guides',
      mediaType: 'text/markdown',
      limit: 50,
      sort: 'name',
    };
    expect(queryKnowledgeLibrary).toHaveBeenCalledExactlyOnceWith(request);
    const first = update('正文');
    await first.load(first.page!.nextCursor!);
    expect(queryKnowledgeLibrary).toHaveBeenLastCalledWith({ ...request, cursor });
    expect(update('正文').items.map((doc) => doc.path)).toEqual(['docs/manual.md', 'aaa.md']);
    expect(update('正文').page?.nextCursor).toBeNull();
  });

  it('does not display late results or expose a stale cursor after a scope change', async () => {
    let resolve!: (value: KnowledgeLibraryPage) => void;
    const delayed = new Promise<KnowledgeLibraryPage>((done) => {
      resolve = done;
    });
    const queryKnowledgeLibrary = vi.fn(async (input: { scope?: string }) =>
      input.scope === 'content' ? delayed : metadata,
    );
    browser({ listKnowledgeCollections, queryKnowledgeLibrary });
    search('正文');
    await vi.advanceTimersByTimeAsync(400);
    search('正文', 'metadata');
    resolve({ ...body, nextCursor: { catalogHash: hash, offset: 50 } });
    await vi.advanceTimersByTimeAsync(0);
    const result = search('正文', 'metadata');
    expect(result.items).toEqual([item]);
    expect(result.page?.nextCursor).toBeNull();
    expect(result.loading).toBe(false);
  });

  it('enforces UTF-8 bytes and rejects malformed terms before any IPC, including manual reloads', async () => {
    const queryKnowledgeLibrary = vi.fn(async () => body);
    browser({ listKnowledgeCollections, queryKnowledgeLibrary });
    for (const query of ['字'.repeat(86), 'a'.repeat(257), 'a\tb', 'a\ud800']) {
      const invalid = search(query);
      expect(invalid.invalid).toBe(true);
      expect(invalid.error).toContain('256');
      await invalid.load();
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(queryKnowledgeLibrary).not.toHaveBeenCalled();
    search('字'.repeat(85) + 'a');
    await vi.advanceTimersByTimeAsync(400);
    expect(queryKnowledgeLibrary).toHaveBeenCalledTimes(1);
  });

  it('does not silently present metadata matches if the server lacks content search', async () => {
    browser({ listKnowledgeCollections, queryKnowledgeLibrary: async () => metadata });
    search('正文');
    await vi.advanceTimersByTimeAsync(400);
    const result = search('正文');
    expect(result.items).toEqual([]);
    expect(result.error).toContain('正文搜索暂不可用');
  });

  it('localizes invalid-term feedback, avoids retries, and accepts the next query', async () => {
    const queryKnowledgeLibrary = vi
      .fn(async () => body)
      .mockRejectedValueOnce(
        Object.assign(new Error('Invalid request'), { code: 'INVALID_QUERY' }),
      );
    browser({ listKnowledgeCollections, queryKnowledgeLibrary });
    search('...');
    await vi.advanceTimersByTimeAsync(400);
    const failed = search('...');
    expect(failed.error).toContain('1 到 64');
    expect(failed.invalid).toBe(true);
    await failed.load();
    expect(queryKnowledgeLibrary).toHaveBeenCalledTimes(1);
    search('正文');
    await vi.advanceTimersByTimeAsync(400);
    expect(search('正文').items).toEqual(body.items);
  });

  it('discards an obsolete page cursor when the library changes between reads', async () => {
    const cursor = { catalogHash: hash, offset: 1 };
    const queryKnowledgeLibrary = vi
      .fn(async () => body)
      .mockResolvedValueOnce({ ...body, total: 2, nextCursor: cursor })
      .mockRejectedValueOnce(
        Object.assign(new Error('Changed'), { code: 'KNOWLEDGE_LIBRARY_CHANGED' }),
      );
    browser({ listKnowledgeCollections, queryKnowledgeLibrary });
    search('正文');
    await vi.advanceTimersByTimeAsync(400);
    await search('正文').load(cursor);
    const stale = search('正文');
    expect(stale.page).toBeNull();
    expect(stale.error).toContain('资料目录已变化');
    await stale.load();
    expect(search('正文').page?.total).toBe(1);
  });
});

describe('search controls and results', () => {
  it('keeps the old name field and does not submit partial IME input', () => {
    const setQuery = vi.fn();
    const update = (scope: 'content' | 'metadata') =>
      render(() =>
        LibrarySearch({
          scope,
          setScope: vi.fn(),
          query: '',
          setQuery,
          typeFilter: 'all',
          changeFilter: vi.fn(),
          invalid: false,
        }),
      );
    expect(renderToStaticMarkup(update('metadata'))).toContain('搜索资料名称');
    const controls = update('content');
    const html = renderToStaticMarkup(controls);
    expect(html).toContain('搜索资料正文');
    expect(html).toContain('value="content" selected');
    const input = controls.props.children[0].props.children[1];
    input.props.onCompositionStart({ currentTarget: { value: '' } });
    input.props.onChange({ target: { value: 'zheng' }, nativeEvent: { isComposing: true } });
    expect(setQuery).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(update('content'))).toContain('value="zheng"');
    input.props.onCompositionEnd({ currentTarget: { value: '正文' } });
    expect(setQuery).toHaveBeenCalledExactlyOnceWith('正文');
  });

  it.each(['list', 'grid'] as const)(
    'renders escaped excerpts, original lines and one-based PDF page numbers in %s view',
    (layout) => {
      const html = render(() =>
        renderToStaticMarkup(
          createElement(LibraryDocumentRows, {
            items: [{ ...item, match: { ...match, excerpt: '<b>文字</b>' } }, pdf],
            layout,
            opened: null,
            onOpen: vi.fn(),
          }),
        ),
      );
      expect(html).toContain('第 2–3 行');
      expect(html).toContain('物理第 3 页');
      expect(html).toContain('&lt;b&gt;文字&lt;/b&gt;');
      expect(html).not.toContain('<b>文字</b>');
      expect(matchLocation({ ...match, startLine: 3 })).toBe('第 3 行');
      setInterfaceLanguage('en-US');
      expect(matchLocation(match)).toBe('Lines 2–3');
      expect(matchLocation({ ...match, pageIndex: 0 })).toBe('Physical page 1');
    },
  );
});

const preview = (document: KnowledgeLibraryPage['items'][number]) =>
  render(() =>
    renderToStaticMarkup(
      createElement(KnowledgeDocumentPreview, {
        collection: {
          id: item.collectionId,
          generationHash: hash,
          createdAt: item.importedAt,
          label: 'Guides',
        },
        document,
        match: document.match!,
        onClose: vi.fn(),
      }),
    ),
  );

describe('jump to the registered source', () => {
  it('narrows the preview to an exact match after multibyte context without editing the source hit', () => {
    const hit = focusMatch(match, '下一行');
    expect(hit.snippet).toBe('下一行');
    expect(hit.match).toMatchObject({
      offsetBytes: bytes(header + '正文🪴\n'),
      bytesRead: bytes('下一行'),
      startLine: 3,
      endLine: 3,
    });
    expect(match.excerpt).toBe(quote);
    expect(matchSelection(source, hit.match)).toMatchObject({
      selection: {
        start: source.indexOf('下一行'),
        end: source.indexOf('下一行') + '下一行'.length,
      },
    });
    expect(focusMatch(match, 'no exact phrase').match).toBe(match);
    const excerpt = 'a'.repeat(80) + '📄 终点 Target code';
    const folded = focusMatch({ ...match, excerpt }, 'target');
    expect(folded.snippet).toContain('📄 终点 Target code');
    expect(folded.match.excerpt).toBe('Target');
    expect(folded.match.contextOffsetBytes).toBeLessThan(folded.match.offsetBytes);
    expect(folded.snippet.length).toBeLessThan(40);
  });
  it('excludes a final line break from the human-readable location, preserving inclusive ranges', () => {
    expect(matchLocation({ ...match, excerpt: '正文\r\n' })).toBe('第 2 行');
    expect(matchLocation({ ...match, excerpt: '正文\r\n下一行\n', endLine: 4 })).toBe('第 2–3 行');
    expect(matchLocation({ ...match, excerpt: '正文\r\n下一行\n' })).toBe('第 2–3 行');
  });
  it('selects the original UTF-8 range without confusing emoji, CRLF or BOM with string offsets', () => {
    expect(matchSelection(source, match)).toEqual({
      initialMode: 'source',
      selection: { start: header.length, end: header.length + quote.length },
    });
    expect(
      matchSelection('\ufeff' + source, { ...match, offsetBytes: match.offsetBytes + 3 }),
    ).toMatchObject({
      selection: { start: header.length + 1, end: header.length + 1 + quote.length },
    });
    expect(matchSelection(source, { ...match, offsetBytes: 1 })).toEqual({});
    expect(matchSelection(source, { ...match, bytesRead: 1 })).toEqual({});
    expect(matchSelection(source, { ...match, bytesRead: 99999 })).toEqual({});
    expect(matchSelection(source, { ...match, excerpt: 'unrelated' })).toEqual({});
    expect(matchSelection(source, undefined)).toEqual({});
  });

  it('opens a short Markdown source with the matching text highlighted', async () => {
    const getArtifact = vi.fn(async () => ({
      hash: item.artifactHash,
      size: item.size,
      content: source,
    }));
    browser({ getArtifact });
    preview({ ...item, match });
    await vi.advanceTimersByTimeAsync(0);
    const html = preview({ ...item, match });
    expect(getArtifact).toHaveBeenCalledExactlyOnceWith(item.artifactHash);
    expect(html).toContain('<mark aria-label="搜索命中">' + quote + '</mark>');
  });

  it('requests the matched physical PDF page with the original generation and library scope', () => {
    const getKnowledgePdfPage = vi.fn(() => new Promise(() => {}));
    browser({ getKnowledgePdfPage });
    preview(pdf);
    expect(getKnowledgePdfPage).toHaveBeenCalledExactlyOnceWith({
      collectionId: item.collectionId,
      generationHash: hash,
      documentId: pdf.id,
      scope: { kind: 'LIBRARY' },
      pageIndex: 2,
    });
  });

  it('opens large sources at an absolute byte offset with a way back to the beginning', async () => {
    const offsetBytes = 270_000;
    const size = offsetBytes + bytes(quote);
    const large = { ...item, size, match: { ...match, offsetBytes } };
    const getKnowledgeDocumentTextPage = vi.fn(async () => ({
      collectionId: item.collectionId,
      generationHash: hash,
      documentId: item.id,
      artifactHash: item.artifactHash,
      totalBytes: size,
      offsetBytes,
      bytesRead: bytes(quote),
      nextOffsetBytes: null,
      content: quote,
      contentHash: 'e'.repeat(64),
      encoding: 'utf8',
    }));
    browser({ getKnowledgeDocumentTextPage });
    preview(large);
    await vi.advanceTimersByTimeAsync(0);
    expect(getKnowledgeDocumentTextPage).toHaveBeenCalledExactlyOnceWith({
      collectionId: item.collectionId,
      generationHash: hash,
      documentId: item.id,
      scope: { kind: 'LIBRARY' },
      offsetBytes,
      maxBytes: 16384,
    });
    const html = preview(large);
    expect(html).toContain('从头阅读');
    expect(html).toContain('<mark aria-label="搜索命中">' + quote + '</mark>');
  });
});
