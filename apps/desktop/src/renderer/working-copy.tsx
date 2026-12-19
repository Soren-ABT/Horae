import { t } from './i18n.js';
import { useEffect, useRef, useState } from 'react';
import { isFrontReader } from './reader-layer.js';
import { isMarkdownPath } from './document-format.js';
import type {
  UserTaskView,
  UserWorkspacePage,
} from '../../../../packages/contracts/src/user-task.js';
import type { WorkspaceFilePage } from '../../../../packages/contracts/src/workspace.js';
import type { ListChangeSetsView } from '../../../../packages/contracts/src/review.js';
import { projectBytes } from './project.js';
import { DocumentReader, DocumentDiff } from './document-reader.js';
import { isTypeScriptDocument } from '../../../../packages/contracts/src/workspace-diagnostics.js';
import { WorkspaceDiagnostics } from './features/workbench/workspace-diagnostics.js';
import { usePanelResize, PanelResizeHandle } from './panel-resize.js';

type Perform = (label: string, job: () => Promise<unknown>) => Promise<void>;
type Change = UserWorkspacePage['changes'][number];
type Comparison = {
  change: Change;
  before: WorkspaceFilePage;
  after: WorkspaceFilePage;
  trigger: HTMLButtonElement;
};
const changeLabel = (change: Change) =>
  !change.beforeHash ? '新增' : !change.afterHash ? '删除' : '修改';

export function UserWorkingCopy(props: { task: UserTaskView; busy: string; perform: Perform }) {
  return (
    <WorkingCopy
      key={`${props.task.workspace?.id ?? 'none'}:${props.task.workspace?.revisionHash ?? 'none'}`}
      {...props}
    />
  );
}

function WorkingCopy({
  task,
  busy,
  perform,
}: {
  task: UserTaskView;
  busy: string;
  perform: Perform;
}) {
  const { workspace, allowedActions, view } = task;
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<UserWorkspacePage | null>(null);
  const [afterPath, setAfterPath] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [loadingPath, setLoadingPath] = useState('');
  const [error, setError] = useState('');
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [inspected, setInspected] = useState<Set<string>>(() => new Set());
  const [history, setHistory] = useState<ListChangeSetsView | null>(null);
  const ref = { taskId: view.task.id, expectedRevision: view.task.revision };
  useEffect(() => {
    if (!open || !workspace) return;
    let active = true;
    setLoading(true);
    void window.horae
      .getUserWorkspace({ taskId: view.task.id, limit: 50, ...(afterPath ? { afterPath } : {}) })
      .then((result) => {
        if (active) {
          setPage(result);
          setError('');
        }
      })
      .catch((failure: Error) => {
        if (active) setError(failure.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, workspace?.revisionHash, view.task.id, view.task.revision, afterPath]);
  useEffect(() => {
    if (!workspace) return;
    let active = true;
    void window.horae
      .listChangeSets({ taskId: view.task.id, limit: 20 })
      .then((result) => {
        if (active) setHistory(result);
      })
      .catch(() => {
        if (active) setHistory(null);
      });
    return () => {
      active = false;
    };
  }, [workspace?.revisionHash, view.task.id, view.task.revision]);
  const restore = (revisionHash: string) => {
    if (!workspace) return;
    void perform('workspace-restore', async () => {
      await window.horae.revertChangeSet({
        taskId: view.task.id,
        expectedRevision: view.task.revision,
        expectedHead: workspace.revisionHash,
        revisionHash,
        reason: '从历史版本恢复',
      });
      setAfterPath(undefined);
    });
  };
  const currentPage = !!page && page.workspace?.revisionHash === workspace?.revisionHash;
  const reviewed =
    workspace?.review?.revisionHash === workspace?.revisionHash ? workspace?.review : null;
  const canApprove = currentPage && page.totalChanges > 0 && inspected.size === page.totalChanges;
  const preview = async (change: Change, trigger: HTMLButtonElement) => {
    if (!workspace) return;
    setLoadingPath(change.path);
    setError('');
    try {
      const [before, after] = await Promise.all([
        window.horae.getUserWorkspaceFile({
          taskId: view.task.id,
          revisionHash: workspace.revisionHash,
          path: change.path,
          side: 'BASE',
          offsetBytes: 0,
          maxBytes: 16384,
        }),
        window.horae.getUserWorkspaceFile({
          taskId: view.task.id,
          revisionHash: workspace.revisionHash,
          path: change.path,
          side: 'HEAD',
          offsetBytes: 0,
          maxBytes: 16384,
        }),
      ]);
      setComparison({ change, before, after, trigger });
    } catch (failure) {
      setError(
        t('无法打开此文件的比较内容：{error}。未完整打开的修改不能在此界面批准。', {
          error: failure instanceof Error ? failure.message : t('读取失败'),
        }),
      );
    } finally {
      setLoadingPath('');
    }
  };
  return (
    <section className="working-copy-card" aria-label={t('项目工作区')}>
      <div className="project-card-heading">
        <div>
          <span className="eyebrow">
            {workspace?.rootPath ? t('代码修改 · 项目目录') : t('代码修改 · 隔离版本')}
          </span>
          <h2>{workspace?.rootPath ? t('项目工作区') : t('工作副本')}</h2>
        </div>
        <span className={`status ${reviewed?.decision === 'APPROVE' ? 'positive' : 'neutral'}`}>
          {!workspace
            ? t('未启用')
            : workspace.state === 'REVOKED'
              ? t('权限已撤销')
              : reviewed?.decision === 'APPROVE'
                ? t('当前版本已批准')
                : reviewed?.decision === 'REJECT'
                  ? t('待继续改进')
                  : workspace.sequence
                    ? t('修改待审阅')
                    : t('尚无修改')}
        </span>
      </div>
      {!workspace ? (
        <>
          <p className="project-note">
            {t(
              '在项目目录内直接读取、创建、修改和删除文本文件；每次修改同时保存可审查的前后版本。',
            )}
          </p>
          <button
            className="text-button"
            disabled={!!busy || !allowedActions.enableWorkspace}
            onClick={() =>
              void perform('workspace-enable', () => window.horae.enableUserWorkspace(ref))
            }
          >
            {t('启用项目编辑')}
          </button>
          {!allowedActions.enableWorkspace && (
            <p className="project-note">{t('先绑定有效项目快照；任务结束后不能启用编辑。')}</p>
          )}
        </>
      ) : (
        <>
          <div className="working-copy-version">
            <strong>{t('版本 {sequence}', { sequence: workspace.sequence })}</strong>
            <code title={workspace.revisionHash}>{workspace.revisionHash.slice(0, 12)}</code>
            <span>{t('权限 v{version}', { version: workspace.authorizationVersion })}</span>
          </div>
          <p className="project-note">
            {workspace.rootPath
              ? t('修改直接写入项目目录，同时保留每一版的前后原件用于审查与撤销。')
              : t('旧版隔离工作副本：修改只保存在版本中，不会写回项目目录。')}
            {workspace.rootPath ? (
              <>
                {' '}
                {t('项目目录：')}
                <code title={workspace.rootPath}>{workspace.rootPath}</code>
              </>
            ) : null}
          </p>
          {workspace.roots?.length ? (
            <dl className="project-facts">
              {workspace.roots.map((root) => (
                <div key={root.alias}>
                  <dt>{root.alias}</dt>
                  <dd>{root.path}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          <details className="project-identity">
            <summary>{t('历史版本')}</summary>
            {history?.changeSets.length ? (
              history.changeSets.map((set) => (
                <div key={set.revisionHash} className="working-copy-history">
                  <span>
                    {t('版本 {sequence} · {count} 个文件', {
                      sequence: set.sequence,
                      count: set.files.length,
                    })}
                    {set.hiddenFiles ? t('（另有 {count} 个）', { count: set.hiddenFiles }) : ''}
                  </span>
                  <button
                    className="text-button"
                    disabled={
                      !!busy ||
                      workspace.state !== 'ACTIVE' ||
                      set.revisionHash === workspace.revisionHash
                    }
                    onClick={() => restore(set.revisionHash)}
                  >
                    {t('恢复')}
                  </button>
                </div>
              ))
            ) : (
              <p className="project-note">{t('还没有可恢复的历史版本。')}</p>
            )}
          </details>
          <div className="project-actions">
            <button
              className="text-button"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? t('收起修改清单') : t('查看修改与原件')}{' '}
              <span aria-hidden="true">{open ? '↑' : '↓'}</span>
            </button>
            {workspace.state === 'ACTIVE' && workspace.rootPath ? (
              <button
                className="text-button"
                disabled={!!busy}
                onClick={() =>
                  void perform('workspace-add-root', () =>
                    window.horae.addUserWorkspaceRoot({
                      taskId: view.task.id,
                      expectedRevision: view.task.revision,
                    }),
                  )
                }
              >
                {t('添加目录')}
              </button>
            ) : null}
            {workspace.state === 'ACTIVE' ? (
              <button
                className="text-button revoke-project"
                disabled={!!busy || !allowedActions.revokeWorkspace}
                onClick={() =>
                  void perform('workspace-revoke', () =>
                    window.horae.revokeUserWorkspace({
                      ...ref,
                      workspaceId: workspace.id,
                      expectedAuthorizationVersion: workspace.authorizationVersion,
                    }),
                  )
                }
              >
                {t('撤销工作副本权限')}
              </button>
            ) : (
              <button
                className="text-button"
                disabled={!!busy || !allowedActions.enableWorkspace}
                onClick={() =>
                  void perform('workspace-enable', () => window.horae.enableUserWorkspace(ref))
                }
              >
                {t('重新启用工作副本')}
              </button>
            )}
          </div>
          {open && (
            <div className="working-copy-changes">
              {loading && (
                <p className="project-note" role="status">
                  {t('正在读取版本差异…')}
                </p>
              )}
              {page && !currentPage && (
                <p className="model-reason" role="alert">
                  {t('工作副本版本已经变化，请等待当前版本重新载入。')}
                </p>
              )}
              {currentPage && (
                <>
                  <div className="working-copy-summary">
                    <strong>
                      {t('相对导入快照 · {count} 个文件变化', { count: page.totalChanges })}
                    </strong>
                    <span>
                      {t('已完整打开 {count} / {total}', {
                        count: inspected.size,
                        total: page.totalChanges,
                      })}
                    </span>
                  </div>
                  {page.totalChanges === 0 ? (
                    <p className="working-copy-empty">
                      {t('工作副本与导入快照相同。模型编辑后，变更文件和前后原件会出现在这里。')}
                    </p>
                  ) : (
                    <ul className="working-copy-files">
                      {page.changes.map((change) => (
                        <li key={change.path}>
                          <span
                            className={`change-kind ${!change.beforeHash ? 'created' : !change.afterHash ? 'deleted' : 'modified'}`}
                          >
                            {t(changeLabel(change))}
                          </span>
                          <div>
                            <strong>{change.path}</strong>
                            <small>
                              {change.beforeHash?.slice(0, 10) ?? t('不存在')} →{' '}
                              {change.afterHash?.slice(0, 10) ?? t('已删除')}
                            </small>
                          </div>
                          <button
                            className="text-button"
                            aria-label={t('比较工作副本文件 {path}', { path: change.path })}
                            disabled={!!busy || !!loadingPath}
                            onClick={(event) => void preview(change, event.currentTarget)}
                          >
                            {loadingPath === change.path
                              ? t('读取中…')
                              : inspected.has(change.path)
                                ? t('再次比较')
                                : t('比较原件')}{' '}
                            ↗
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {(afterPath || page.hasMore) && (
                    <div className="project-pagination">
                      <button
                        className="text-button"
                        disabled={loading || !afterPath}
                        onClick={() => setAfterPath(undefined)}
                      >
                        {t('回到首批修改')}
                      </button>
                      <span>{t('每页最多 50 项')}</span>
                      <button
                        className="text-button"
                        disabled={loading || !page.hasMore || !page.nextAfterPath}
                        onClick={() => setAfterPath(page.nextAfterPath ?? undefined)}
                      >
                        {t('后 50 项 →')}
                      </button>
                    </div>
                  )}
                  {page.totalChanges > 0 && (
                    <div className="working-copy-review">
                      <p className="project-note">
                        {t(
                          '批准前，请打开全部变更文件的前后原件；较长文件需要逐段翻阅。新的修改会使当前审查失效；这不会完成任务，也不会执行代码。',
                        )}
                      </p>
                      <div className="review-actions">
                        <button
                          className="primary-button"
                          disabled={!!busy || !allowedActions.reviewWorkspace || !canApprove}
                          onClick={() =>
                            void perform('workspace-review', () =>
                              window.horae.reviewUserWorkspace({
                                ...ref,
                                workspaceId: workspace.id,
                                revisionHash: workspace.revisionHash,
                                decision: 'APPROVE',
                              }),
                            )
                          }
                        >
                          {t('批准此工作副本版本')}
                        </button>
                        <button
                          className="text-button"
                          disabled={!!busy || !allowedActions.reviewWorkspace}
                          onClick={() =>
                            void perform('workspace-review', () =>
                              window.horae.reviewUserWorkspace({
                                ...ref,
                                workspaceId: workspace.id,
                                revisionHash: workspace.revisionHash,
                                decision: 'REJECT',
                              }),
                            )
                          }
                        >
                          {t('退回继续改进')}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          <WorkingCopyIdentity workspace={workspace} />
        </>
      )}
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {comparison && (
        <ComparisonDialog
          key={`${comparison.after.workspaceId}:${comparison.after.revisionHash}:${comparison.change.path}`}
          taskId={view.task.id}
          comparison={comparison}
          onInspected={() =>
            setInspected((previous) => new Set([...previous, comparison.change.path]))
          }
          onClose={() => setComparison(null)}
        />
      )}
    </section>
  );
}

const completePage = (page: WorkspaceFilePage) =>
  page.offsetBytes === 0 && page.nextOffsetBytes === null;
const fileState = (page: WorkspaceFilePage) =>
  page.missing
    ? t('不存在')
    : page.fileBytes === 0
      ? t('空文件 · 0 bytes')
      : `${page.fileBytes} bytes`;
const byteRange = (page: WorkspaceFilePage) =>
  page.missing
    ? t('此版本中不存在该文件')
    : t('字节 {start}–{end} / {total}', {
        start: page.offsetBytes,
        end: page.offsetBytes + page.bytesRead,
        total: page.fileBytes,
      });

function ComparisonDialog({
  taskId,
  comparison,
  onInspected,
  onClose,
}: {
  taskId: string;
  comparison: Comparison;
  onInspected: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLElement>(null);
  const resize = usePanelResize({
    panelRef: dialog,
    getContainer: (element) => element.closest('.main-pane'),
    storageKey: 'horae.comparison-reader-width.v1',
    edge: 'start',
    min: 300,
    max: 720,
    defaultSize: 640,
    minRemaining: 360,
  });
  const completed = useRef(false);
  const reachedEnd = useRef({
    BASE: comparison.before.nextOffsetBytes === null,
    HEAD: comparison.after.nextOffsetBytes === null,
  });
  const [previousOffsets, setPreviousOffsets] = useState<{ BASE: number[]; HEAD: number[] }>({
    BASE: [],
    HEAD: [],
  });
  const [pages, setPages] = useState({ BASE: comparison.before, HEAD: comparison.after });
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const previous = comparison.trigger;
    const element = dialog.current;
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !document.querySelector('[data-search-palette-open]') &&
        isFrontReader(element)
      ) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', escape);
      previous?.focus();
    };
  }, []);
  useEffect(() => {
    reachedEnd.current.BASE ||= pages.BASE.nextOffsetBytes === null;
    reachedEnd.current.HEAD ||= pages.HEAD.nextOffsetBytes === null;
    if (!completed.current && reachedEnd.current.BASE && reachedEnd.current.HEAD) {
      completed.current = true;
      onInspected();
    }
  }, [pages, onInspected]);
  const navigate = async (side: 'BASE' | 'HEAD', backwards = false) => {
    const page = pages[side];
    const offset = backwards ? previousOffsets[side].at(-1) : page.nextOffsetBytes;
    if (offset === null || offset === undefined) return;
    setLoading(side);
    setError('');
    try {
      const result = await window.horae.getUserWorkspaceFile({
        taskId,
        revisionHash: page.revisionHash,
        path: page.path,
        side,
        offsetBytes: offset,
        maxBytes: 16384,
      });
      setPages((previous) => ({ ...previous, [side]: result }));
      setPreviousOffsets((previous) => ({
        ...previous,
        [side]: backwards ? previous[side].slice(0, -1) : [...previous[side], page.offsetBytes],
      }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('无法读取下一段'));
    } finally {
      setLoading(null);
    }
  };
  const { change } = comparison;
  // A byte page is never a whole-file diff, even after both page cursors reach EOF.
  const fullComparison = completePage(comparison.before) && completePage(comparison.after);
  return (
    <aside
      ref={dialog}
      className="artifact-modal reader-dock comparison-modal"
      aria-labelledby="comparison-title"
      style={resize.style}
    >
      <PanelResizeHandle resize={resize} label={t('调整变更阅读器宽度')} />
      <header>
        <div>
          <span className="eyebrow">
            {t(changeLabel(change))} ·{' '}
            {fullComparison ? t('完整文本原件比较') : t('文本原件逐段比较')}
          </span>
          <h2 id="comparison-title">{change.path}</h2>
          <p>
            {t('比较基线为导入快照和当前工作副本。')}
            {fullComparison
              ? t('两侧完整原件已打开，差异阅读不代表执行或验证通过。')
              : t('每侧按字节连续翻页；两侧完整打开后计入审阅清单。')}
          </p>
        </div>
        <button className="icon-button" autoFocus aria-label={t('关闭文件比较')} onClick={onClose}>
          ×
        </button>
      </header>
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {!comparison.after.missing && isTypeScriptDocument(change.path) && (
        <WorkspaceDiagnostics
          taskId={taskId}
          revisionHash={comparison.after.revisionHash}
          path={change.path}
        />
      )}
      <DocumentReader
        identity={`${taskId}:${comparison.after.workspaceId}:${comparison.after.revisionHash}:${change.path}:${comparison.before.artifactHash ?? 'missing'}:${comparison.after.artifactHash ?? 'missing'}`}
        path={change.path}
        text={pages.HEAD.text}
        format={isMarkdownPath(change.path) ? 'markdown' : 'text'}
        complete={completePage(pages.HEAD)}
        initialMode="changes"
        metadata={[
          { label: t('工作副本'), value: comparison.after.workspaceId },
          { label: t('当前版本'), value: comparison.after.revisionHash },
          { label: t('比较基线'), value: t('导入快照 BASE → 当前工作副本 HEAD') },
          { label: t('导入快照文件'), value: fileState(pages.BASE) },
          { label: 'BASE SHA-256', value: pages.BASE.artifactHash ?? t('不存在') },
          { label: t('BASE 当前范围'), value: byteRange(pages.BASE) },
          { label: t('工作副本文件'), value: fileState(pages.HEAD) },
          { label: 'HEAD SHA-256', value: pages.HEAD.artifactHash ?? t('不存在') },
          { label: t('HEAD 当前范围'), value: byteRange(pages.HEAD) },
        ]}
        changes={
          fullComparison ? (
            <>
              <p className="project-note">
                {t(changeLabel(change))} ·{' '}
                {t('导入快照：{before}；当前工作副本：{after}。以下是完整文件的文本差异。', {
                  before: fileState(comparison.before),
                  after: fileState(comparison.after),
                })}
              </p>
              <DocumentDiff before={comparison.before.text} after={comparison.after.text} />
            </>
          ) : (
            <>
              <p className="project-note">
                {t('分段原件对照；以下不是全文件差异。两侧按各自字节范围连续翻阅。')}
              </p>
              <div className="comparison-columns">
                {(['BASE', 'HEAD'] as const).map((side) => {
                  const page = pages[side],
                    label = side === 'BASE' ? t('导入快照') : t('当前工作副本');
                  return (
                    <section key={side} aria-label={label}>
                      <div className="comparison-source">
                        <strong>{label}</strong>
                        <code>{page.artifactHash ?? t('不存在')}</code>
                      </div>
                      <div className="comparison-page-controls">
                        <span>
                          {page.missing
                            ? t('不存在')
                            : page.fileBytes === 0
                              ? t('空文件 · 0 bytes')
                              : t('字节 {start}–{end} / {total}', {
                                  start: page.offsetBytes,
                                  end: page.offsetBytes + page.bytesRead,
                                  total: page.fileBytes,
                                })}
                        </span>
                        <button
                          className="text-button"
                          disabled={!!loading || !previousOffsets[side].length}
                          aria-label={t('读取{label}上一段', { label })}
                          onClick={() => void navigate(side, true)}
                        >
                          {t('← 上一段')}
                        </button>
                        <button
                          className="text-button"
                          disabled={!!loading || page.nextOffsetBytes === null}
                          aria-label={t('读取{label}下一段', { label })}
                          onClick={() => void navigate(side)}
                        >
                          {loading === side
                            ? t('读取中…')
                            : page.nextOffsetBytes === null
                              ? t('已到末尾')
                              : t('下一段 →')}
                        </button>
                      </div>
                      {page.missing ? (
                        <p className="comparison-empty">{t('此版本中不存在该文件')}</p>
                      ) : page.fileBytes === 0 ? (
                        <p className="comparison-empty">{t('空文件 · 0 bytes')}</p>
                      ) : (
                        <pre tabIndex={0}>{page.text}</pre>
                      )}
                    </section>
                  );
                })}
              </div>
            </>
          )
        }
      />
    </aside>
  );
}

function WorkingCopyIdentity({ workspace }: { workspace: NonNullable<UserTaskView['workspace']> }) {
  return (
    <details className="project-identity">
      <summary>{t('版本标识与累计写入')}</summary>
      <dl className="project-facts">
        <div>
          <dt>{t('项目工作区')}</dt>
          <dd>{workspace.id}</dd>
        </div>
        {workspace.rootPath && (
          <div>
            <dt>{t('项目目录')}</dt>
            <dd>{workspace.rootPath}</dd>
          </div>
        )}
        <div>
          <dt>{t('版本哈希')}</dt>
          <dd>{workspace.revisionHash}</dd>
        </div>
        <div>
          <dt>{t('来源快照')}</dt>
          <dd>{workspace.baseSnapshotId}</dd>
        </div>
        <div>
          <dt>{t('累计写入')}</dt>
          <dd>
            {projectBytes(workspace.writtenBytesUsed)} · {t('已预留')}{' '}
            {projectBytes(workspace.writtenBytesReserved)}
          </dd>
        </div>
      </dl>
    </details>
  );
}
