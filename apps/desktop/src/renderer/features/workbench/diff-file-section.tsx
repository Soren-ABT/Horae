import { t, useInterfaceLanguage } from '../../i18n.js';
import { Fragment, memo, useEffect, useMemo, useState } from 'react';
import type { ChangeFile, ChangeSetView } from '../../../../../../packages/contracts/src/review.js';
import type { DiffRow, LineDiff } from '../../document-diff.js';
import { Icon } from '../../icons.js';
import { readWorkspaceDiff } from '../../workspace-file-read.js';
import { fileTabForChange, type WorkspaceFileTab } from '../../workspace-presentation.js';
import { FileGlyph } from './file-glyph.js';
import { diffContextPieces } from './diff-context.js';
import { highlight } from './workbench-highlight.js';

export const DiffFileSection = memo(function DiffFileSection({
  file,
  revision,
  expanded,
  near,
  onToggle,
  onOpenFile,
}: {
  file: ChangeFile;
  revision: ChangeSetView;
  expanded: boolean;
  near: boolean;
  onToggle: (path: string) => void;
  onOpenFile: (tab: WorkspaceFileTab) => void;
}) {
  useInterfaceLanguage();
  const [result, setResult] = useState<LineDiff | null>(null);
  const [error, setError] = useState('');
  const { taskId, revisionHash, parentRevisionHash } = revision;
  useEffect(() => {
    if (!expanded || !near || result || error) return;
    const request = new AbortController();
    void readWorkspaceDiff(
      taskId,
      { path: file.path, revisionHash, parentRevisionHash },
      request.signal,
    )
      .then((data) => {
        if (!request.signal.aborted) setResult(data);
      })
      .catch((failure: unknown) => {
        if (!request.signal.aborted)
          setError(failure instanceof Error ? failure.message : t('无法读取差异'));
      });
    return () => request.abort();
  }, [expanded, near, result, error, file.path, revisionHash, parentRevisionHash, taskId]);
  const nameAt = file.path.lastIndexOf('/') + 1;
  return (
    <article className="bench-diff-file" data-path={file.path} aria-label={file.path}>
      <div className="bench-file-head">
        <button
          type="button"
          className="bench-file-disclosure"
          aria-expanded={expanded}
          aria-label={(expanded ? t('折叠') + ' ' : t('展开') + ' ') + file.path}
          title={file.path}
          onClick={() => onToggle(file.path)}
        >
          <Icon name={expanded ? 'chevron-down' : 'chevron'} size={13} />
          <FileGlyph path={file.path} />
          <span className="bench-filename">
            <span>{file.path.slice(0, nameAt)}</span>
            {file.path.slice(nameAt)}
          </span>
        </button>
        <span className="bench-counts">
          {!!file.added && <b>+{file.added}</b>}
          {!!file.removed && <em>−{file.removed}</em>}
        </span>
        <button
          type="button"
          className="bench-tool"
          aria-label={t('在标签页打开') + ' ' + file.path}
          title={t('在标签页打开')}
          onClick={() => onOpenFile(fileTabForChange(file.path, revision))}
        >
          <Icon name="external" size={15} />
        </button>
      </div>
      {expanded &&
        (error ? (
          <p className="bench-note" role="alert">
            {error}
            <button type="button" onClick={() => setError('')}>
              {t('重新读取')}
            </button>
          </p>
        ) : result?.status === 'ready' ? (
          <DiffContent rows={result.rows} path={file.path} />
        ) : (
          <p className="bench-note">
            {result ? t('差异超出逐行比较范围，可在文件标签中查看内容。') : t('正在读取差异…')}
          </p>
        ))}
    </article>
  );
});

function DiffContent({ rows, path }: { rows: DiffRow[]; path: string }) {
  const pieces = useMemo(() => diffContextPieces(rows), [rows]);
  const [open, setOpen] = useState(new Set<number>());
  if (!rows.length) return <p className="bench-note">{t('文件内容为空')}</p>;
  return (
    <div className="bench-diff-content">
      {pieces.map((piece) => {
        const folded = piece.kind === 'fold';
        const expanded = open.has(piece.start);
        return (
          <Fragment key={piece.start}>
            {folded && (
              <button
                type="button"
                className="bench-context"
                aria-expanded={expanded}
                onClick={() =>
                  setOpen((old) => {
                    const next = new Set(old);
                    if (!next.delete(piece.start)) next.add(piece.start);
                    return next;
                  })
                }
              >
                <Icon name={expanded ? 'fold' : 'unfold'} size={14} />
                {piece.end - piece.start} {t('行未修改')}
              </button>
            )}
            {(!folded || expanded) && (
              <div className="bench-code-block">
                {rows.slice(piece.start, piece.end).map((row, index) => (
                  <div className={'bench-code-line is-' + row.kind} key={index}>
                    <span className="bench-line-number">{row.newLine ?? row.oldLine}</span>
                    <span className="bench-sign" aria-hidden="true">
                      {row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ''}
                    </span>
                    <code>{highlight(row.text.replace(/\r?\n$/, ''), path)}</code>
                  </div>
                ))}
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
