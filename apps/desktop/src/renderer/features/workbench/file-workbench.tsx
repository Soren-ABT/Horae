import { t, useInterfaceLanguage } from '../../i18n.js';
import { memo, useLayoutEffect, useRef, useState, type ComponentType } from 'react';
import { isTypeScriptDocument } from '../../../../../../packages/contracts/src/workspace-diagnostics.js';
import type { WorkspaceFileTab } from '../../workspace-presentation.js';
import { toast } from '../../ui/toast.js';
import { WorkspaceDiagnostics } from './workspace-diagnostics.js';
import { RevisionFileTree, useRevisionFileList } from './revision-file-tree.js';
import { FileBreadcrumb } from './file-breadcrumb.js';
import { useProjectDirectory, ProjectDirectoryTree } from './project-directory-view.js';
import { WorkbenchFrame, WorkbenchMore, WorkbenchButton } from './workbench-frame.js';
import { highlight } from './workbench-highlight.js';
import { isMarkdownPath, MARKDOWN_PREVIEW_BYTES } from '../../document-format.js';
import { useFilePreview } from './use-file-preview.js';
import './file-workbench.css';

type FileProps = {
  Markdown: ComponentType<{ text: string }>;
  taskId: string;
  file: WorkspaceFileTab;
  rootLabel?: string;
  hidden?: boolean;
  diagnosticsAvailable: boolean;
  onOpenFile: (tab: WorkspaceFileTab) => void;
};

export const FileWorkbench = memo(function FileWorkbench({
  Markdown,
  taskId,
  file,
  rootLabel,
  hidden = false,
  diagnosticsAvailable,
  onOpenFile,
}: FileProps) {
  useInterfaceLanguage();
  const { path, revisionHash } = file;
  const directory = useProjectDirectory();
  const current =
    !file.revisionCount && directory?.workspace.revisionHash === revisionHash ? directory : null;
  const preview = useFilePreview(taskId, file, !hidden);
  const historicalListing = (file.sequence ?? 0) > 0;
  const revision = useRevisionFileList(taskId, file, !hidden && !current && historicalListing);
  const { head, source, showDiff, setShowDiff, canCompare } = preview;
  const [reading, setReading] = useState<'auto' | 'source' | 'preview'>('auto');
  const canPreview =
    isMarkdownPath(path) &&
    source.page &&
    !source.page.missing &&
    !source.page.truncated &&
    source.page.fileBytes <= MARKDOWN_PREVIEW_BYTES;
  const rendered =
    !!canPreview &&
    !showDiff &&
    (reading === 'preview' || (reading === 'auto' && !preview.initialTruncated));
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const canCheck = diagnosticsAvailable && head && !head.missing && isTypeScriptDocument(path);
  const projectName = rootLabel?.split(/[\\/]/).filter(Boolean).at(-1);
  const label = path.split('/').at(-1) ?? path;
  const copyLabel = source.page?.truncated ? t('复制预览内容') : t('复制文件内容');
  const sidebar = (visible: boolean, back: () => void) => {
    const open = (next: WorkspaceFileTab) => {
      back();
      onOpenFile(next);
    };
    return current ? (
      <ProjectDirectoryTree
        directory={current}
        visible={visible && !hidden}
        selected={path}
        onSelect={(next) => open({ ...file, path: next })}
      />
    ) : (
      <RevisionFileTree
        list={revision}
        selected={path}
        onSelect={(next) => open({ ...file, path: next })}
      />
    );
  };
  return (
    <div className="file-workbench" hidden={hidden} aria-label={t('文件') + ' ' + label}>
      <WorkbenchFrame
        leading={
          <FileBreadcrumb
            path={path}
            rootLabel={projectName || t('项目')}
            directory={current}
            revision={revision}
            browsable={!!current || historicalListing}
            visible={!hidden}
            onSelect={(next) => onOpenFile({ ...file, path: next })}
          />
        }
        sidebarLabel={current ? t('项目文件') : t('更改的文件')}
        {...(current || historicalListing ? { sidebar } : {})}
        actions={
          <>
            {canPreview && !showDiff && (
              <WorkbenchButton
                icon={rendered ? 'code' : 'file'}
                label={rendered ? t('查看源代码') : t('查看文档预览')}
                onClick={() => setReading(rendered ? 'source' : 'preview')}
              />
            )}
            <WorkbenchButton
              icon="diff"
              label={showDiff && canCompare ? t('显示文件') : t('显示更改')}
              pressed={showDiff && canCompare}
              disabled={!canCompare}
              onClick={() => setShowDiff(!showDiff)}
            />
            {canCheck && (
              <WorkbenchButton
                icon="activity"
                label={showDiagnostics ? t('收起文件诊断') : t('检查当前文件')}
                pressed={showDiagnostics}
                onClick={() => setShowDiagnostics(!showDiagnostics)}
              />
            )}
            <WorkbenchMore label={t('复制选项')} icon="copy">
              <button type="button" onClick={() => copyWorkbenchText(path, t('已复制文件路径'))}>
                {t('复制文件路径')}
              </button>
              <button
                type="button"
                disabled={!source.page || source.page.missing}
                onClick={() =>
                  copyWorkbenchText(
                    source.text,
                    source.page?.truncated ? t('已复制预览内容') : t('已复制文件内容'),
                  )
                }
              >
                {copyLabel}
              </button>
            </WorkbenchMore>
          </>
        }
      >
        {canCheck && showDiagnostics && (
          <WorkspaceDiagnostics autoCheck taskId={taskId} revisionHash={revisionHash} path={path} />
        )}
        <FileEditor
          preview={preview}
          path={path}
          name={label}
          rendered={rendered}
          Markdown={Markdown}
        />
      </WorkbenchFrame>
    </div>
  );
});

function FileEditor({
  preview,
  path,
  name,
  rendered,
  Markdown,
}: {
  preview: ReturnType<typeof useFilePreview>;
  path: string;
  name: string;
  rendered: boolean;
  Markdown: FileProps['Markdown'];
}) {
  const { error, loading, rows, source, limited, sourceVisible } = preview;
  const content = useRef<HTMLDivElement>(null);
  const positions = useRef({ preview: 0, source: 0, diff: 0 });
  const mode = rendered ? 'preview' : preview.showDiff ? 'diff' : 'source';
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = positions.current[mode];
  }, [mode, loading]);
  const record = () => {
    if (content.current) positions.current[mode] = content.current.scrollTop;
  };
  if (error)
    return (
      <p className="workbench-message" role="alert">
        {error}
        <button type="button" className="text-button" onClick={preview.retry}>
          {t('重新读取')}
        </button>
      </p>
    );
  if (loading)
    return (
      <p className="workbench-message" role="status">
        {t('正在读取文件…')}
      </p>
    );
  return (
    <>
      {limited && <p className="bench-note">{t('差异超出逐行比较范围，正在显示文件内容。')}</p>}
      {!preview.showDiff &&
        isMarkdownPath(path) &&
        source.page &&
        (source.page.fileBytes > MARKDOWN_PREVIEW_BYTES ? (
          <p className="bench-note">{t('文档超过 128 KiB，使用源码阅读。')}</p>
        ) : (
          source.page.truncated && <p className="bench-note">{t('读完整份文档后可切换预览。')}</p>
        ))}
      {preview.head?.missing && sourceVisible && (
        <p className="bench-note">{t('已删除 · 删除前的内容')}</p>
      )}
      {rendered && source.text ? (
        <div
          className="workbench-document"
          role="region"
          aria-label={t('文档预览')}
          ref={content}
          onScroll={record}
          tabIndex={0}
        >
          <Markdown text={source.text} />
        </div>
      ) : rows.length ? (
        <div
          ref={content}
          onScroll={record}
          className="workbench-editor"
          role="textbox"
          aria-label={name}
          aria-readonly="true"
          tabIndex={0}
        >
          {rows.map((row, index) => (
            <div
              className={'workbench-line is-' + row.kind}
              key={index}
              data-line={row.line ?? undefined}
            >
              <span className="workbench-sign" aria-hidden="true">
                {row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ''}
              </span>
              <span className="workbench-ln">{row.line ?? ''}</span>
              <code>{highlight(row.text, path)}</code>
            </div>
          ))}
        </div>
      ) : (
        <p className="workbench-message">{t('文件内容为空')}</p>
      )}
      {sourceVisible && source.page?.truncated && (
        <div className="bench-page-footer">
          <span>
            {source.error ||
              t('已显示') +
                ' ' +
                Math.ceil((source.page.offsetBytes + source.page.bytesRead) / 1024) +
                ' / ' +
                Math.ceil(source.page.fileBytes / 1024) +
                ' KiB'}
          </span>
          <button type="button" disabled={source.busy} onClick={source.loadMore}>
            {source.busy ? t('正在读取…') : source.error ? t('重新读取') : t('继续读取')}
          </button>
        </div>
      )}
    </>
  );
}

function copyWorkbenchText(text: string, message: string) {
  void window.horae
    .copyText({ text })
    .then(() => toast({ title: message, tone: 'success' }))
    .catch((failure) =>
      toast({ title: t('复制失败'), description: String(failure), tone: 'error' }),
    );
}
