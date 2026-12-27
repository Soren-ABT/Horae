import { t } from '../../i18n.js';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ChangeSetView } from '../../../../../../packages/contracts/src/review.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import { toast } from '../../ui/toast.js';
import { fileTabForChange } from '../../workspace-presentation.js';
import type { UserWorkspaceController } from '../../user-workspace.js';
import type { ActivityGroup } from './activity-format.js';
import {
  readReplyChanges,
  refreshingReplyChanges,
  replyWriteEvidence,
  transcriptChanges,
  type ChangeMessage,
  type ChangeRead,
  type TranscriptChange,
} from './change-evidence.js';
import './change-inline.css';

const INITIAL_FILES = 3;

export function useTranscriptChanges(
  task: UserTaskView,
  messages: readonly ChangeMessage[],
  activities: ReadonlyMap<string, ActivityGroup>,
) {
  const taskId = task.view.task.id;
  const workspaceId = task.workspace?.id;
  const head = task.workspace?.sequence ? task.workspace.revisionHash : null;
  const ids = JSON.stringify(
    messages
      .filter(
        (message) =>
          !message.internal &&
          !message.reasoningWorkUnitId &&
          message.role === 'assistant' &&
          ['tool', 'candidate', 'answer', 'needs_input'].includes(message.kind),
      )
      .map((message) => message.id),
  );
  const key = JSON.stringify([taskId, workspaceId, head]);
  const [loaded, setLoaded] = useState<{
    key: string;
    ids: string;
    read: ChangeRead;
    retry?: () => void;
  }>();
  const receipts = useMemo(
    () => replyWriteEvidence(taskId, messages, activities),
    [taskId, messages, activities],
  );
  useEffect(() => {
    const anchors: string[] = JSON.parse(ids);
    if (!head || !workspaceId || !anchors.length) return;
    const abort = new AbortController();
    async function load(previous?: ChangeRead) {
      if (abort.signal.aborted) return;
      if (previous) setLoaded({ key, ids, read: previous });
      const read = await readReplyChanges(
        taskId,
        previous ? [...previous.failed] : anchors,
        (input) => window.horae.listChangeSets(input),
        abort.signal,
      );
      if (abort.signal.aborted) return;
      for (const [id, sets] of previous?.byMessage ?? []) read.byMessage.set(id, sets);
      setLoaded({ key, ids, read, retry: () => void load(read) });
    }
    void load();
    return () => abort.abort();
  }, [taskId, workspaceId, head, ids, key]);
  if (!head || !workspaceId) return undefined;
  const current = loaded?.key === key ? loaded : undefined;
  if (current && current.ids !== ids)
    return transcriptChanges(receipts, refreshingReplyChanges(messages, current.read, receipts));
  return transcriptChanges(receipts, current?.read, current?.retry);
}

function scopeLabel(scope: TranscriptChange['scope']) {
  if (scope === 'PROJECT_DIRECTORY') return t('已写入项目目录');
  if (scope === 'WORKING_COPY') return t('仅更新工作副本');
  return null;
}

function ChangeReceipt({ paths, retry, scope }: Extract<TranscriptChange, { paths: string[] }>) {
  const [expanded, setExpanded] = useState(false);
  const rest = paths.length - INITIAL_FILES;
  return (
    <section className="change-inline is-receipt" aria-label={t('本次修改')} aria-busy={!retry}>
      <div className="change-inline-head">
        <span className="change-inline-icon" aria-hidden="true">
          <Icon name="diff" size={16} />
        </span>
        <div className="change-inline-body">
          <span className="change-inline-title">{scopeLabel(scope) ?? t('文件更改')}</span>
          <span className="change-inline-detail">
            {retry ? t('无法读取变更') : t('正在读取变更…')}
          </span>
        </div>
        {retry && (
          <div className="change-inline-actions">
            <button type="button" className="text-button" onClick={retry}>
              {t('重新读取')}
            </button>
          </div>
        )}
      </div>
      <div className="change-inline-files">
        <ul>
          {(expanded ? paths : paths.slice(0, INITIAL_FILES)).map((path) => (
            <li key={path}>
              <bdi>{path}</bdi>
            </li>
          ))}
        </ul>
        {rest > 0 && (
          <button
            type="button"
            className="change-inline-more"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? t('收起') : t('再显示 {count} 个文件', { count: rest })}
          </button>
        )}
      </div>
    </section>
  );
}

type ChangeControls = Pick<
  UserWorkspaceController,
  'task' | 'busy' | 'perform' | 'showWorkspaceTab' | 'openWorkbenchFile'
>;

export function transcriptChangeRows(
  props: ChangeControls,
  changes: ReturnType<typeof useTranscriptChanges>,
  receipts: ReadonlyMap<string, (label: string) => ReactNode>,
) {
  const changeRows = new Map<string, ReactNode[]>();
  for (const [key, sets] of changes ?? []) {
    changeRows.set(
      key,
      sets.map((set) => (
        <TranscriptChanges
          key={'change-' + set.rowId}
          {...props}
          {...(receipts.has(key) && { receipt: receipts.get(key)! })}
          set={set}
        />
      )),
    );
  }
  return changeRows;
}

type ReceiptDetails = { receipt?: (label: string) => ReactNode };
export function TranscriptChanges({
  set: change,
  ...props
}: ChangeControls & ReceiptDetails & { set: TranscriptChange }) {
  return 'paths' in change ? (
    <ChangeReceipt {...change} />
  ) : (
    <ChangeDetails {...props} set={change.set} scope={change.scope} />
  );
}

function ChangeDetails(
  props: ChangeControls & ReceiptDetails & { set: ChangeSetView; scope: TranscriptChange['scope'] },
) {
  const { task, set, busy, perform, openWorkbenchFile: onFile } = props;
  const taskId = task.view.task.id;
  const revision = task.view.task.revision;
  const head = task.workspace?.revisionHash;
  const [expanded, setExpanded] = useState(false);
  const newest = set.revisionHash === head && task.workspace?.state === 'ACTIVE';
  const single = set.files.length === 1 && set.hiddenFiles === 0 ? set.files[0] : null;
  const verb = single
    ? single.status === 'added'
      ? t('已创建')
      : single.status === 'deleted'
        ? t('已删除')
        : t('已编辑')
    : t('已编辑');
  const fileCount = set.files.length + set.hiddenFiles;
  const title = single
    ? verb + ' ' + single.path
    : t('已编辑 {count} 个文件', { count: fileCount });
  const added = single ? single.added : set.totalAdded;
  const removed = single ? single.removed : set.totalRemoved;

  const shown = expanded ? set.files : set.files.slice(0, INITIAL_FILES);
  const remaining = set.files.length - shown.length;
  const more = remaining;

  const undo = async () => {
    const target = newest ? set.parentRevisionHash : null;
    if (!head || !target) return;
    const confirmed = globalThis.confirm(
      t(
        '撤销这次修改？\n\n工作副本将恢复为版本 {version} 的内容，并生成一个新版本；当前内容仍留在历史里，可以再撤销。',
        { version: target.slice(0, 12) },
      ),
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
      toast({ title: t('已撤销这次修改'), tone: 'success' });
    });
  };

  const label = scopeLabel(props.scope);
  const target = (
    <>
      <span className="change-inline-icon" aria-hidden="true">
        <Icon name="diff" size={16} />
      </span>
      <div className="change-inline-body">
        <span className="change-inline-summary">
          <span className="change-inline-title">{title}</span>
          {label && !props.receipt && <span className="change-inline-detail">{label}</span>}
        </span>
        <span className="change-inline-stats">
          {added !== null && added > 0 && <span className="is-added">+{added}</span>}
          {removed !== null && removed > 0 && <span className="is-removed">−{removed}</span>}
          {set.partial && (
            <span className="is-muted">{single ? t('行数过大') : t('部分统计')}</span>
          )}
        </span>
      </div>
    </>
  );

  return (
    <section
      className={'change-inline' + (single ? ' is-single' : ' is-multi')}
      aria-label={t('本次修改')}
      data-change-message-id={set.messageId}
    >
      <div className="change-inline-head">
        {single ? (
          <button
            type="button"
            className="change-inline-file-target"
            aria-label={t('在右侧打开文件 {path}', { path: single.path })}
            aria-description={label ?? undefined}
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
              disabled={!!busy}
              onClick={() => void undo()}
              title={t('撤销这次修改')}
            >
              {t('撤销 ↺')}
            </button>
          )}
          <button
            type="button"
            className="change-inline-open"
            onClick={() => props.showWorkspaceTab({ changes: set })}
          >
            {t('查看变更')}
          </button>
        </div>
      </div>
      {props.receipt && label && (
        <div className="change-inline-receipt">{props.receipt(label)}</div>
      )}
      {!single && (
        <div className="change-inline-files">
          <ul>
            {shown.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  className="change-inline-file"
                  aria-label={t('在右侧打开文件 {path}', { path: file.path })}
                  onClick={() => onFile(fileTabForChange(file.path, set))}
                >
                  <span className="change-inline-path">{file.path}</span>
                  <span className="change-inline-file-stats">
                    {file.lines === 'limit' ? (
                      <span className="is-muted">{t('行数过大')}</span>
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
              {t('再显示 {count} 个文件', { count: more })}
              <Icon name="chevron" size={13} style={{ transform: 'rotate(90deg)' }} />
            </button>
          )}
          {expanded && remaining === 0 && (
            <button type="button" className="change-inline-more" onClick={() => setExpanded(false)}>
              {t('收起')}
              <Icon name="chevron" size={13} style={{ transform: 'rotate(-90deg)' }} />
            </button>
          )}
          {set.hiddenFiles > 0 && (
            <p className="change-inline-note">
              {t('另有 {count} 个文件未列出', { count: set.hiddenFiles })}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
