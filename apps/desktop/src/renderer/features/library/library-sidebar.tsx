import { t } from '../../i18n.js';
import { useEffect, useRef, useState } from 'react';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import type { KnowledgeLibraryPage } from '../../../../../../packages/contracts/src/knowledge-library.js';
import type { LibraryFilter } from './knowledge-library.js';
import './library-sidebar.css';
import { chooseLibraryFolder, useLibraryFolder } from './library-folders.js';
import {
  readRecentLibraryPage,
  refreshLibraryDirectory,
  subscribeLibrary,
} from './library-reads.js';
import { Icon, type IconName } from '../../icons.js';
import { fileIcon } from '../../file-icon.js';

type LibraryDocument = KnowledgeLibraryPage['items'][number];

const filename = (document: LibraryDocument) => document.path.split('/').at(-1) ?? document.path;

const filters: Array<{ id: LibraryFilter; label: string; icon: IconName }> = [
  { id: 'all', label: '全部资料', icon: 'grid' },
  { id: 'markdown', label: 'Markdown', icon: 'markdown' },
  { id: 'text', label: '纯文本', icon: 'file-text' },
  { id: 'pdf', label: 'PDF', icon: 'pdf' },
];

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
  const [folder] = useLibraryFolder();
  const [recent, setRecent] = useState<LibraryDocument[]>([]);
  const [collections, setCollections] = useState<KnowledgeSummary[]>([]);
  const [expanded, setExpanded] = useState(false);
  const previousRefresh = useRef(refreshKey);

  useEffect(() => {
    let request = 0;
    const load = async () => {
      const token = ++request;
      try {
        const page = await readRecentLibraryPage();
        if (token === request) setRecent(page.items.slice(0, 12));
      } catch {
        // The catalog surfaces read errors with its retry action.
      }
    };
    const off = subscribeLibrary({ onChange: load, onFolders: setCollections });
    void load();
    return () => {
      request++;
      off();
    };
  }, []);
  useEffect(() => {
    if (previousRefresh.current !== refreshKey) refreshLibraryDirectory();
    previousRefresh.current = refreshKey;
  }, [refreshKey]);

  const shown = expanded ? recent : recent.slice(0, 5);

  return (
    <div className="library-sidebar">
      <div className="library-sidebar-title">
        <h1>{t('资料空间')}</h1>
        <div className="library-sidebar-actions">
          <button
            className="icon-button library-sidebar-search has-hint"
            aria-label={t('动态')}
            onClick={onActivity}
          >
            <Icon name="bell" size={17} />
            <span className="hint" aria-hidden="true">
              {t('动态')}
            </span>
          </button>
          <button
            className="icon-button library-sidebar-search has-hint"
            aria-label={t('搜索资料')}
            onClick={onSearch}
          >
            <Icon name="search" size={17} />
            <span className="hint" aria-hidden="true">
              {t('搜索')}
              <kbd>Ctrl+K</kbd>
            </span>
          </button>
        </div>
      </div>
      <button className="library-sidebar-row is-create" onClick={onImport}>
        <Icon name="import" size={17} />
        {t('导入文件夹')}
      </button>
      <nav className="library-sidebar-nav" aria-label={t('资料类型')}>
        {filters.map((item) => (
          <button
            key={item.id}
            className={
              'library-sidebar-row' + (!folder && filter === item.id ? ' is-selected' : '')
            }
            aria-current={!folder && filter === item.id ? 'true' : undefined}
            onClick={() => {
              chooseLibraryFolder(null);
              onFilter(item.id);
            }}
          >
            <Icon name={item.icon} size={17} />
            {t(item.label)}
          </button>
        ))}
      </nav>
      <section className="library-sidebar-section" aria-label={t('最近')}>
        <h2>{t('最近导入')}</h2>
        {shown.map((document) => (
          <button
            key={document.generationHash + document.id}
            className="library-sidebar-row is-file"
            title={document.path}
            onClick={() => onOpenDocument(document)}
          >
            <Icon name={fileIcon(document.path, document.mediaType)} size={16} />
            <span>{filename(document)}</span>
          </button>
        ))}
        {recent.length > 5 && (
          <button className="library-sidebar-more" onClick={() => setExpanded((value) => !value)}>
            {expanded ? t('收起') : t('展开显示')}
          </button>
        )}
        {!recent.length && <p className="library-sidebar-empty">{t('还没有资料')}</p>}
      </section>
      {collections.length > 0 && (
        <section className="library-sidebar-section" aria-label={t('资料空间')}>
          <h2>{t('文件夹')}</h2>
          {collections.map((collection) => (
            <button
              className={
                'library-sidebar-row is-collection' +
                (folder?.id === collection.id ? ' is-selected' : '')
              }
              aria-current={folder?.id === collection.id ? 'true' : undefined}
              key={collection.id}
              onClick={() => {
                chooseLibraryFolder({ id: collection.id, label: collection.label });
                onFilter('all');
              }}
            >
              <Icon name="folder" size={15} />
              <span>{collection.label}</span>
              <small>{collection.documentCount}</small>
            </button>
          ))}
        </section>
      )}
    </div>
  );
}
