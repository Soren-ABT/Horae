import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { isFrontReader } from '../../reader-layer.js';
import { relativeTime } from '../../relative-time.js';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import type { KnowledgeCollectionPage } from '../../../../../../packages/contracts/src/user-knowledge.js';
import type { KnowledgeLibraryPage } from '../../../../../../packages/contracts/src/knowledge-library.js';
import { projectBytes } from '../../project.js';
import { DocumentReader } from '../../document-reader.js';
import { usePanelResize, PanelResizeHandle } from '../../panel-resize.js';
import {
  PdfReader,
  PdfImportControl,
  RegisteredKnowledgeText,
  type KnowledgeReaderScope,
} from './pdf-reader.js';

export type LibraryFilter = 'all' | 'markdown' | 'text' | 'pdf';
const mediaTypes = {
  markdown: 'text/markdown',
  text: 'text/plain',
  pdf: 'application/pdf',
} as const;
type LibraryDocument = KnowledgeCollectionPage['documents'][number];
type Perform = (label: string, job: () => Promise<unknown>) => Promise<void>;
export interface KnowledgeLibraryProps {
  busy: string;
  perform: Perform;
  collections?: KnowledgeSummary[];
  onImport?: () => void;
  filter?: LibraryFilter;
  onFilterChange?: (filter: LibraryFilter) => void;
  onChange?: () => void;
  importNonce?: number;
  /** A document chosen in the library sidebar opens its preview here. */
  focus?: KnowledgeLibraryPage['items'][number] | null;
  onFocusShown?: () => void;
}
const date = (value: string) =>
  new Date(value).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
const filename = (document: LibraryDocument) => document.path.split('/').at(-1) ?? document.path;
const failureMessage = (failure: unknown) =>
  failure instanceof Error ? failure.message : '暂时无法读取资料，请重试。';

function LibraryIcon({
  name,
  size = 18,
}: {
  name:
    | 'search'
    | 'upload'
    | 'grid'
    | 'list'
    | 'refresh'
    | 'document'
    | 'folder'
    | 'close'
    | 'arrow'
    | 'chevron'
    | 'filter';
  size?: number;
}) {
  const paths = {
    search: 'M15.5 15.5 21 21M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
    upload: 'M12 16V3m-4 4 4-4 4 4M4 14v6a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6',
    grid: 'M4 4h6v6H4ZM14 4h6v6h-6ZM4 14h6v6H4ZM14 14h6v6h-6Z',
    list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
    refresh: 'M20 7v5h-5M4 17v-5h5M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9',
    document: 'M13 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V10ZM13 3v7h7M9 14h6M9 17h6',
    folder: 'M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Zm0 3h18',
    close: 'm6 6 12 12M18 6 6 18',
    arrow: 'M5 12h14m-5-5 5 5-5 5',
    chevron: 'm7 10 5 5 5-5',
    filter: 'M4 6h16M7 12h10M10 18h4',
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

/** Metadata search and pagination cover the complete actor-owned catalog. */
export function KnowledgeLibrary({
  busy,
  perform,
  onImport,
  filter,
  onFilterChange,
  collections: seeds,
  importNonce = 0,
  focus,
  onFocusShown,
}: KnowledgeLibraryProps) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'recent' | 'name'>('recent');
  const [typeFilter, setTypeFilter] = useState<LibraryFilter>(filter ?? 'all');
  const [layout, setLayout] = useState<'list' | 'grid'>('list');
  const [page, setPage] = useState<KnowledgeLibraryPage | null>(null);
  const [items, setItems] = useState<KnowledgeLibraryPage['items']>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [opened, setOpened] = useState<KnowledgeLibraryPage['items'][number] | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const createId = useId();
  const filterId = useId();
  useEffect(() => {
    if (!focus) return;
    setOpened(focus);
    onFocusShown?.();
  }, [focus, onFocusShown]);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const createCommands = useRef<HTMLDivElement>(null);
  const folderCommand = useRef<HTMLButtonElement>(null);
  const filterTrigger = useRef<HTMLButtonElement>(null);
  const filterCommands = useRef<HTMLDivElement>(null);
  const closeCreate = (restoreFocus = false) => {
    setCreateOpen(false);
    if (restoreFocus) createTrigger.current?.focus({ preventScroll: true });
  };
  const closeFilter = (restoreFocus = false) => {
    setFilterOpen(false);
    if (restoreFocus) filterTrigger.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!createOpen && !filterOpen) return;
    const insideCreate = (target: Node) =>
      createTrigger.current?.contains(target) ||
      folderCommand.current?.contains(target) ||
      createCommands.current
        ?.querySelector('.pdf-import-control > .pdf-import-actions')
        ?.contains(target);
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (createOpen && !insideCreate(target)) setCreateOpen(false);
      if (
        filterOpen &&
        !filterTrigger.current?.contains(target) &&
        !filterCommands.current?.contains(target)
      )
        setFilterOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (filterOpen) {
        setFilterOpen(false);
        filterTrigger.current?.focus({ preventScroll: true });
      } else {
        setCreateOpen(false);
        createTrigger.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
      document.removeEventListener('keydown', escape);
    };
  }, [createOpen, filterOpen]);
  const generation = useRef(0);
  const catalogHash = useRef<string | null>(null);
  const load = useCallback(
    async (cursor?: NonNullable<KnowledgeLibraryPage['nextCursor']>) => {
      const request = ++generation.current;
      setLoading(true);
      setError('');
      try {
        const result = await window.horae.queryKnowledgeLibrary({
          query,
          sort,
          limit: 50,
          ...(typeFilter === 'all' ? {} : { mediaType: mediaTypes[typeFilter] }),
          ...(cursor ? { cursor } : {}),
        });
        if (request !== generation.current) return;
        if (cursor && result.catalogHash !== cursor.catalogHash)
          throw new Error('资料目录已变化，请刷新后继续读取。');
        if (!cursor && catalogHash.current === result.catalogHash) return;
        catalogHash.current = result.catalogHash;
        setPage(result);
        setItems((previous) => (cursor ? [...previous, ...result.items] : result.items));
      } catch (e) {
        if (request === generation.current) setError(failureMessage(e));
      } finally {
        if (request === generation.current) setLoading(false);
      }
    },
    [query, sort, typeFilter],
  );
  useEffect(() => {
    if (filter) setTypeFilter(filter);
  }, [filter]);
  const seedVersion = seeds?.map((item) => item.generationHash).join('|') ?? '';
  useEffect(() => {
    const timer = setTimeout(() => void load(), 100);
    return () => {
      clearTimeout(timer);
      generation.current++;
    };
  }, [load, seedVersion, importNonce]);
  const oldBusy = useRef(busy);
  useEffect(() => {
    if (oldBusy.current && !busy) void load();
    oldBusy.current = busy;
  }, [busy, load]);
  const changeFilter = (next: LibraryFilter) => {
    setTypeFilter(next);
    onFilterChange?.(next);
  };
  const importCollection = () => {
    if (onImport) {
      onImport();
      return;
    }
    void perform('library-import', async () => {
      await window.horae.importKnowledgeCollection();
      await load();
    });
  };
  return (
    <section className="library-view" aria-label="知识库资料空间">
      <header className="library-heading">
        <div>
          <h1>全部</h1>
        </div>
        <label className="library-search">
          <LibraryIcon name="search" />
          <span className="sr-only">搜索资料名称</span>
          <input
            value={query}
            maxLength={256}
            placeholder="搜索"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <button
          ref={createTrigger}
          className="library-import library-create-trigger"
          aria-label="创建资料"
          aria-expanded={createOpen}
          aria-controls={createId}
          onClick={() => {
            setCreateOpen((value) => !value);
            closeFilter();
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            setCreateOpen(true);
            closeFilter();
            requestAnimationFrame(() => folderCommand.current?.focus());
          }}
        >
          创建 <LibraryIcon name="chevron" size={16} />
        </button>
      </header>
      <div
        ref={createCommands}
        id={createId}
        className="library-import-controller"
        data-open={createOpen}
        onClick={(event) => {
          const button = event.target instanceof Element ? event.target.closest('button') : null;
          if (
            button?.parentElement ===
            createCommands.current?.querySelector('.pdf-import-control > .pdf-import-actions')
          )
            closeCreate(true);
        }}
      >
        <div className="library-folder-command" hidden={!createOpen}>
          <button
            ref={folderCommand}
            className="library-create-action"
            onClick={() => {
              closeCreate(true);
              importCollection();
            }}
            disabled={!!busy}
          >
            <LibraryIcon name="folder" />
            导入资料文件夹
          </button>
        </div>
        <PdfImportControl disabled={!!busy} onImported={() => void load()} />
      </div>
      <div className="library-toolbar">
        <nav className="library-tabs" aria-label="资料类型">
          {(
            [
              ['all', '全部'],
              ['markdown', 'Markdown'],
              ['text', '纯文本'],
              ['pdf', 'PDF'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={typeFilter === id ? 'is-selected' : ''}
              aria-current={typeFilter === id ? 'page' : undefined}
              onClick={() => changeFilter(id)}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="library-layout-switch" role="group" aria-label="资料展示方式">
          <div className="library-filter-menu">
            <button
              ref={filterTrigger}
              className="library-icon-button"
              aria-label="筛选资料"
              title="筛选与排序"
              aria-expanded={filterOpen}
              aria-controls={filterId}
              data-filtered={typeFilter !== 'all' || sort !== 'recent'}
              onClick={() => {
                setFilterOpen((value) => !value);
                closeCreate();
              }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowDown' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                setFilterOpen(true);
                closeCreate();
                requestAnimationFrame(() =>
                  filterCommands.current?.querySelector('select')?.focus(),
                );
              }}
            >
              <LibraryIcon name="filter" />
            </button>
            <div
              ref={filterCommands}
              id={filterId}
              className="library-filter-popup"
              role="dialog"
              aria-label="筛选与排序资料"
              hidden={!filterOpen}
            >
              <label>
                文件类型
                <select
                  aria-label="资料类型"
                  value={typeFilter}
                  onChange={(event) => changeFilter(event.target.value as LibraryFilter)}
                >
                  <option value="all">全部类型</option>
                  <option value="markdown">Markdown</option>
                  <option value="text">纯文本</option>
                  <option value="pdf">PDF</option>
                </select>
              </label>
              <label>
                排序方式
                <select
                  aria-label="资料排序"
                  value={sort}
                  onChange={(event) => setSort(event.target.value as typeof sort)}
                >
                  <option value="recent">最近导入</option>
                  <option value="name">名称</option>
                </select>
              </label>
              <div className="library-filter-actions">
                {(typeFilter !== 'all' || sort !== 'recent') && (
                  <button
                    className="text-button"
                    onClick={() => {
                      changeFilter('all');
                      setSort('recent');
                    }}
                  >
                    清除筛选
                  </button>
                )}
                <button
                  className="text-button"
                  onClick={() => {
                    closeFilter(true);
                    void load();
                  }}
                >
                  <LibraryIcon name="refresh" size={14} /> 刷新资料
                </button>
              </div>
            </div>
          </div>
          <span className="library-layout-divider" aria-hidden="true" />
          <button
            className="library-icon-button"
            aria-label="网格视图"
            aria-pressed={layout === 'grid'}
            onClick={() => setLayout('grid')}
          >
            <LibraryIcon name="grid" />
          </button>
          <button
            className="library-icon-button"
            aria-label="列表视图"
            aria-pressed={layout === 'list'}
            onClick={() => setLayout('list')}
          >
            <LibraryIcon name="list" />
          </button>
        </div>
      </div>
      {(loading || query || (page?.total ?? 0) > 0) && (
        <div className="library-results-meta" role="status">
          {loading && !page ? '正在读取资料…' : `${page?.total ?? 0} 篇资料`}
          {query && ' · 搜索全部已注册名称、路径和来源'}
        </div>
      )}
      {error && (
        <div className="library-error" role="alert">
          {error}
          <button className="text-button" onClick={() => void load()}>
            刷新
          </button>
        </div>
      )}
      {!loading && !error && page?.total === 0 && layout === 'list' && (
        <div className="library-list-heading">
          <span>名称</span>
          <span>来源</span>
          <span>上次活动时间</span>
        </div>
      )}
      {!loading && !error && page?.total === 0 ? (
        <div className="library-empty">
          <span className="library-empty-icon">
            <LibraryIcon name="document" size={24} />
          </span>
          <h2>{query || typeFilter !== 'all' ? '没有找到匹配资料' : '第一份资料，从这里开始'}</h2>
          <p>
            {query || typeFilter !== 'all'
              ? '试试其他名称、来源或资料类型。'
              : '把参考文档整理在这里，按需绑定到任务。'}
          </p>
          {!query && typeFilter === 'all' && (
            <button className="library-empty-import" onClick={importCollection}>
              导入资料文件夹
            </button>
          )}
        </div>
      ) : (
        <div className={'library-results library-results-' + layout}>
          {layout === 'list' && (
            <div className="library-list-heading">
              <span>名称</span>
              <span>来源</span>
              <span>上次活动时间</span>
            </div>
          )}
          <ul>
            {items.map((document) => (
              <li key={document.collectionId + document.generationHash + document.id}>
                <button
                  className="library-document"
                  aria-label={'查看资料 ' + filename(document)}
                  onClick={() => setOpened(document)}
                >
                  <span className="library-document-name">
                    <span className="library-file-mark">
                      <LibraryIcon name="document" size={19} />
                    </span>
                    <span title={filename(document)}>{filename(document)}</span>
                  </span>
                  <span
                    className="library-document-source"
                    title={document.collectionLabel + ' / ' + document.path}
                  >
                    {document.collectionLabel || '—'}
                  </span>
                  <time
                    className="library-document-date"
                    dateTime={document.importedAt}
                    title={date(document.importedAt)}
                  >
                    {relativeTime(document.importedAt)}
                  </time>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {page?.nextCursor && (
        <button
          className="library-text-button library-load-more"
          disabled={loading}
          onClick={() => void load(page.nextCursor!)}
        >
          {loading ? '正在读取…' : '载入更多资料'} · {items.length} / {page.total}
        </button>
      )}
      <footer className="library-footer">
        <span>资料导入后需在任务中明确绑定</span>
        <span>缺少文本层的 PDF 页会尝试使用 Windows OCR。原文件修改后可重新导入。</span>
      </footer>
      {opened && (
        <KnowledgeDocumentPreview
          key={opened.generationHash + opened.id}
          document={opened}
          collection={{
            id: opened.collectionId,
            label: opened.collectionLabel,
            createdAt: opened.importedAt,
            generationHash: opened.generationHash,
          }}
          onClose={() => setOpened(null)}
        />
      )}
    </section>
  );
}

interface KnowledgeDocumentPreviewProps {
  document: LibraryDocument;
  collection: Pick<KnowledgeSummary, 'id' | 'label' | 'createdAt' | 'generationHash'>;
  scope?: KnowledgeReaderScope;
  returnFocus?: HTMLElement | null;
  initialPageIndex?: number;
  onClose: () => void;
}
export function KnowledgeDocumentPreview(props: KnowledgeDocumentPreviewProps) {
  return (
    <KnowledgeDocumentPreviewBody
      key={JSON.stringify([
        props.collection.id,
        props.collection.generationHash,
        props.document.id,
        props.document.artifactHash,
        props.scope ?? { kind: 'LIBRARY' },
        props.initialPageIndex,
      ])}
      {...props}
    />
  );
}
function KnowledgeDocumentPreviewBody({
  document: source,
  collection,
  scope = { kind: 'LIBRARY' },
  returnFocus,
  initialPageIndex,
  onClose,
}: KnowledgeDocumentPreviewProps) {
  const dialog = useRef<HTMLElement>(null);
  const resize = usePanelResize({
    panelRef: dialog,
    getContainer: (element) => element.closest('.main-pane'),
    storageKey: 'horae.library-reader-width.v1',
    edge: 'start',
    min: 300,
    max: 720,
    defaultSize: 540,
    minRemaining: 360,
  });
  const previousFocus = useRef(returnFocus ?? (document.activeElement as HTMLElement | null));
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const canPreview =
    source.mediaType !== 'application/pdf' && source.size <= 256 * 1024 && scope.kind === 'LIBRARY';
  useEffect(() => {
    const previous = previousFocus.current;
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !document.querySelector('[data-search-palette-open]') &&
        isFrontReader(dialog.current)
      ) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', escape);
      if (previous?.isConnected && !previous.matches(':disabled')) previous.focus();
    };
  }, []);
  useEffect(() => {
    if (!canPreview) return;
    let active = true;
    setError('');
    setContent(null);
    void window.horae
      .getArtifact(source.artifactHash)
      .then((result) => {
        if (!active) return;
        if (result.hash !== source.artifactHash || result.size !== source.size)
          throw new Error('资料原件与已保存版本不一致。');
        setContent(result.content);
      })
      .catch((failure) => {
        if (active) setError(failureMessage(failure));
      });
    return () => {
      active = false;
    };
  }, [source.artifactHash, source.size, canPreview, retry]);
  return (
    <aside
      ref={dialog}
      className="library-preview"
      aria-label={filename(source)}
      style={resize.style}
    >
      <PanelResizeHandle resize={resize} label="调整资料阅读器宽度" />
      <header className="library-preview-heading">
        <span className="library-preview-icon">
          <LibraryIcon name="document" size={23} />
        </span>
        <div>
          <h2 id="library-preview-title">{filename(source)}</h2>
          <p>
            {collection.label} ·{' '}
            {source.mediaType === 'application/pdf'
              ? `PDF ${projectBytes(source.origin.originalSize)} · 提取文本 ${projectBytes(source.size)}`
              : projectBytes(source.size)}{' '}
            · {date(collection.createdAt)} 导入
          </p>
        </div>
        <button
          autoFocus
          className="library-icon-button"
          aria-label="关闭资料预览"
          onClick={onClose}
        >
          <LibraryIcon name="close" size={19} />
        </button>
      </header>
      {source.mediaType === 'application/pdf' ? (
        <PdfReader
          document={source}
          collectionId={collection.id}
          generationHash={collection.generationHash}
          scope={scope}
          {...(initialPageIndex !== undefined ? { initialPageIndex } : {})}
        />
      ) : !canPreview ? (
        <RegisteredKnowledgeText
          document={source}
          collectionId={collection.id}
          generationHash={collection.generationHash}
          scope={scope}
        />
      ) : !error && content !== null ? (
        <DocumentReader
          identity={JSON.stringify([collection.generationHash, source.id, source.artifactHash])}
          path={source.path}
          text={content}
          format={source.mediaType === 'text/markdown' ? 'markdown' : 'text'}
          complete={new TextEncoder().encode(content).byteLength === source.size}
          metadata={[
            { label: '来源', value: `本地导入 · ${source.path}` },
            { label: '资料库', value: collection.label },
            { label: '导入时间', value: new Date(collection.createdAt).toLocaleString('zh-CN') },
            { label: '原件大小', value: `${source.size.toLocaleString()} bytes` },
            { label: '原件 SHA-256', value: source.artifactHash },
            { label: '资料版本', value: collection.generationHash },
          ]}
        />
      ) : (
        <div className="library-preview-body">
          {error ? (
            <div className="library-preview-notice" role="alert">
              <h3>暂时无法打开资料</h3>
              <p>{error}</p>
              <button
                className="library-text-button"
                onClick={() => setRetry((value) => value + 1)}
              >
                重新读取
              </button>
            </div>
          ) : (
            <p className="library-preview-loading" role="status">
              正在打开原件…
            </p>
          )}
        </div>
      )}
    </aside>
  );
}
