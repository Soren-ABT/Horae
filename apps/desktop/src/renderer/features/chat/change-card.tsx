import { t } from '../../i18n.js';
import { useEffect, useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import type { ChangeFile, ChangeSetView } from '../../../../../../packages/contracts/src/review.js';
import { DocumentDiff } from '../../document-reader.js';
import { Icon } from '../../icons.js';
import { toast } from '../../ui/toast.js';
import { readWorkspaceFilePair, WORKSPACE_FILE_PREVIEW_BYTES } from '../../workspace-file-read.js';
import { fileTabForChange } from '../../workspace-presentation.js';
import './change-card.css';

type Perform = (label: string, job: () => Promise<unknown>) => Promise<void>;
type Diff = { key: string; before: string; after: string; truncated: boolean };

const PAGE = 10;

const statusLabel: Record<ChangeFile['status'], string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
};
/** The shared `.change-kind` styling predates this card and uses `created`. */
const statusClass: Record<ChangeFile['status'], string> = {
  added: 'created',
  modified: 'modified',
  deleted: 'deleted',
};

function counts(file: ChangeFile): string {
  if (file.lines === 'limit') return t('行数过大');
  return `+${file.added ?? 0} −${file.removed ?? 0}`;
}

/**
 * Change sets for this task's working copy, with a real undo.
 *
 * The two interesting decisions live in the labels, not in the styling:
 *
 * - "撤销这次修改" is offered on the newest change set and restores its *parent*.
 *   Undoing a change means returning to the state before it; asking the engine to
 *   revert the head to itself would be a no-op it rightly refuses.
 * - On an older change set the same click is labelled "恢复到此版本", because it
 *   also discards every change that came after. Same operation, different promise.
 *
 * Neither rewrites history: the engine materialises the target manifest as a new
 * head, so the undo can itself be undone.
 */
export function ChangeReview({
  task,
  busy,
  perform,
}: {
  task: UserTaskView;
  busy: string;
  perform: Perform;
}) {
  const { workspace, view } = task;
  const taskId = view.task.id;
  const identity = `${taskId}:${view.task.revision}:${workspace?.revisionHash ?? 'none'}`;
  const [sets, setSets] = useState<ChangeSetView[]>([]);
  const [head, setHead] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [older, setOlder] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [diff, setDiff] = useState<Diff | null>(null);
  const [diffBusy, setDiffBusy] = useState('');
  const [diffError, setDiffError] = useState<{ key: string; message: string } | null>(null);

  useEffect(() => {
    if (!workspace) return;
    let active = true;
    setLoading(true);
    void window.horae
      .listChangeSets({ taskId, limit: PAGE })
      .then((page) => {
        if (!active) return;
        setSets(page.changeSets);
        setHead(page.head);
        setTotal(page.total);
        setHasMore(page.hasMore);
        setNextCursor(page.nextBeforeSequence);
        setError('');
      })
      .catch((failure: Error) => {
        if (active) setError(failure.message || t('读取变更集失败'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
    // `identity` already folds in the working-copy head and the task revision, so
    // every write — including the undo below — reloads without a manual refresh.
    // `workspace` is deliberately not a dependency: it is a fresh object on each
    // parent render and would re-fire this effect in a loop.
  }, [identity, taskId, workspace === null]);

  const loadOlder = async () => {
    if (nextCursor === null || !hasMore) return;
    setOlder(true);
    try {
      const page = await window.horae.listChangeSets({
        taskId,
        limit: PAGE,
        beforeSequence: nextCursor,
      });
      setSets((previous) => [...previous, ...page.changeSets]);
      setHasMore(page.hasMore);
      setNextCursor(page.nextBeforeSequence);
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('读取更早的变更集失败'));
    } finally {
      setOlder(false);
    }
  };

  const toggle = (revisionHash: string) =>
    setOpen((previous) => {
      const next = new Set(previous);
      if (next.has(revisionHash)) next.delete(revisionHash);
      else next.add(revisionHash);
      return next;
    });

  /**
   * Fetch both sides of one file at one change set.
   *
   * "Before" is the *parent* revision, not the imported snapshot: the card must
   * show what this change did, not everything the working copy has accumulated.
   */
  const openDiff = async (set: ChangeSetView, file: ChangeFile) => {
    const key = `${set.revisionHash}:${file.path}`;
    if (diff?.key === key) {
      setDiff(null);
      return;
    }
    setDiffBusy(key);
    setDiffError(null);
    setDiff(null);
    try {
      const [after, before] = await readWorkspaceFilePair(taskId, fileTabForChange(file.path, set));
      const truncated = Boolean(before?.truncated) || after.truncated;
      setDiff({
        key,
        before: before && !before.missing ? before.text : '',
        after: after.missing ? '' : after.text,
        truncated,
      });
    } catch (failure) {
      setDiffError({
        key,
        message: failure instanceof Error ? failure.message : t('读取该版本内容失败'),
      });
    } finally {
      setDiffBusy('');
    }
  };

  const undo = async (set: ChangeSetView) => {
    if (!head) return;
    const newest = set.revisionHash === head;
    const target = newest ? set.parentRevisionHash : set.revisionHash;
    if (!target) return;
    if (!confirmRestore(set, target, newest)) return;
    await perform('revert-change-set', async () => {
      await window.horae.revertChangeSet({
        taskId,
        expectedRevision: view.task.revision,
        expectedHead: head,
        revisionHash: target,
        reason: newest ? '撤销最后一次修改' : '恢复到更早的版本',
      });
      toast({ title: newest ? t('已撤销这次修改') : t('已恢复到该版本'), tone: 'success' });
    });
  };

  if (!workspace)
    return (
      <section className="change-review" aria-label={t('代码审阅')}>
        <header className="change-review-head">
          <div>
            <span className="eyebrow">{t('变更集 · 可撤销')}</span>
            <h2>{t('代码审阅')}</h2>
          </div>
          <span className="status neutral">{t('未启用')}</span>
        </header>
        <p className="project-note">
          {t('启用工作副本后，模型每次写入都会在这里留下一处变更集，可以逐个查看增删行数并撤销。')}
        </p>
      </section>
    );

  const newestSet = sets[0] ? head === sets[0].revisionHash : false;
  return (
    <section className="change-review" aria-label={t('代码审阅')}>
      <header className="change-review-head">
        <div>
          <span className="eyebrow">{t('变更集 · 可撤销')}</span>
          <h2>{t('代码审阅')}</h2>
        </div>
        <span className="status neutral">
          {total === 0 ? t('尚无变更') : t('{count} 处变更', { count: total })}
        </span>
      </header>
      <p className="project-note">
        {t(
          '每处变更集对应一次工作副本写入。撤销不会重写历史：目标版本的内容会被重建为一个新版本，因此撤销本身也可以再撤销。',
        )}
      </p>
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {loading && sets.length === 0 && (
        <p className="project-note" role="status">
          {t('正在读取变更集…')}
        </p>
      )}
      {!loading && total === 0 && (
        <p className="working-copy-empty">
          {t('工作副本还没有修改。模型编辑文件后，每次写入会作为一处变更集出现在这里。')}
        </p>
      )}
      {sets.length > 0 && (
        <ul className="change-review-sets">
          {sets.map((set) => {
            const expanded = open.has(set.revisionHash);
            const newest = set.revisionHash === head;
            return (
              <li key={set.revisionHash} className={newest ? 'is-newest' : undefined}>
                <button
                  type="button"
                  className="change-review-set-head"
                  aria-expanded={expanded}
                  onClick={() => toggle(set.revisionHash)}
                >
                  <Icon name="diff" size={15} />
                  <span className="change-review-set-title">
                    {t('第 {number} 次修改', { number: set.sequence })}
                    <small>
                      {t('{count}{others} 个文件', {
                        count: set.files.length,
                        others:
                          set.hiddenFiles > 0
                            ? t('（另有 {hidden} 个未列出）', { hidden: set.hiddenFiles })
                            : '',
                      })}
                    </small>
                  </span>
                  <span className="change-review-set-stats">
                    <span className="is-added">+{set.totalAdded}</span>
                    <span className="is-removed">−{set.totalRemoved}</span>
                    {set.partial && <span className="change-review-partial">{t('行数过大')}</span>}
                  </span>
                  <span className="change-review-chevron" aria-hidden="true">
                    {expanded ? t('收起') : t('展开')}
                  </span>
                </button>
                {expanded && (
                  <div className="change-review-body">
                    <ul className="change-review-files">
                      {set.files.map((file) => {
                        const key = `${set.revisionHash}:${file.path}`;
                        return (
                          <li key={file.path}>
                            <span className={`change-kind ${statusClass[file.status]}`}>
                              {t(statusLabel[file.status])}
                            </span>
                            <strong className="change-review-path">{file.path}</strong>
                            <span className="change-review-counts">{counts(file)}</span>
                            <button
                              type="button"
                              className="text-button"
                              aria-label={t('比较 {path} 在该版本的差异', { path: file.path })}
                              disabled={!!diffBusy}
                              onClick={() => void openDiff(set, file)}
                            >
                              {diffBusy === key
                                ? t('读取中…')
                                : diff?.key === key
                                  ? t('收起差异')
                                  : t('查看')}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    {diffError &&
                      set.files.some(
                        (file) => `${set.revisionHash}:${file.path}` === diffError.key,
                      ) && (
                        <p className="model-reason" role="alert">
                          {diffError.message}
                        </p>
                      )}
                    {diff &&
                      set.files.some((file) => `${set.revisionHash}:${file.path}` === diff.key) && (
                        <div className="change-review-diff">
                          {diff.truncated && (
                            <p className="document-reader-notice">
                              {t('文件超过预览上限，下面只比较每个文件的前 {limit} 字节。', {
                                limit: WORKSPACE_FILE_PREVIEW_BYTES,
                              })}
                            </p>
                          )}
                          <DocumentDiff
                            before={diff.before}
                            after={diff.after}
                            comparison="revision"
                          />
                        </div>
                      )}
                    <div className="change-review-actions">
                      <button
                        type="button"
                        className="text-button"
                        disabled={!!busy || workspace.state !== 'ACTIVE'}
                        onClick={() => void undo(set)}
                      >
                        {newest ? t('撤销这次修改') : t('恢复到此版本')}
                      </button>
                      <small>
                        {newest
                          ? t('恢复到这次修改之前的状态')
                          : t('这会一并丢弃此后所有修改，当前内容仍保留在历史里')}
                      </small>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {hasMore && (
        <div className="change-review-more">
          <button
            type="button"
            className="text-button"
            disabled={older}
            onClick={() => void loadOlder()}
          >
            {older ? t('读取中…') : t('更早的变更集 →')}
          </button>
          <span>{t('已显示 {count} / {total} 处', { count: sets.length, total })}</span>
        </div>
      )}
      {newestSet && sets.length > 0 && sets[0]!.files.length > 0 && (
        <p className="project-note change-review-hint">
          {t('撤销会把目标版本重建为一个新版本；项目目录工作区会同步到磁盘，不会执行代码。')}
        </p>
      )}
    </section>
  );
}

function confirmRestore(set: ChangeSetView, target: string, newest: boolean) {
  const label = newest ? t('撤销这次修改') : t('恢复到此版本');
  return globalThis.confirm(
    t(
      '{label}？\n\n工作副本内容将恢复为版本 {version} 的内容，并生成一个新的版本；当前内容仍留在历史里，可以再撤销。\n差异统计：{count} 个文件，+{added} −{removed}。',
      {
        label,
        version: target.slice(0, 12),
        count: set.files.length,
        added: set.totalAdded,
        removed: set.totalRemoved,
      },
    ),
  );
}
