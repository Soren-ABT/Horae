import { t } from './i18n.js';
import { createPortal } from 'react-dom';
import {
  lazy,
  Suspense,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { diffLines } from './document-diff.js';
import { MARKDOWN_PREVIEW_BYTES } from './document-format.js';
import { watchReadingTarget } from './reading-target.js';
import './document-reader.css';

type Mode = 'preview' | 'source' | 'changes';
export interface DocumentReaderProps {
  identity: string;
  path: string;
  /** Reuse the enclosing preview's heading when it already identifies the file. */
  actionHost?: HTMLElement | null;
  text: string;
  sourceText?: string;
  format?: 'markdown' | 'text';
  complete?: boolean;
  initialMode?: Mode;
  changes?: ReactNode;
  /** When present the toolbar offers a save-as export for this task artifact. */
  exportTarget?: { taskId: string; artifactHash: string; fileName: string };
  metadata?: Array<{ label: string; value: string }>;
  selection?: { start: number; end: number };
}

const ChatContent = lazy(() =>
  import('./features/chat/chat-content.js').then(({ ChatContent }) => ({ default: ChatContent })),
);

/** Presentation only: raw source identity and authorization remain with each caller. */
export function DocumentReader(props: DocumentReaderProps) {
  return <Reader key={props.identity} {...props} />;
}
function Reader({
  path,
  actionHost,
  text,
  sourceText,
  format = 'text',
  complete = true,
  initialMode,
  changes,
  exportTarget,
  metadata = [],
  selection,
}: DocumentReaderProps) {
  const markdown = format === 'markdown';
  const previewWithinLimit = useMemo(
    () =>
      markdown &&
      text.length <= MARKDOWN_PREVIEW_BYTES &&
      (text.length * 3 <= MARKDOWN_PREVIEW_BYTES ||
        new TextEncoder().encode(text).length <= MARKDOWN_PREVIEW_BYTES),
    [markdown, text],
  );
  // A projection may include separately referenced evidence. Bound rich rendering,
  // while retaining a readable text projection and the exact raw source.
  const canPreview = complete && (sourceText !== undefined || (markdown && previewWithinLimit));
  const modes: Mode[] = [
    ...(canPreview ? ['preview' as const] : []),
    'source',
    ...(changes !== undefined ? ['changes' as const] : []),
  ];
  const defaultMode =
    initialMode && modes.includes(initialMode) ? initialMode : canPreview ? 'preview' : 'source';
  const [selected, setSelected] = useState<Mode>(defaultMode);
  const mode = modes.includes(selected) ? selected : defaultMode;
  const lastReadingMode = useRef<'preview' | 'source'>(
    defaultMode === 'changes' ? (canPreview ? 'preview' : 'source') : defaultMode,
  );
  const content = useRef<HTMLDivElement>(null);
  const match = useRef<HTMLElement>(null);
  const locatedMatch = useRef<{ start: number; end: number; active: boolean } | null>(null);
  const positions = useRef<Partial<Record<Mode, number>>>({});
  const id = useId();
  const scrollContainer = () => {
    const reader = content.current?.parentElement;
    return reader?.matches('.library-preview > .document-reader,.reader-dock > .document-reader')
      ? reader
      : content.current?.closest<HTMLElement>('.dock-panel-body,.reader-dock,.library-preview');
  };
  const selectMode = (next: Mode) => {
    const scroll = scrollContainer();
    if (scroll) positions.current[mode] = scroll.scrollTop;
    if (next !== 'changes') lastReadingMode.current = next;
    setSelected(next);
  };
  useLayoutEffect(() => {
    const scroll = scrollContainer();
    if (!scroll) return;
    scroll.scrollTop = positions.current[mode] ?? 0;
    const record = () => {
      positions.current[mode] = scroll.scrollTop;
    };
    scroll.addEventListener('scroll', record);
    return () => scroll.removeEventListener('scroll', record);
  }, [mode]);
  useLayoutEffect(() => {
    const element = match.current,
      scroll = scrollContainer();
    if (!selection) {
      locatedMatch.current = null;
      return;
    }
    if (mode !== 'source' || !element || !scroll) return;
    const { start, end } = selection;
    if (locatedMatch.current?.start !== start || locatedMatch.current.end !== end)
      locatedMatch.current = { start, end, active: true };
    const point = locatedMatch.current;
    if (!point.active) return;
    const toolbar = element
      .closest('.document-reader')
      ?.querySelector<HTMLElement>('.document-reader-toolbar');
    return watchReadingTarget(
      scroll,
      element,
      () => {
        point.active = false;
      },
      () => Math.max(scroll.clientHeight / 3, (toolbar?.offsetHeight ?? 0) + 8),
      [element.parentElement, toolbar],
    );
  }, [mode, selection?.start, selection?.end]);
  const original = sourceText ?? text;
  const validSelection =
    selection &&
    Number.isInteger(selection.start) &&
    Number.isInteger(selection.end) &&
    selection.start >= 0 &&
    selection.end > selection.start &&
    selection.end <= original.length;
  const actions = (
    <ReaderActions
      id={id}
      mode={mode}
      toggleChanges={() => {
        const last = lastReadingMode.current;
        selectMode(mode !== 'changes' ? 'changes' : modes.includes(last) ? last : 'source');
      }}
      canPreview={canPreview}
      hasChanges={changes !== undefined}
      exportTarget={exportTarget}
      selectMode={selectMode}
    />
  );
  return (
    <div className="document-reader">
      {actionHost ? (
        createPortal(actions, actionHost)
      ) : (
        <div className="document-reader-toolbar">
          <div className="document-reader-path" title={path} aria-label={t('文档路径')}>
            {path}
          </div>
          {actions}
        </div>
      )}
      {!complete && (
        <p className="document-reader-notice">
          {t('当前为文件片段，原文按已读取的字节范围显示。')}
        </p>
      )}
      {complete && markdown && !previewWithinLimit && (
        <p className="document-reader-notice">{t('内容超过 128 KiB，使用纯文本阅读。')}</p>
      )}
      <div
        ref={content}
        className="document-reader-content"
        id={`${id}-content`}
        role="region"
        aria-label={t('文档{mode}内容', { mode: t(labels[mode]) })}
        tabIndex={0}
      >
        {mode === 'changes' ? (
          changes
        ) : mode === 'preview' && markdown && previewWithinLimit ? (
          <Suspense fallback={<pre className="document-reader-source">{text}</pre>}>
            <ChatContent text={text} />
          </Suspense>
        ) : (
          <pre className="document-reader-source">
            {mode === 'source' && validSelection ? (
              <>
                {original.slice(0, selection.start)}
                <mark ref={match} aria-label={t('搜索命中')}>
                  {original.slice(selection.start, selection.end)}
                </mark>
                {original.slice(selection.end)}
              </>
            ) : mode === 'source' ? (
              original
            ) : (
              text
            )}
          </pre>
        )}
      </div>
      {metadata.length > 0 && (
        <details className="document-reader-info">
          <summary>{t('文件信息与保存版本')}</summary>
          <dl>
            {metadata.map((item, index) => (
              <div key={index}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </div>
  );
}

const labels: Record<Mode, string> = { preview: '预览', source: '原文', changes: '变更' };

function ReaderActions({
  id,
  mode,
  toggleChanges,
  canPreview,
  hasChanges,
  exportTarget,
  selectMode,
}: {
  id: string;
  mode: Mode;
  toggleChanges: () => void;
  canPreview: boolean;
  hasChanges: boolean;
  exportTarget: DocumentReaderProps['exportTarget'];
  selectMode: (mode: Mode) => void;
}) {
  return (
    <div className="document-reader-actions">
      {exportTarget ? (
        <button
          type="button"
          aria-label={t('导出原件')}
          onClick={() => {
            void window.horae.exportArtifact(exportTarget).catch(() => {
              /* the dialog or write may be cancelled; nothing to report inline */
            });
          }}
        >
          {t('导出')}
        </button>
      ) : null}
      {hasChanges && (
        <button
          type="button"
          aria-label={t('显示更改')}
          aria-controls={`${id}-content`}
          aria-pressed={mode === 'changes'}
          onClick={toggleChanges}
        >
          {t('显示更改')}
        </button>
      )}
      {canPreview ? (
        <button
          type="button"
          aria-label={t('切换文档源码')}
          aria-controls={`${id}-content`}
          aria-pressed={mode === 'source'}
          onClick={() => selectMode(mode === 'source' ? 'preview' : 'source')}
        >
          {mode === 'source' ? t('查看预览') : t('查看源代码')}
        </button>
      ) : (
        <span className="document-reader-status" aria-label={t('文档视图状态')}>
          {t(labels[mode])}
        </span>
      )}
    </div>
  );
}

export function DocumentDiff({
  before,
  after,
  comparison = 'snapshot',
}: {
  before: string;
  after: string;
  comparison?: 'snapshot' | 'revision' | 'proposal';
}) {
  const beforeLabel =
    comparison === 'proposal'
      ? t('审批基线')
      : comparison === 'revision'
        ? t('上一版本')
        : t('导入快照');
  const afterLabel =
    comparison === 'proposal'
      ? t('拟写入')
      : comparison === 'revision'
        ? t('所选版本')
        : t('当前工作副本');
  const diff = useMemo(() => diffLines(before, after), [before, after]);
  if (diff.status === 'limit')
    return (
      <div className="document-diff-fallback">
        <p className="document-reader-notice">
          {comparison === 'revision'
            ? t('文件差异超过逐行计算上限，以下并排显示两个版本的原文预览。')
            : comparison === 'proposal'
              ? t('差异较大，显示审批基线和拟写入内容。')
              : t('文件差异超过逐行计算上限，显示完整原件对照。')}
        </p>
        <div className="document-diff-originals">
          <section aria-label={beforeLabel}>
            <h3>{beforeLabel}</h3>
            <pre>{before}</pre>
          </section>
          <section aria-label={afterLabel}>
            <h3>{afterLabel}</h3>
            <pre>{after}</pre>
          </section>
        </div>
      </div>
    );
  const added = diff.rows.filter((row) => row.kind === 'add').length;
  const removed = diff.rows.filter((row) => row.kind === 'remove').length;
  return (
    <div className="document-diff" aria-label={t('文件逐行变更')}>
      <div className="document-diff-summary">
        <span>{t('相对{name}', { name: beforeLabel })}</span>
        <span className="diff-added">+{added}</span>
        <span className="diff-removed">−{removed}</span>
      </div>
      {!added && !removed && <p className="document-reader-notice">{t('文件内容相同。')}</p>}
      <div
        className="document-diff-lines"
        role="region"
        aria-label={comparison === 'proposal' ? t('待写入差异') : t('导入快照与工作副本差异')}
        tabIndex={0}
      >
        {diff.rows.map((row, index) => (
          <div key={index} className={`document-diff-line diff-${row.kind}`}>
            <span className="diff-line-number" aria-label={t('原件行号')}>
              {row.oldLine}
            </span>
            <span className="diff-line-number" aria-label={t('当前行号')}>
              {row.newLine}
            </span>
            <span className="diff-line-marker">
              {row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '}
            </span>
            <code>
              {row.text.replace(/\r?\n$/, '')}
              {!row.text.endsWith('\n') && (
                <small className="diff-no-newline"> {t('↵ 文件末尾无换行')}</small>
              )}
            </code>
          </div>
        ))}
      </div>
    </div>
  );
}
