import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  QueryKnowledgeLibraryInputSchema,
  type KnowledgeLibraryPage,
} from '../../../../../../packages/contracts/src/knowledge-library.js';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import { t } from '../../i18n.js';
import {
  readRecentLibraryPage,
  refreshLibraryDirectory,
  subscribeLibrary,
} from './library-reads.js';
import { ReaderPages } from './reader-pages.js';

export type LibraryFilter = 'all' | 'markdown' | 'text' | 'pdf';
export type LibrarySearchScope = 'metadata' | 'content';
const emptyItems: KnowledgeLibraryPage['items'] = [];
const mediaTypes = {
  markdown: 'text/markdown',
  text: 'text/plain',
  pdf: 'application/pdf',
} as const;

export function useLibraryQuery(
  search: string,
  sort: 'recent' | 'name',
  typeFilter: LibraryFilter,
  folderId: string | undefined,
  seeds: KnowledgeSummary[] | undefined,
  importNonce: number,
  scope: LibrarySearchScope = 'metadata',
) {
  const content = scope === 'content' && !!search;
  const [rejected, setRejected] = useState<string | null>(null);
  const invalidTerms = content && rejected === search;
  const invalid =
    invalidTerms ||
    (content && !QueryKnowledgeLibraryInputSchema.safeParse({ query: search, scope }).success);
  // Never present a previous query's excerpts, count or cursor as results of the next search.
  const key = JSON.stringify([search, content, sort, typeFilter, folderId]);
  const [results, setResults] = useState<{
    key: string;
    page: KnowledgeLibraryPage;
    items: KnowledgeLibraryPage['items'];
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Even after debounce a slow catalog scan can outlive several queries.
  // Collapse waiting scans without retaining any resolved search results.
  const [reads] = useState(() => new ReaderPages<KnowledgeLibraryPage>(0));
  const generation = useRef(0);
  const load = useCallback(
    async (cursor?: NonNullable<KnowledgeLibraryPage['nextCursor']>) => {
      if (invalid) return;
      const request = ++generation.current;
      setLoading(true);
      setError('');
      try {
        const firstRecent =
          !cursor && !search && !folderId && sort === 'recent' && typeFilter === 'all';
        const result = await reads.read(cursor?.offset ?? 0, () =>
          firstRecent
            ? readRecentLibraryPage()
            : window.horae.queryKnowledgeLibrary({
                query: search,
                ...(content ? { scope: 'content' } : {}),
                ...(folderId ? { folder: folderId } : {}),
                sort,
                limit: 50,
                ...(typeFilter === 'all' ? {} : { mediaType: mediaTypes[typeFilter] }),
                ...(cursor ? { cursor } : {}),
              }),
        );
        if (!result || request !== generation.current) return;
        if (content && result.searchScope !== 'all-registered-document-content')
          throw new Error(t('正文搜索暂不可用，请重试。'));
        if (cursor && result.catalogHash !== cursor.catalogHash) {
          setResults(null);
          return setError(t('资料目录已变化，请刷新后继续读取。'));
        }
        setResults((previous) => {
          if (!cursor && previous?.key === key && previous.page.catalogHash === result.catalogHash)
            return previous;
          const items =
            cursor && previous?.key === key ? [...previous.items, ...result.items] : result.items;
          return { key, page: result, items };
        });
      } catch (e) {
        if (request !== generation.current) return;
        const code = e instanceof Error && 'code' in e ? e.code : undefined;
        if (content && code === 'INVALID_QUERY') return setRejected(search);
        if (code === 'KNOWLEDGE_LIBRARY_CHANGED') {
          setResults(null);
          return setError(t('资料目录已变化，请刷新后继续读取。'));
        }
        setError(e instanceof Error ? e.message : t('暂时无法读取资料，请重试。'));
      } finally {
        if (request === generation.current) setLoading(false);
      }
    },
    [search, content, invalid, key, sort, typeFilter, folderId, reads],
  );
  const seedVersion = seeds?.map((item) => item.generationHash).join('|') ?? '';
  const lastImport = useRef([seedVersion, importNonce] as const);
  useEffect(() => {
    if (lastImport.current[0] !== seedVersion || lastImport.current[1] !== importNonce)
      refreshLibraryDirectory();
    lastImport.current = [seedVersion, importNonce];
  }, [seedVersion, importNonce]);
  const refresh = useEffectEvent(() => void load());
  useEffect(() => subscribeLibrary({ onChange: refresh }), []);
  const previousSearch = useRef(search);
  useEffect(() => {
    const typing = search && (content || search !== previousSearch.current);
    previousSearch.current = search;
    setError('');
    if (!invalidTerms) setRejected(null);
    const timer =
      typing && !invalid ? setTimeout(() => void load(), content ? 400 : 100) : undefined;
    if (invalid) setLoading(false);
    else if (typing) setLoading(true);
    else void load();
    return () => {
      clearTimeout(timer);
      reads.cancel();
      generation.current++;
    };
  }, [load, search, content, invalid, invalidTerms, reads]);
  const current = results?.key === key ? results : null;
  return {
    page: current?.page ?? null,
    items: current?.items ?? emptyItems,
    content,
    invalid,
    loading,
    error: invalidTerms
      ? t('请输入 1 到 64 个不同的有效检索词。')
      : invalid
        ? t('正文搜索词最多 256 个 UTF-8 字节，不能包含控制字符。')
        : error,
    setError,
    load,
  };
}
