import { useLayoutEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChatContent } from './features/chat/chat-ui.js';
import { diffLines } from './document-diff.js';
import { MARKDOWN_PREVIEW_BYTES } from './document-format.js';
import './document-reader.css';

type Mode = 'preview' | 'source' | 'changes';
export interface DocumentReaderProps {
  identity: string;
  path: string;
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

/** Presentation only: raw source identity and authorization remain with each caller. */
export function DocumentReader(props: DocumentReaderProps) {
  return <Reader key={props.identity} {...props} />;
}
function Reader({
  path,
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
  const previewWithinLimit = new TextEncoder().encode(text).length <= MARKDOWN_PREVIEW_BYTES;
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
  const locatedMatch = useRef(false);
  const positions = useRef<Partial<Record<Mode, number>>>({});
  const id = useId();
  const labels: Record<Mode, string> = { preview: '预览', source: '原文', changes: '变更' };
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
    if (mode !== 'source' || locatedMatch.current || !element || !scroll) return;
    const bounds = element.getBoundingClientRect(),
      container = scroll.getBoundingClientRect();
    scroll.scrollTop += bounds.top - container.top - scroll.clientHeight / 3;
    locatedMatch.current = true;
  }, [mode, selection]);
  const original = sourceText ?? text;
  const validSelection =
    selection &&
    Number.isInteger(selection.start) &&
    Number.isInteger(selection.end) &&
    selection.start >= 0 &&
    selection.end > selection.start &&
    selection.end <= original.length;
  return (
    <div className="document-reader">
      <div className="document-reader-toolbar">
        <div className="document-reader-path" title={path} aria-label="文档路径">
          {path}
        </div>
        <div className="document-reader-actions">
          {exportTarget ? (
            <button
              type="button"
              aria-label="导出原件"
              onClick={() => {
                void window.horae.exportArtifact(exportTarget).catch(() => {
                  /* the dialog or write may be cancelled; nothing to report inline */
                });
              }}
            >
              导出
            </button>
          ) : null}
          {changes !== undefined && (
            <button
              type="button"
              aria-label="显示更改"
              aria-controls={`${id}-content`}
              aria-pressed={mode === 'changes'}
              onClick={() =>
                selectMode(
                  mode === 'changes'
                    ? modes.includes(lastReadingMode.current)
                      ? lastReadingMode.current
                      : 'source'
                    : 'changes',
                )
              }
            >
              显示更改
            </button>
          )}
          {canPreview ? (
            <button
              type="button"
              aria-label="切换文档源码"
              aria-controls={`${id}-content`}
              aria-pressed={mode === 'source'}
              onClick={() => selectMode(mode === 'source' ? 'preview' : 'source')}
            >
              {mode === 'source' ? '查看预览' : '查看源代码'}
            </button>
          ) : (
            <span className="document-reader-status" aria-label="文档视图状态">
              {labels[mode]}
            </span>
          )}
        </div>
      </div>
      {!complete && (
        <p className="document-reader-notice">当前为文件片段，原文按已读取的字节范围显示。</p>
      )}
      {complete && markdown && !previewWithinLimit && (
        <p className="document-reader-notice">内容超过 128 KiB，使用纯文本阅读。</p>
      )}
      <div
        ref={content}
        className="document-reader-content"
        id={`${id}-content`}
        role="region"
        aria-label={`文档${labels[mode]}内容`}
        tabIndex={0}
      >
        {mode === 'changes' ? (
          changes
        ) : mode === 'preview' && markdown && previewWithinLimit ? (
          <ChatContent text={text} />
        ) : (
          <pre className="document-reader-source">
            {mode === 'source' && validSelection ? (
              <>
                {original.slice(0, selection.start)}
                <mark ref={match} aria-label="搜索命中">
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
          <summary>文件信息与保存版本</summary>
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

export function DocumentDiff({
  before,
  after,
  comparison = 'snapshot',
}: {
  before: string;
  after: string;
  comparison?: 'snapshot' | 'revision';
}) {
  const beforeLabel = comparison === 'revision' ? '上一版本' : '导入快照';
  const afterLabel = comparison === 'revision' ? '所选版本' : '当前工作副本';
  const diff = useMemo(() => diffLines(before, after), [before, after]);
  if (diff.status === 'limit')
    return (
      <div className="document-diff-fallback">
        <p className="document-reader-notice">
          {comparison === 'revision'
            ? '文件差异超过逐行计算上限，以下并排显示两个版本的原文预览。'
            : '文件差异超过逐行计算上限，显示完整原件对照。'}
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
    <div className="document-diff" aria-label="文件逐行变更">
      <div className="document-diff-summary">
        <span>相对{beforeLabel}</span>
        <span className="diff-added">+{added}</span>
        <span className="diff-removed">−{removed}</span>
      </div>
      {!added && !removed && <p className="document-reader-notice">文件内容相同。</p>}
      <div
        className="document-diff-lines"
        role="region"
        aria-label="导入快照与工作副本差异"
        tabIndex={0}
      >
        {diff.rows.map((row, index) => (
          <div key={index} className={`document-diff-line diff-${row.kind}`}>
            <span className="diff-line-number" aria-label="原件行号">
              {row.oldLine}
            </span>
            <span className="diff-line-number" aria-label="当前行号">
              {row.newLine}
            </span>
            <span className="diff-line-marker">
              {row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '}
            </span>
            <code>
              {row.text.replace(/\r?\n$/, '')}
              {!row.text.endsWith('\n') && (
                <small className="diff-no-newline"> ↵ 文件末尾无换行</small>
              )}
            </code>
          </div>
        ))}
      </div>
    </div>
  );
}
