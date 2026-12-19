import { fileIcon } from '../../file-icon.js';
import { locale, t, useInterfaceLanguage } from '../../i18n.js';
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import { isFrontReader } from '../../reader-layer.js';
import { relativeTime } from '../../relative-time.js';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import type { KnowledgeCollectionPage } from '../../../../../../packages/contracts/src/user-knowledge.js';
import type { KnowledgeLibraryPage } from '../../../../../../packages/contracts/src/knowledge-library.js';
import { projectBytes } from '../../project.js';
import { LayoutIcon, LibrarySearch } from './library-controls.js';
import { Icon } from '../../icons.js';
import { useLibraryFolder, chooseLibraryFolder } from './library-folders.js';
import { refreshLibraryDirectory } from './library-reads.js';
import { type LibraryFilter, useLibraryQuery } from './library-query.js';
import { DocumentReader } from '../../document-reader.js';
import { DocumentPreview } from '../../document-preview.js';
import type { PreviewFile } from '../../../shared/document-workbench.js';
import { usePanelResize, PanelResizeHandle } from '../../panel-resize.js';
import {
  PdfReader,
  PdfImportControl,
  RegisteredKnowledgeText,
  type KnowledgeReaderScope,
} from './pdf-reader.js';

export type { LibraryFilter } from './library-query.js';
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
const dateFormats = new Map<string, Intl.DateTimeFormat>();
function date(value: string) {
  const language = locale();
  let formatter = dateFormats.get(language);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormats.set(language, formatter);
  }
  return formatter.format(new Date(value));
}
const filename = (document: LibraryDocument) => document.path.split('/').at(-1) ?? document.path;
const failureMessage = (failure: unknown) =>
  failure instanceof Error ? failure.message : t('暂时无法读取资料，请重试。');

const LibraryDocumentRows = memo(function LibraryDocumentRows({
  items,
  layout,
  opened,
  onOpen,
}: {
  items: KnowledgeLibraryPage['items'];
  layout: 'grid' | 'list';
  opened: KnowledgeLibraryPage['items'][number] | null;
  onOpen: (item: KnowledgeLibraryPage['items'][number]) => void;
}) {
  useInterfaceLanguage();
  return (
    <div className={'library-results library-results-' + layout}>
      {layout === 'list' && (
        <div className="library-list-heading">
          <span>{t('名称')}</span>
          <span>{t('来源')}</span>
          <span>{t('大小')}</span>
          <span>{t('导入时间')}</span>
        </div>
      )}
      <ul>
        {items.map((document) => (
          <li key={document.collectionId + document.generationHash + document.id}>
            <button
              className="library-document"
              aria-label={t('查看资料 {name}', { name: filename(document) })}
              data-type={document.mediaType}
              aria-current={
                opened?.id === document.id &&
                opened.collectionId === document.collectionId &&
                opened.generationHash === document.generationHash
                  ? 'true'
                  : undefined
              }
              onClick={() => onOpen(document)}
            >
              <span className="library-document-name">
                <span className="library-file-mark">
                  <Icon
                    name={
                      document.mediaType === 'text/markdown'
                        ? 'book-open'
                        : document.mediaType === 'application/pdf'
                          ? 'file'
                          : 'code'
                    }
                    size={18}
                  />
                </span>
                <span title={filename(document)}>{filename(document)}</span>
              </span>
              <span
                className="library-document-source"
                title={document.collectionLabel + ' / ' + document.path}
              >
                {document.collectionLabel || '—'}
              </span>
              <small className="library-document-size">
                {projectBytes(
                  document.mediaType === 'application/pdf'
                    ? document.origin.originalSize
                    : document.size,
                )}
              </small>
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
  );
});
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
  const [opened, setOpened] = useState<KnowledgeLibraryPage['items'][number] | null>(null);
  const [localFile, setLocalFile] = useState<PreviewFile | null>(null);
  const openDocument = useCallback((document: KnowledgeLibraryPage['items'][number]) => {
    setLocalFile(null);
    setOpened(document);
  }, []);
  const [folder] = useLibraryFolder(() => {
    setQuery('');
    setLocalFile(null);
    setOpened(null);
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const createId = useId();
  const filterId = useId();
  useEffect(() => {
    if (!focus) return;
    setLocalFile(null);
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
  useEffect(() => {
    if (filter) setTypeFilter(filter);
  }, [filter]);
  const { page, items, loading, error, setError, load } = useLibraryQuery(
    query.trim(),
    sort,
    typeFilter,
    folder?.id,
    seeds,
    importNonce,
  );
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
      refreshLibraryDirectory();
    });
  };
  return (
    <section className="library-view" aria-label={t('知识库资料空间')}>
      <div className="library-catalog">
        <header className="library-heading">
          <div className="library-heading-title">
            {folder && (
              <button
                className="library-icon-button"
                title={t('返回全部资料')}
                aria-label={t('返回全部资料')}
                onClick={() => chooseLibraryFolder(null)}
              >
                <Icon name="arrow-left" size={17} />
              </button>
            )}
            <h1 title={folder?.label}>{folder?.label ?? t('全部资料')}</h1>
            <span className="library-results-meta" role="status">
              {loading && !page ? t('正在读取…') : page && t('{count} 篇', { count: page.total })}
            </span>
          </div>
          <button
            className="library-icon-button"
            title={t('打开本地文档')}
            aria-label={t('打开本地文档')}
            onClick={async () => {
              try {
                const file = await window.horae.documentWorkbench({
                  action: 'open',
                  family: 'documents',
                });
                if (file?.type === 'file' && file.kind !== 'tex') {
                  setOpened(null);
                  setLocalFile(file);
                  setError('');
                }
              } catch (failure) {
                setError(failureMessage(failure));
              }
            }}
          >
            <Icon name="folder-open" />
          </button>
          <button
            ref={createTrigger}
            className="library-import library-create-trigger"
            aria-label={t('创建资料')}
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
            {t('导入')}
            <Icon name="chevron-down" size={16} />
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
              <Icon name="folder-add" />
              {t('导入资料文件夹')}
            </button>
          </div>
          <PdfImportControl disabled={!!busy} onImported={refreshLibraryDirectory} />
        </div>
        <div className="library-toolbar">
          <LibrarySearch {...{ query, setQuery, typeFilter, changeFilter }} />
          <div className="library-layout-switch" role="group" aria-label={t('资料展示方式')}>
            <div className="library-filter-menu">
              <button
                ref={filterTrigger}
                className="library-icon-button"
                aria-label={t('筛选资料')}
                title={t('筛选与排序')}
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
                <LayoutIcon />
              </button>
              <div
                ref={filterCommands}
                id={filterId}
                className="library-filter-popup"
                role="dialog"
                aria-label={t('筛选与排序资料')}
                hidden={!filterOpen}
              >
                <label>
                  {t('文件类型')}
                  <select
                    aria-label={t('资料类型')}
                    value={typeFilter}
                    onChange={(event) => changeFilter(event.target.value as LibraryFilter)}
                  >
                    <option value="all">{t('全部类型')}</option>
                    <option value="markdown">Markdown</option>
                    <option value="text">{t('纯文本')}</option>
                    <option value="pdf">PDF</option>
                  </select>
                </label>
                <label>
                  {t('排序方式')}
                  <select
                    aria-label={t('资料排序')}
                    value={sort}
                    onChange={(event) => setSort(event.target.value as typeof sort)}
                  >
                    <option value="recent">{t('最近导入')}</option>
                    <option value="name">{t('名称')}</option>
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
                      {t('清除筛选')}
                    </button>
                  )}
                  <button
                    className="text-button"
                    onClick={() => {
                      closeFilter(true);
                      void load();
                    }}
                  >
                    <Icon name="refresh" size={14} /> {t('刷新资料')}
                  </button>
                </div>
              </div>
            </div>
            <span className="library-layout-divider" aria-hidden="true" />
            <button
              className="library-icon-button"
              aria-label={t('网格视图')}
              aria-pressed={layout === 'grid'}
              onClick={() => setLayout('grid')}
            >
              <Icon name="grid" />
            </button>
            <button
              className="library-icon-button"
              aria-label={t('列表视图')}
              aria-pressed={layout === 'list'}
              onClick={() => setLayout('list')}
            >
              <LayoutIcon list />
            </button>
          </div>
        </div>
        {error && (
          <div className="library-error" role="alert">
            {error}
            <button className="text-button" onClick={() => void load()}>
              {t('刷新')}
            </button>
          </div>
        )}
        {!loading && !error && page?.total === 0 ? (
          <div className="library-empty">
            <span className="library-empty-icon">
              <Icon name={query || typeFilter !== 'all' ? 'file-search' : 'library'} size={24} />
            </span>
            <h2>
              {query || typeFilter !== 'all' ? t('没有找到匹配资料') : t('第一份资料，从这里开始')}
            </h2>
            <p>
              {query || typeFilter !== 'all'
                ? t('试试其他名称、来源或资料类型。')
                : t('把参考文档整理在这里，按需绑定到任务。')}
            </p>
            {!query && typeFilter === 'all' && (
              <button className="library-empty-import" onClick={importCollection}>
                {t('导入资料文件夹')}
              </button>
            )}
          </div>
        ) : (
          <LibraryDocumentRows
            items={items}
            layout={layout}
            opened={opened}
            onOpen={openDocument}
          />
        )}
        {page?.nextCursor && (
          <button
            className="library-text-button library-load-more"
            disabled={loading}
            onClick={() => void load(page.nextCursor!)}
          >
            {loading ? t('正在读取…') : t('载入更多资料')} · {items.length} / {page.total}
          </button>
        )}
        <footer className="library-footer">
          <span>{t('导入后，在需要使用这些资料的任务中绑定。')}</span>
          <details>
            <summary>{t('关于导入')}</summary>
            {t('缺少文本层的 PDF 页会尝试使用 Windows OCR。原文件修改后可重新导入。')}
          </details>
        </footer>
      </div>
      {localFile && <LocalFilePreview file={localFile} close={() => setLocalFile(null)} />}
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

function LocalFilePreview({
  file,
  close,
}: {
  file: PreviewFile;
  close: () => void;
}) {
  const previous = useRef(document.activeElement as HTMLElement | null);
  useEffect(
    () => () => {
      if (document.activeElement === document.body)
        previous.current?.focus({ preventScroll: true });
    },
    [],
  );
  return (
    <aside
      className="library-preview"
      aria-label={file.name}
      onKeyDown={(event) => {
        if (event.key === 'Escape') close();
      }}
    >
      <header className="library-preview-heading">
        <Icon name={fileIcon(file.name)} />
        <div>
          <h2>{file.name}</h2>
        </div>
        <button
          autoFocus
          className="library-icon-button"
          aria-label={t('关闭资料预览')}
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </header>
      <DocumentPreview key={file.session} kind={file.kind} name={file.name} data={file.data} />
    </aside>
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
  const [readerTools, setReaderTools] = useState<HTMLDivElement | null>(null);
  const [content, setContent] = useState<{ text: string; complete: boolean } | null>(null);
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
      if (
        (returnFocus || document.activeElement === document.body) &&
        previous?.isConnected &&
        !previous.matches(':disabled')
      )
        previous.focus();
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
          throw new Error(t('资料原件与已保存版本不一致。'));
        setContent({
          text: result.content,
          complete: new TextEncoder().encode(result.content).byteLength === source.size,
        });
      })
      .catch((failure) => {
        if (active) setError(failureMessage(failure));
      });
    return () => {
      active = false;
    };
  }, [source.artifactHash, source.size, canPreview, retry]);
  const sizeLabel =
    source.mediaType === 'application/pdf'
      ? t('PDF {original} · 提取文本 {text}', {
          original: projectBytes(source.origin.originalSize),
          text: projectBytes(source.size),
        })
      : projectBytes(source.size);
  const details = t('{name} · {size} · {date} 导入', {
    name: collection.label,
    size: sizeLabel,
    date: date(collection.createdAt),
  });
  return (
    <aside
      ref={dialog}
      className="library-preview"
      aria-label={filename(source)}
      style={resize.style}
    >
      <PanelResizeHandle resize={resize} label={t('调整资料阅读器宽度')} />
      <header className="library-preview-heading">
        <span className="library-preview-icon">
          <Icon name={fileIcon(source.path, source.mediaType)} size={23} />
        </span>
        <div>
          <h2 id="library-preview-title" title={source.path}>
            {filename(source)}
          </h2>
          <p title={details}>{details}</p>
        </div>
        {canPreview && <div className="library-reader-tools" ref={setReaderTools} />}
        <button
          autoFocus
          className="library-icon-button"
          aria-label={t('关闭资料预览')}
          onClick={onClose}
        >
          <Icon name="close" size={19} />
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
          actionHost={readerTools}
          path={source.path}
          text={content.text}
          format={source.mediaType === 'text/markdown' ? 'markdown' : 'text'}
          complete={content.complete}
          metadata={[
            { label: t('来源'), value: t('本地导入 · {path}', { path: source.path }) },
            { label: t('资料库'), value: collection.label },
            {
              label: t('导入时间'),
              value: new Date(collection.createdAt).toLocaleString(locale()),
            },
            { label: t('原件大小'), value: `${source.size.toLocaleString()} bytes` },
            { label: t('原件 SHA-256'), value: source.artifactHash },
            { label: t('资料版本'), value: collection.generationHash },
          ]}
        />
      ) : (
        <div className="library-preview-body">
          {error ? (
            <div className="library-preview-notice" role="alert">
              <h3>{t('暂时无法打开资料')}</h3>
              <p>{error}</p>
              <button
                className="library-text-button"
                onClick={() => setRetry((value) => value + 1)}
              >
                {t('重新读取')}
              </button>
            </div>
          ) : (
            <p className="library-preview-loading" role="status">
              {t('正在打开原件…')}
            </p>
          )}
        </div>
      )}
    </aside>
  );
}
