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
        `无法打开此文件的比较内容：${failure instanceof Error ? failure.message : '读取失败'}。未完整打开的修改不能在此界面批准。`,
      );
    } finally {
      setLoadingPath('');
    }
  };
  return (
    <section className="working-copy-card" aria-label="项目工作区">
      <div className="project-card-heading">
        <div>
          <span className="eyebrow">
            {workspace?.rootPath ? '代码修改 · 项目目录' : '代码修改 · 隔离版本'}
          </span>
          <h2>{workspace?.rootPath ? '项目工作区' : '工作副本'}</h2>
        </div>
        <span className={`status ${reviewed?.decision === 'APPROVE' ? 'positive' : 'neutral'}`}>
          {!workspace
            ? '未启用'
            : workspace.state === 'REVOKED'
              ? '权限已撤销'
              : reviewed?.decision === 'APPROVE'
                ? '当前版本已批准'
                : reviewed?.decision === 'REJECT'
                  ? '待继续改进'
                  : workspace.sequence
                    ? '修改待审阅'
                    : '尚无修改'}
        </span>
      </div>
      {!workspace ? (
        <>
          <p className="project-note">
            在项目目录内直接读取、创建、修改和删除文本文件；每次修改同时保存可审查的前后版本。
          </p>
          <button
            className="text-button"
            disabled={!!busy || !allowedActions.enableWorkspace}
            onClick={() =>
              void perform('workspace-enable', () => window.horae.enableUserWorkspace(ref))
            }
          >
            启用项目编辑
          </button>
          {!allowedActions.enableWorkspace && (
            <p className="project-note">先绑定有效项目快照；任务结束后不能启用编辑。</p>
          )}
        </>
      ) : (
        <>
          <div className="working-copy-version">
            <strong>版本 {workspace.sequence}</strong>
            <code title={workspace.revisionHash}>{workspace.revisionHash.slice(0, 12)}</code>
            <span>权限 v{workspace.authorizationVersion}</span>
          </div>
          <p className="project-note">
            {workspace.rootPath
              ? '修改直接写入项目目录，同时保留每一版的前后原件用于审查与撤销。'
              : '旧版隔离工作副本：修改只保存在版本中，不会写回项目目录。'}
            {workspace.rootPath ? (
              <>
                {' '}
                项目目录：<code title={workspace.rootPath}>{workspace.rootPath}</code>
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
            <summary>历史版本</summary>
            {history?.changeSets.length ? (
              history.changeSets.map((set) => (
                <div key={set.revisionHash} className="working-copy-history">
                  <span>
                    版本 {set.sequence} · {set.files.length} 个文件
                    {set.hiddenFiles ? `（另有 ${set.hiddenFiles} 个）` : ''}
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
                    恢复
                  </button>
                </div>
              ))
            ) : (
              <p className="project-note">还没有可恢复的历史版本。</p>
            )}
          </details>
          <div className="project-actions">
            <button
              className="text-button"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? '收起修改清单' : '查看修改与原件'}{' '}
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
                添加目录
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
                撤销工作副本权限
              </button>
            ) : (
              <button
                className="text-button"
                disabled={!!busy || !allowedActions.enableWorkspace}
                onClick={() =>
                  void perform('workspace-enable', () => window.horae.enableUserWorkspace(ref))
                }
              >
                重新启用工作副本
              </button>
            )}
          </div>
          {open && (
            <div className="working-copy-changes">
              {loading && (
                <p className="project-note" role="status">
                  正在读取版本差异…
                </p>
              )}
              {page && !currentPage && (
                <p className="model-reason" role="alert">
                  工作副本版本已经变化，请等待当前版本重新载入。
                </p>
              )}
              {currentPage && (
                <>
                  <div className="working-copy-summary">
                    <strong>相对导入快照 · {page.totalChanges} 个文件变化</strong>
                    <span>
                      已完整打开 {inspected.size} / {page.totalChanges}
                    </span>
                  </div>
                  {page.totalChanges === 0 ? (
                    <p className="working-copy-empty">
                      工作副本与导入快照相同。模型编辑后，变更文件和前后原件会出现在这里。
                    </p>
                  ) : (
                    <ul className="working-copy-files">
                      {page.changes.map((change) => (
                        <li key={change.path}>
                          <span
                            className={`change-kind ${!change.beforeHash ? 'created' : !change.afterHash ? 'deleted' : 'modified'}`}
                          >
                            {changeLabel(change)}
                          </span>
                          <div>
                            <strong>{change.path}</strong>
                            <small>
                              {change.beforeHash?.slice(0, 10) ?? '不存在'} →{' '}
                              {change.afterHash?.slice(0, 10) ?? '已删除'}
                            </small>
                          </div>
                          <button
                            className="text-button"
                            aria-label={`比较工作副本文件 ${change.path}`}
                            disabled={!!busy || !!loadingPath}
                            onClick={(event) => void preview(change, event.currentTarget)}
                          >
                            {loadingPath === change.path
                              ? '读取中…'
                              : inspected.has(change.path)
                                ? '再次比较'
                                : '比较原件'}{' '}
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
                        回到首批修改
                      </button>
                      <span>每页最多 50 项</span>
                      <button
                        className="text-button"
                        disabled={loading || !page.hasMore || !page.nextAfterPath}
                        onClick={() => setAfterPath(page.nextAfterPath ?? undefined)}
                      >
                        后 50 项 →
                      </button>
                    </div>
                  )}
                  {page.totalChanges > 0 && (
                    <div className="working-copy-review">
                      <p className="project-note">
                        批准前，请打开全部变更文件的前后原件；较长文件需要逐段翻阅。新的修改会使当前审查失效；这不会完成任务，也不会执行代码。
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
                          批准此工作副本版本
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
                          退回继续改进
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          <details className="project-identity">
            <summary>版本标识与累计写入</summary>
            <dl className="project-facts">
              <div>
                <dt>项目工作区</dt>
                <dd>{workspace.id}</dd>
              </div>
              {workspace.rootPath && (
                <div>
                  <dt>项目目录</dt>
                  <dd>{workspace.rootPath}</dd>
                </div>
              )}
              <div>
                <dt>版本哈希</dt>
                <dd>{workspace.revisionHash}</dd>
              </div>
              <div>
                <dt>来源快照</dt>
                <dd>{workspace.baseSnapshotId}</dd>
              </div>
              <div>
                <dt>累计写入</dt>
                <dd>
                  {projectBytes(workspace.writtenBytesUsed)} · 已预留{' '}
                  {projectBytes(workspace.writtenBytesReserved)}
                </dd>
              </div>
            </dl>
          </details>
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
  page.missing ? '不存在' : page.fileBytes === 0 ? '空文件 · 0 bytes' : `${page.fileBytes} bytes`;
const byteRange = (page: WorkspaceFilePage) =>
  page.missing
    ? '此版本中不存在该文件'
    : `字节 ${page.offsetBytes}–${page.offsetBytes + page.bytesRead} / ${page.fileBytes}`;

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
      setError(failure instanceof Error ? failure.message : '无法读取下一段');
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
      <PanelResizeHandle resize={resize} label="调整变更阅读器宽度" />
      <header>
        <div>
          <span className="eyebrow">
            {changeLabel(change)} · {fullComparison ? '完整文本原件比较' : '文本原件逐段比较'}
          </span>
          <h2 id="comparison-title">{change.path}</h2>
          <p>
            比较基线为导入快照和当前工作副本。
            {fullComparison
              ? '两侧完整原件已打开，差异阅读不代表执行或验证通过。'
              : '每侧按字节连续翻页；两侧完整打开后计入审阅清单。'}
          </p>
        </div>
        <button className="icon-button" autoFocus aria-label="关闭文件比较" onClick={onClose}>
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
          { label: '工作副本', value: comparison.after.workspaceId },
          { label: '当前版本', value: comparison.after.revisionHash },
          { label: '比较基线', value: '导入快照 BASE → 当前工作副本 HEAD' },
          { label: '导入快照文件', value: fileState(pages.BASE) },
          { label: 'BASE SHA-256', value: pages.BASE.artifactHash ?? '不存在' },
          { label: 'BASE 当前范围', value: byteRange(pages.BASE) },
          { label: '工作副本文件', value: fileState(pages.HEAD) },
          { label: 'HEAD SHA-256', value: pages.HEAD.artifactHash ?? '不存在' },
          { label: 'HEAD 当前范围', value: byteRange(pages.HEAD) },
        ]}
        changes={
          fullComparison ? (
            <>
              <p className="project-note">
                {changeLabel(change)} · 导入快照：{fileState(comparison.before)}；当前工作副本：
                {fileState(comparison.after)}。以下是完整文件的文本差异。
              </p>
              <DocumentDiff before={comparison.before.text} after={comparison.after.text} />
            </>
          ) : (
            <>
              <p className="project-note">
                分段原件对照；以下不是全文件差异。两侧按各自字节范围连续翻阅。
              </p>
              <div className="comparison-columns">
                {(['BASE', 'HEAD'] as const).map((side) => {
                  const page = pages[side],
                    label = side === 'BASE' ? '导入快照' : '当前工作副本';
                  return (
                    <section key={side} aria-label={label}>
                      <div className="comparison-source">
                        <strong>{label}</strong>
                        <code>{page.artifactHash ?? '不存在'}</code>
                      </div>
                      <div className="comparison-page-controls">
                        <span>
                          {page.missing
                            ? '不存在'
                            : page.fileBytes === 0
                              ? '空文件 · 0 bytes'
                              : `字节 ${page.offsetBytes}–${page.offsetBytes + page.bytesRead} / ${page.fileBytes}`}
                        </span>
                        <button
                          className="text-button"
                          disabled={!!loading || !previousOffsets[side].length}
                          aria-label={`读取${label}上一段`}
                          onClick={() => void navigate(side, true)}
                        >
                          ← 上一段
                        </button>
                        <button
                          className="text-button"
                          disabled={!!loading || page.nextOffsetBytes === null}
                          aria-label={`读取${label}下一段`}
                          onClick={() => void navigate(side)}
                        >
                          {loading === side
                            ? '读取中…'
                            : page.nextOffsetBytes === null
                              ? '已到末尾'
                              : '下一段 →'}
                        </button>
                      </div>
                      {page.missing ? (
                        <p className="comparison-empty">此版本中不存在该文件</p>
                      ) : page.fileBytes === 0 ? (
                        <p className="comparison-empty">空文件 · 0 bytes</p>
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
