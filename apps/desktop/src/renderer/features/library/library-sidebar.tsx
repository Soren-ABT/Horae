import { useCallback, useEffect, useState } from 'react';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import type { KnowledgeLibraryPage } from '../../../../../../packages/contracts/src/knowledge-library.js';
import type { LibraryFilter } from './knowledge-library.js';
import './library-sidebar.css';

type LibraryDocument = KnowledgeLibraryPage['items'][number];

const filename = (document: LibraryDocument) => document.path.split('/').at(-1) ?? document.path;

const filters: Array<{ id: LibraryFilter; label: string; icon: string }> = [
  { id: 'all', label: '全部', icon: 'M4 4h6v6H4ZM14 4h6v6h-6ZM4 14h6v6H4ZM14 14h6v6h-6Z' },
  {
    id: 'markdown',
    label: '文档',
    icon: 'M13 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V10ZM13 3v7h7M9 14h6M9 17h6',
  },
  {
    id: 'text',
    label: '纯文本',
    icon: 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8Zm0 0v5h5M8 13h8M8 17h5',
  },
  {
    id: 'pdf',
    label: 'PDF',
    icon: 'M7 3h7l5 5v13H7ZM14 3v5h5M9 13h1.5a1.5 1.5 0 0 1 0 3H9Zm0 0v5',
  },
];

const fileIcon = (mediaType: string) =>
  mediaType === 'application/pdf'
    ? 'M7 3h7l5 5v13H7ZM14 3v5h5M9 13h1.5a1.5 1.5 0 0 1 0 3H9Zm0 0v5'
    : 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8Zm0 0v5h5';

export function LibrarySidebar({
  filter,
  onFilter,
  onImport,
  onOpenDocument,
  onSearch,
  onActivity,
  refreshKey = 0,
}: {
  filter: LibraryFilter;
  onFilter: (filter: LibraryFilter) => void;
  onImport: () => void;
  onOpenDocument: (document: LibraryDocument) => void;
  onSearch: () => void;
  onActivity: () => void;
  refreshKey?: number;
}) {
  const [recent, setRecent] = useState<LibraryDocument[]>([]);
  const [collections, setCollections] = useState<KnowledgeSummary[]>([]);
  const [expanded, setExpanded] = useState(false);

  const load = useCallback(async () => {
    try {
      const [page, list] = await Promise.all([
        window.horae.queryKnowledgeLibrary({ sort: 'recent', limit: 12 }),
        window.horae.listKnowledgeCollections({}),
      ]);
      setRecent(page.items);
      setCollections(list.collections);
    } catch {
      /* A reading failure leaves the sections empty; the library view reports it. */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const shown = expanded ? recent : recent.slice(0, 5);

  return (
    <div className="library-sidebar">
      <div className="library-sidebar-title">
        <h1>资料空间</h1>
        <div className="library-sidebar-actions">
          <button
            className="icon-button library-sidebar-search has-hint"
            aria-label="动态"
            onClick={onActivity}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8M13.7 21a2 2 0 0 1-3.4 0" />
            </svg>
            <span className="hint" aria-hidden="true">
              动态
            </span>
          </button>
          <button
            className="icon-button library-sidebar-search has-hint"
            aria-label="搜索资料"
            onClick={onSearch}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path d="M15.5 15.5 21 21M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z" />
            </svg>
            <span className="hint" aria-hidden="true">
              搜索
              <kbd>Ctrl+K</kbd>
            </span>
          </button>
        </div>
      </div>
      <button className="library-sidebar-row is-create" onClick={onImport}>
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          aria-hidden="true"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
        创建
      </button>
      <nav className="library-sidebar-nav" aria-label="资料类型">
        {filters.map((item) => (
          <button
            key={item.id}
            className={'library-sidebar-row' + (filter === item.id ? ' is-selected' : '')}
            aria-current={filter === item.id ? 'true' : undefined}
            onClick={() => onFilter(item.id)}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path d={item.icon} />
            </svg>
            {item.label}
          </button>
        ))}
      </nav>
      <section className="library-sidebar-section" aria-label="最近">
        <h2>最近</h2>
        {shown.map((document) => (
          <button
            key={document.generationHash + document.id}
            className="library-sidebar-row is-file"
            title={document.path}
            onClick={() => onOpenDocument(document)}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path d={fileIcon(document.mediaType)} />
            </svg>
            <span>{filename(document)}</span>
          </button>
        ))}
        {recent.length > 5 && (
          <button className="library-sidebar-more" onClick={() => setExpanded((value) => !value)}>
            {expanded ? '收起' : '展开显示'}
          </button>
        )}
        {!recent.length && <p className="library-sidebar-empty">还没有资料</p>}
      </section>
      {collections.length > 0 && (
        <section className="library-sidebar-section" aria-label="资料空间">
          <h2>资料空间</h2>
          {collections.map((collection) => (
            <div className="library-sidebar-row is-collection" key={collection.id}>
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                aria-hidden="true"
              >
                <path d="M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Zm0 3h18" />
              </svg>
              <span>{collection.label}</span>
              <small>{collection.documentCount}</small>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
