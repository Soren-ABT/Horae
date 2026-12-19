import { t } from './i18n.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  UserApprovalView,
  ApprovalRequest,
} from '../../../../packages/contracts/src/approval.js';

import { ApprovalFile } from './approval-edit-preview.js';
import { activityNote } from './features/chat/activity-format.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';

export function useTaskApprovals(taskId: string, revision: number) {
  const [view, setView] = useState<UserApprovalView | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const pendingCursor = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      let cursor = pendingCursor.current;
      let next = await window.horae.getUserApprovals({ taskId, afterSequence: cursor, limit: 50 });
      for (
        let pages = 0;
        pages < 64 &&
        next.pendingCount > 0 &&
        !next.requests.some((request) => request.status === 'PENDING') &&
        next.hasMore &&
        next.nextAfterSequence !== null;
        pages++
      ) {
        if (version !== generation.current) return;
        if (next.nextAfterSequence <= cursor) throw new Error(t('审批分页未前进。'));
        cursor = next.nextAfterSequence;
        next = await window.horae.getUserApprovals({ taskId, afterSequence: cursor, limit: 50 });
      }
      if (version === generation.current) {
        pendingCursor.current = cursor;
        setView(next);
        setError('');
      }
    } catch (e) {
      if (version === generation.current)
        setError(e instanceof Error ? e.message : t('审批状态读取失败'));
    }
  }, [taskId]);
  useEffect(() => {
    pendingCursor.current = 0;
    setError('');
    void refresh();
    const unsubscribe = window.horae.onChange(() => void refresh());
    const timer = setInterval(() => void refresh(), 3000);
    return () => {
      generation.current++;
      clearInterval(timer);
      unsubscribe();
    };
  }, [refresh]);
  useEffect(() => {
    void refresh();
  }, [revision, refresh]);
  return { view: view?.policy.taskId === taskId ? view : null, error, refresh };
}
function ApprovalScope({ request, task }: { request: ApprovalRequest; task: UserTaskView }) {
  const { call, sourceOperationId, sourceTurnId } = request.descriptor;
  const message = task.messages.find(
    (entry) =>
      entry.role === 'assistant' &&
      !entry.internal &&
      !entry.historical &&
      !entry.reasoningWorkUnitId &&
      entry.taskId === request.taskId &&
      entry.operationId === sourceOperationId &&
      entry.turnId === sourceTurnId &&
      entry.kind === 'tool',
  );
  const explanation = message && activityNote(message.excerpt);
  const workspace = task.workspace;
  const exact =
    workspace?.state === 'ACTIVE' &&
    workspace.taskId === request.taskId &&
    task.view.task.authorizationVersion === request.authorizationVersion;
  return (
    <>
      {explanation && (
        <span>
          {t('助手说明')} · <bdi>{explanation}</bdi>
        </span>
      )}
      {call.name === 'workspace.edit' && (
        <>
          {exact &&
            (workspace.rootPath ? (
              <small>
                {t('项目目录')} · <bdi>{workspace.rootPath}</bdi>
              </small>
            ) : (
              <small>{t('仅修改隔离工作副本。')}</small>
            ))}
          {exact &&
            workspace.roots
              ?.filter(({ alias }) =>
                call.arguments.edits.some(({ path }) => path.startsWith(alias + '/')),
              )
              .map(({ alias, path }) => (
                <small key={alias}>
                  {alias} · <bdi>{path}</bdi>
                </small>
              ))}
          <small>{t('以下文件变更需要你确认。授权仅限这一次。')}</small>
        </>
      )}
    </>
  );
}

export function ApprovalCard({
  task,
  request,
  pending = 1,
  busy,
  onDecision,
  onDetails,
}: {
  task: UserTaskView;
  request: ApprovalRequest;
  pending?: number;
  busy: boolean;
  onDecision: (decision: 'APPROVE' | 'DENY', reason?: string) => void;
  onDetails?: () => void;
}) {
  const [reason, setReason] = useState('');
  const call = request.descriptor.call;
  const edit = call.name === 'workspace.edit' ? call : null;
  const site =
    call.name === 'browser.control' && call.arguments.command === 'open' ? call.arguments : null;
  const run = call.name === 'workspace.run' ? call : null;
  const transform = call.name === 'objects.transform' ? call : null;
  return (
    <section className="approval-card" aria-label={t('待批准操作')}>
      <div className="approval-card-heading">
        <strong>
          {edit
            ? task.workspace?.rootPath
              ? t('允许修改项目文件？')
              : t('允许修改工作副本？')
            : site
              ? t('允许此任务访问网站？')
              : transform
                ? t('允许运行这次数据处理？')
                : t('允许运行这条命令？')}
        </strong>
        <small>{request.descriptor.scopeId === 'root' ? t('主执行') : t('子 Agent')}</small>
      </div>
      <ApprovalScope request={request} task={task} />
      {edit ? (
        <div className="approval-files">
          {edit.arguments.edits.map((item) => (
            <ApprovalFile
              key={item.path}
              taskId={request.taskId}
              approvalId={request.id}
              edit={item}
            />
          ))}
        </div>
      ) : site ? (
        <p>
          <code>{new URL(site.url).origin}</code>
          {' · '}
          {site.source
            ? { builtin: 'Horae', chrome: 'Chrome', edge: 'Edge' }[site.source]
            : t('任务浏览器')}
        </p>
      ) : run ? (
        <>
          <pre>{run.arguments.argv.map((arg) => JSON.stringify(arg)).join(' ')}</pre>
          <small>
            {t('目录 {directory} · 最长 {seconds} 秒', {
              directory: run.arguments.cwdRelative || '/',
              seconds: run.arguments.timeoutMs / 1000,
            })}
          </small>
        </>
      ) : transform ? (
        <p>
          {transform.arguments.language === 'node' ? 'Node' : 'Python'} ·{' '}
          {t('{inputs} 份输入 · {outputs} 项结果 · 最长 {seconds} 秒', {
            inputs: transform.arguments.inputs.length,
            outputs: transform.arguments.expectedItemIds.length,
            seconds: transform.arguments.timeoutMs / 1000,
          })}
        </p>
      ) : null}
      <details>
        <summary>{t('操作参数')}</summary>
        <pre>{JSON.stringify(call.arguments, null, 2)}</pre>
      </details>
      <details className="approval-feedback">
        <summary>{t('拒绝理由（选填）')}</summary>
        <textarea
          aria-label={t('拒绝理由')}
          rows={2}
          maxLength={2048}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </details>
      <footer>
        <button className="primary-button" disabled={busy} onClick={() => onDecision('APPROVE')}>
          {site ? t('允许此网站') : t('允许这次操作')}
        </button>
        <button
          className="text-button"
          disabled={busy}
          onClick={() => onDecision('DENY', reason.trim())}
        >
          {t('拒绝')}
        </button>
        {pending > 1 && (
          <button className="text-button" onClick={onDetails}>
            {t('另有 {count} 项待批', { count: pending - 1 })}
          </button>
        )}
      </footer>
    </section>
  );
}
export function ApprovalHistory({
  task,
  view,
  onDecision,
  busy,
}: {
  task: UserTaskView;
  view: UserApprovalView;
  onDecision: (request: ApprovalRequest, decision: 'APPROVE' | 'DENY', reason?: string) => void;
  busy: (id: string) => boolean;
}) {
  const [after, setAfter] = useState(0);
  const [page, setPage] = useState(view);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void window.horae
      .getUserApprovals({ taskId: view.policy.taskId, afterSequence: after, limit: 20 })
      .then((result) => {
        if (active) {
          setPage(result);
          setError('');
        }
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : t('审批历史读取失败'));
      });
    return () => {
      active = false;
    };
  }, [view, after]);
  return (
    <section className="approval-history" aria-label={t('工具审批')}>
      <h3>{t('工具动作审批')}</h3>
      <p className="form-note">
        {view.policy.mode === 'ASK'
          ? t('项目范围内直接执行。需要额外授权的操作会提示。')
          : t('在当前授权范围内自动处理审批。')}
      </p>
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {page.requests.map((request) => (
        <details key={request.id}>
          <summary>
            {request.descriptor.call.name} ·{' '}
            {
              {
                PENDING: t('待批准'),
                APPROVED: t('已允许'),
                DENIED: t('已拒绝'),
                STALE: t('已过期'),
                RELEASED: t('已释放'),
              }[request.status]
            }
          </summary>
          {request.status === 'PENDING' ? (
            <ApprovalCard
              task={task}
              request={request}
              busy={busy(request.id)}
              onDecision={(decision, reason) => onDecision(request, decision, reason)}
            />
          ) : (
            <>
              <pre>{JSON.stringify(request.descriptor.call, null, 2)}</pre>
              {(request.decision?.reason || request.reason) && (
                <p>{request.decision?.reason || request.reason}</p>
              )}
            </>
          )}
        </details>
      ))}
      <div className="row-actions">
        <button className="text-button" disabled={after === 0} onClick={() => setAfter(0)}>
          {t('首批审批')}
        </button>
        {page.hasMore && page.nextAfterSequence !== null && (
          <button className="text-button" onClick={() => setAfter(page.nextAfterSequence!)}>
            {t('下一批审批')}
          </button>
        )}
      </div>
    </section>
  );
}
