import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { KnowledgeLibraryPage } from '../../../../../../packages/contracts/src/knowledge-library.js';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import { t } from '../../i18n.js';
import {
  readRecentLibraryPage,
  refreshLibraryDirectory,
  subscribeLibrary,
} from './library-reads.js';
import { ReaderPages } from './reader-pages.js';

export type LibraryFilter = 'all' | 'markdown' | 'text' | 'pdf';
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
) {
  const [page, setPage] = useState<KnowledgeLibraryPage | null>(null);
  const [items, setItems] = useState<KnowledgeLibraryPage['items']>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Even after debounce a slow catalog scan can outlive several queries.
  // Collapse waiting scans without retaining any resolved search results.
  const [reads] = useState(() => new ReaderPages<KnowledgeLibraryPage>(0));
  const generation = useRef(0);
  const catalogHash = useRef<string | null>(null);
  const load = useCallback(
    async (cursor?: NonNullable<KnowledgeLibraryPage['nextCursor']>) => {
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
                ...(folderId ? { folder: folderId } : {}),
                sort,
                limit: 50,
                ...(typeFilter === 'all' ? {} : { mediaType: mediaTypes[typeFilter] }),
                ...(cursor ? { cursor } : {}),
              }),
        );
        if (!result || request !== generation.current) return;
        if (cursor && result.catalogHash !== cursor.catalogHash)
          throw new Error(t('资料目录已变化，请刷新后继续读取。'));
        if (!cursor && catalogHash.current === result.catalogHash) return;
        catalogHash.current = result.catalogHash;
        setPage(result);
        setItems((previous) => (cursor ? [...previous, ...result.items] : result.items));
      } catch (e) {
        if (request === generation.current)
          setError(e instanceof Error ? e.message : t('暂时无法读取资料，请重试。'));
      } finally {
        if (request === generation.current) setLoading(false);
      }
    },
    [search, sort, typeFilter, folderId, reads],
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
    const typing = search && search !== previousSearch.current;
    previousSearch.current = search;
    const timer = typing ? setTimeout(() => void load(), 100) : undefined;
    if (typing) setLoading(true);
    else void load();
    return () => {
      clearTimeout(timer);
      reads.cancel();
      generation.current++;
    };
  }, [load, search, reads]);
  return { page, items, loading, error, setError, load };
}
