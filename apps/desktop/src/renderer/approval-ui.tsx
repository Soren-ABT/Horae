import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  UserApprovalView,
  ApprovalRequest,
} from '../../../../packages/contracts/src/approval.js';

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
        if (next.nextAfterSequence <= cursor) throw new Error('审批分页未前进。');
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
        setError(e instanceof Error ? e.message : '审批状态读取失败');
    }
  }, [taskId]);
  useEffect(() => {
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
  return { view, error, refresh };
}
export function ApprovalCard({
  request,
  pending,
  busy,
  onDecision,
  onDetails,
}: {
  request: ApprovalRequest;
  pending: number;
  busy: boolean;
  onDecision: (decision: 'APPROVE' | 'DENY') => void;
  onDetails: () => void;
}) {
  const call = request.descriptor.call;
  const edit = call.name === 'workspace.edit' ? call : null;
  const run = call.name === 'workspace.run' ? call : null;
  const transform = call.name === 'objects.transform' ? call : null;
  return (
    <section className="approval-card" aria-label="待批准操作">
      <div className="approval-card-heading">
        <strong>
          {edit
            ? '允许修改工作副本？'
            : transform
              ? '允许运行这次数据处理？'
              : '允许运行这条命令？'}
        </strong>
        <small>{request.descriptor.scopeId === 'root' ? '主执行' : '子 Agent'}</small>
      </div>
      {edit ? (
        <ul className="approval-paths">
          {edit.arguments.edits.map((item) => (
            <li key={item.path}>
              <span>
                {{ create: '新增', write: '写入', replace: '替换', delete: '删除' }[item.op]}
              </span>
              <code>{item.path}</code>
            </li>
          ))}
        </ul>
      ) : run ? (
        <>
          <pre>{run.arguments.argv.map((arg) => JSON.stringify(arg)).join(' ')}</pre>
          <small>
            目录 {run.arguments.cwdRelative || '/'} · 最长 {run.arguments.timeoutMs / 1000} 秒
          </small>
        </>
      ) : transform ? (
        <p>
          {transform.arguments.language === 'node' ? 'Node' : 'Python'} ·{' '}
          {transform.arguments.inputs.length} 份输入 · {transform.arguments.expectedItemIds.length}{' '}
          项结果 · 最长 {transform.arguments.timeoutMs / 1000} 秒
        </p>
      ) : null}
      <details>
        <summary>查看具体内容</summary>
        <pre>{JSON.stringify(call.arguments, null, 2)}</pre>
      </details>
      <footer>
        <button className="primary-button" disabled={busy} onClick={() => onDecision('APPROVE')}>
          允许这次操作
        </button>
        <button className="text-button" disabled={busy} onClick={() => onDecision('DENY')}>
          拒绝
        </button>
        {pending > 1 && (
          <button className="text-button" onClick={onDetails}>
            另有 {pending - 1} 项待批
          </button>
        )}
      </footer>
    </section>
  );
}
export function ApprovalHistory({
  view,
  onDecision,
  busy,
}: {
  view: UserApprovalView;
  onDecision: (request: ApprovalRequest, decision: 'APPROVE' | 'DENY') => void;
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
        if (active) setError(e instanceof Error ? e.message : '审批历史读取失败');
      });
    return () => {
      active = false;
    };
  }, [view, after]);
  return (
    <section className="approval-history" aria-label="工具审批">
      <h3>工具动作审批</h3>
      <p className="form-note">
        {view.policy.mode === 'ASK'
          ? '请求批准：写入和执行前逐项确认。'
          : '帮我批准：只在已有任务权限内执行。'}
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
                PENDING: '待批准',
                APPROVED: '已允许',
                DENIED: '已拒绝',
                STALE: '已过期',
                RELEASED: '已释放',
              }[request.status]
            }
          </summary>
          <pre>{JSON.stringify(request.descriptor.call, null, 2)}</pre>
          {request.reason && <p>{request.reason}</p>}
          {request.status === 'PENDING' && (
            <div className="row-actions">
              <button
                className="primary-button"
                disabled={busy(request.id)}
                onClick={() => onDecision(request, 'APPROVE')}
              >
                允许这次操作
              </button>
              <button
                className="text-button"
                disabled={busy(request.id)}
                onClick={() => onDecision(request, 'DENY')}
              >
                拒绝
              </button>
            </div>
          )}
        </details>
      ))}
      <div className="row-actions">
        <button className="text-button" disabled={after === 0} onClick={() => setAfter(0)}>
          首批审批
        </button>
        {page.hasMore && page.nextAfterSequence !== null && (
          <button className="text-button" onClick={() => setAfter(page.nextAfterSequence!)}>
            下一批审批
          </button>
        )}
      </div>
    </section>
  );
}
