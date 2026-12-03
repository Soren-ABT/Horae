import { useEffect, useState } from 'react';
import type { ListChangeSetsView } from '../../../../../../packages/contracts/src/review.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import { toast } from '../../ui/toast.js';
import { fileTabForChange, type WorkspaceFileTab } from '../../workspace-presentation.js';
import type { UserWorkspaceController } from '../../user-workspace.js';
import './change-inline.css';

const INITIAL_FILES = 3;

export function TranscriptChanges(
  props: Pick<
    UserWorkspaceController,
    'task' | 'busy' | 'perform' | 'showWorkspaceTab' | 'openWorkbenchFile'
  >,
) {
  if (!props.task.workspace?.sequence) return null;
  return (
    <InlineChangeCard
      task={props.task}
      busy={!!props.busy}
      perform={props.perform}
      onOpen={() => props.showWorkspaceTab('changes')}
      onFile={props.openWorkbenchFile}
    />
  );
}

/**
 * The change card the reference product puts at the end of a turn.
 *
 * The full review surface (every change set, per-file diffs, restore to any
 * version) lives in the files panel. The conversation shows the newest set:
 * the count, its line totals, the first three files, and a disclosure for the
 * rest. The header and the file list are one bordered surface, exactly like the
 * reference; a separate card per file made the turn three times too tall.
 */
function InlineChangeCard({
  task,
  busy,
  perform,
  onOpen,
  onFile,
}: {
  task: UserTaskView;
  busy: boolean;
  perform: (key: string, action: () => Promise<unknown>) => Promise<void>;
  onOpen: () => void;
  onFile?: (file: WorkspaceFileTab) => void;
}) {
  const taskId = task.view.task.id;
  const revision = task.view.task.revision;
  const [view, setView] = useState<ListChangeSetsView | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let active = true;
    void window.horae
      .listChangeSets({ taskId, limit: 5 })
      .then((next) => {
        if (active) setView(next);
      })
      .catch(() => {
        // No working copy is a normal state, not an error banner in the transcript.
        if (active) setView(null);
      });
    return () => {
      active = false;
    };
  }, [taskId, revision]);

  const head = view?.head ?? null;
  const set =
    view?.changeSets.find((candidate) => candidate.revisionHash === head) ?? view?.changeSets[0];
  if (!set) return null;

  const newest = set.revisionHash === head;
  const single = set.files.length === 1 && set.hiddenFiles === 0 ? set.files[0] : null;
  const verb = single
    ? single.status === 'added'
      ? '已创建'
      : single.status === 'deleted'
        ? '已删除'
        : '已编辑'
    : '已编辑';
  const fileCount = set.files.length + set.hiddenFiles;
  const title = single ? verb + ' ' + single.path : '已编辑 ' + fileCount + ' 个文件';
  const added = single ? single.added : set.totalAdded;
  const removed = single ? single.removed : set.totalRemoved;

  const shown = expanded ? set.files : set.files.slice(0, INITIAL_FILES);
  const remaining = set.files.length - shown.length;
  const more = remaining + (expanded ? 0 : set.hiddenFiles);

  const undo = async () => {
    const target = newest ? set.parentRevisionHash : set.revisionHash;
    if (!head || !target) return;
    const confirmed = globalThis.confirm(
      '撤销这次修改？\n\n工作副本将恢复为版本 ' +
        target.slice(0, 12) +
        ' 的内容，并生成一个新版本；当前内容仍留在历史里，可以再撤销。',
    );
    if (!confirmed) return;
    await perform('revert-change-set', async () => {
      await window.horae.revertChangeSet({
        taskId,
        expectedRevision: revision,
        expectedHead: head,
        revisionHash: target,
        reason: '撤销最后一次修改',
      });
      toast({ title: '已撤销这次修改', tone: 'success' });
    });
  };

  const target = (
    <>
      <span className="change-inline-icon" aria-hidden="true">
        <Icon name="file-plus" size={16} />
      </span>
      <div className="change-inline-body">
        <span className="change-inline-title">{title}</span>
        <span className="change-inline-stats">
          {added !== null && added > 0 && <span className="is-added">+{added}</span>}
          {removed !== null && removed > 0 && <span className="is-removed">−{removed}</span>}
          {single?.lines === 'limit' && <span className="is-muted">行数过大</span>}
        </span>
      </div>
    </>
  );

  return (
    <section
      className={'change-inline' + (single ? ' is-single' : ' is-multi')}
      aria-label="本次修改"
    >
      <div className="change-inline-head">
        {single && onFile ? (
          <button
            type="button"
            className="change-inline-file-target"
            aria-label={'在右侧打开文件 ' + single.path}
            onClick={() => onFile(fileTabForChange(single.path, set))}
          >
            {target}
          </button>
        ) : (
          target
        )}
        <div className="change-inline-actions">
          {newest && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void undo()}
              title="撤销这次修改"
            >
              撤销 ↺
            </button>
          )}
          <button type="button" className="change-inline-open" onClick={onOpen}>
            查看变更
          </button>
        </div>
      </div>
      {!single && (
        <div className="change-inline-files">
          <ul>
            {shown.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  className="change-inline-file"
                  aria-label={'在右侧打开文件 ' + file.path}
                  onClick={() => onFile?.(fileTabForChange(file.path, set))}
                >
                  <span className="change-inline-path">{file.path}</span>
                  <span className="change-inline-file-stats">
                    {file.lines === 'limit' ? (
                      <span className="is-muted">行数过大</span>
                    ) : (
                      <>
                        {file.added !== null && <span className="is-added">+{file.added}</span>}
                        {file.removed !== null && (
                          <span className="is-removed">−{file.removed}</span>
                        )}
                      </>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {more > 0 && (
            <button type="button" className="change-inline-more" onClick={() => setExpanded(true)}>
              再显示 {more} 个文件
              <Icon name="chevron" size={13} style={{ transform: 'rotate(90deg)' }} />
            </button>
          )}
          {expanded && remaining === 0 && (
            <button type="button" className="change-inline-more" onClick={() => setExpanded(false)}>
              收起
              <Icon name="chevron" size={13} style={{ transform: 'rotate(-90deg)' }} />
            </button>
          )}
          {set.hiddenFiles > 0 && (
            <p className="change-inline-note">另有 {set.hiddenFiles} 个文件未列出</p>
          )}
        </div>
      )}
    </section>
  );
}
