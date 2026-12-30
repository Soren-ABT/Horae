import { useEffect, useRef, useState } from 'react';
import { locale, t } from '../../i18n.js';
import { fileIcon } from '../../file-icon.js';
import { panelOwnsEscape } from '../../reader-layer.js';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import { projectBytes } from '../../project.js';
import { Icon } from '../../icons.js';
import { DocumentReader } from '../../document-reader.js';
import { usePanelResize, PanelResizeHandle } from '../../panel-resize.js';
import { PdfReader, RegisteredKnowledgeText, type KnowledgeReaderScope } from './pdf-reader.js';
import { date, failureMessage, filename, type LibraryDocument } from './library-document.js';
import { matchSelection, type LibraryMatch } from './library-match.js';

interface KnowledgeDocumentPreviewProps {
  document: LibraryDocument;
  collection: Pick<KnowledgeSummary, 'id' | 'label' | 'createdAt' | 'generationHash'>;
  scope?: KnowledgeReaderScope;
  returnFocus?: HTMLElement | null;
  initialPageIndex?: number;
  match?: LibraryMatch;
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
        props.match?.pageIndex,
        props.match?.offsetBytes,
        props.match?.bytesRead,
      ])}
      {...props}
    />
  );
}
function useOriginalPreview(source: LibraryDocument, canPreview: boolean) {
  const [content, setContent] = useState<{ text: string; complete: boolean } | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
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
  return { content, error, setRetry };
}
function KnowledgeDocumentPreviewBody({
  document: source,
  collection,
  scope = { kind: 'LIBRARY' },
  returnFocus,
  match,
  initialPageIndex = match?.pageIndex,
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
  const canPreview =
    source.mediaType !== 'application/pdf' && source.size <= 256 * 1024 && scope.kind === 'LIBRARY';
  useEffect(() => {
    const previous = previousFocus.current;
    const escape = (event: KeyboardEvent) => {
      if (panelOwnsEscape(event, dialog.current)) {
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
  const { content, error, setRetry } = useOriginalPreview(source, canPreview);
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
      ) : !canPreview || (match && content && !content.complete) ? (
        <RegisteredKnowledgeText
          document={source}
          collectionId={collection.id}
          generationHash={collection.generationHash}
          scope={scope}
          {...(match ? { startBytes: match.contextOffsetBytes ?? match.offsetBytes, match } : {})}
        />
      ) : !error && content !== null ? (
        <DocumentReader
          identity={JSON.stringify([collection.generationHash, source.id, source.artifactHash])}
          actionHost={readerTools}
          path={source.path}
          text={content.text}
          {...matchSelection(content.text, match)}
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
