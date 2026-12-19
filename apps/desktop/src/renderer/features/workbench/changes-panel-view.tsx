import { t } from '../../i18n.js';
import type { ChangeSetView } from '../../../../../../packages/contracts/src/review.js';
import { DocumentDiff } from '../../document-reader.js';
import { Icon } from '../../icons.js';
import { fileTabForChange, type WorkspaceFileTab } from '../../workspace-presentation.js';
import { ChangedFileTree } from './changed-file-tree.js';
import type { useChangesPanelController } from './changes-panel-controller.js';
import { ChangesWorkbench } from './changes-workbench.js';
import { useProjectDirectory } from './project-directory-view.js';
import { ProjectExplorer } from './project-explorer.js';
import { WorkbenchFrame, WorkbenchButton } from './workbench-frame.js';

type ChangesPanelViewProps = ReturnType<typeof useChangesPanelController> & {
  onOpenFile: (file: WorkspaceFileTab) => void;
};

export function ChangesPanelView(props: ChangesPanelViewProps) {
  const { task, variant, view, error, head, onFiles, onOpenFile } = props;
  const directory = useProjectDirectory();
  if (variant === 'files' && directory && (view || error)) {
    return (
      <ProjectExplorer
        directory={directory}
        head={head}
        onOpenFile={onOpenFile}
        title={task.projectSnapshot?.label?.split(/[\\/]/).at(-1) || t('项目文件')}
      />
    );
  }
  if (error)
    return (
      <div className="side-empty" role="alert">
        <Icon name="alert" size={24} />
        <h3>{t('无法读取变更')}</h3>
        <p>{error}</p>
        <button type="button" className="side-secondary" onClick={onFiles}>
          {t('打开文件与修改')}
        </button>
      </div>
    );
  if (!view)
    return (
      <div className="side-empty" role="status">
        <span className="side-spinner" />
        <p>{t('正在读取变更…')}</p>
      </div>
    );
  if (!head || !head.files.length)
    return (
      <div className="side-empty">
        <span className="side-empty-icon">
          <Icon name={variant === 'files' ? 'project-files' : 'diff'} size={24} />
        </span>
        <h3>{variant === 'files' ? t('暂无项目文件') : t('没有更改')}</h3>
        <p>
          {variant === 'files'
            ? t('启用项目编辑后，可以在这里浏览该项目。')
            : t('任务修改项目文件后，改动会显示在这里。')}
        </p>
        {!task.workspace && (
          <button type="button" className="side-secondary" onClick={onFiles}>
            {t('启用项目编辑')}
          </button>
        )}
      </div>
    );
  if (variant === 'changes')
    return (
      <ChangesWorkbench
        page={view}
        latest={head}
        busy={!!props.busy}
        onUndo={props.undo}
        onOpenFile={onOpenFile}
      />
    );
  return <RevisionExplorer {...props} revision={head} />;
}

/** Historical workspaces can still serve their recorded revisions. */
function RevisionExplorer({
  selected,
  choose,
  diffBusy,
  diffError,
  diff,
  revision,
  onOpenFile,
}: ChangesPanelViewProps & { revision: ChangeSetView }) {
  return (
    <WorkbenchFrame
      leading={
        <span className="bench-pill">
          <Icon name="folder" size={15} />
          {selected?.path ?? t('版本') + ' ' + revision.sequence}
        </span>
      }
      actions={
        selected && (
          <WorkbenchButton
            label={t('在标签页打开') + ' ' + selected.path}
            icon="external"
            onClick={() => onOpenFile(fileTabForChange(selected.path, revision))}
          />
        )
      }
      compactTreeFirst
      sidebar={(_visible, back) => (
        <ChangedFileTree
          change={revision}
          selected={selected?.path ?? null}
          onSelect={(file) => {
            back();
            void choose(file);
          }}
        />
      )}
    >
      <section className="side-diff-body" aria-label={t('文件差异')}>
        {!selected ? (
          <p className="bench-note">{t('选择文件以查看内容')}</p>
        ) : diffBusy ? (
          <p className="bench-note">{t('正在读取差异…')}</p>
        ) : diffError ? (
          <p role="alert" className="bench-note">
            {diffError}
            <button type="button" onClick={() => void choose(selected)}>
              {t('重新读取')}
            </button>
          </p>
        ) : (
          diff && (
            <>
              {diff.truncated && <p className="bench-note">{t('文件较大，只比较前 16 KiB。')}</p>}
              <DocumentDiff before={diff.before} after={diff.after} comparison="revision" />
            </>
          )
        )}
      </section>
    </WorkbenchFrame>
  );
}
