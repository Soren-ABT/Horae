import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
const owners: Record<string, string> = {
  ROOT: '主线负责',
  WORK: '已分配',
  DEFERRED: '暂缓',
  UNASSIGNED: '未分配',
};
const actions: Record<string, string> = {
  PLAN: '补全计划',
  READ: '补充资料或解决前提冲突',
  INTEGRATE: '汇合结果',
  VERIFY_BEFORE_DELIVERY: '交付前验证组合',
  DELIVER_OR_IMPROVE: '组合检查已通过，可交付或继续改进',
  CONTINUE: '继续推进',
  STOP: '停止新增工作，保留成果',
};
export function CoordinationStatus({
  task,
  openArtifact,
}: {
  task: UserTaskView;
  openArtifact: (hash: string) => void;
}) {
  const view = task.coordination;
  if (!view?.enabled && !view?.plan) return null;
  return (
    <details className="candidate-review" aria-label="任务义务与验证">
      <summary>
        任务义务与验证 · {view.coverage.filter((c) => c.owner !== 'UNASSIGNED').length}/
        {view.coverage.length} 已安排
      </summary>
      <p>
        {actions[view.nextAction] ?? view.nextAction}
        {view.stale ? ' · 输入已变化，需要更新计划' : ''}
      </p>
      {view.clock.remainingMs !== null && (
        <p>共同剩余时间：{Math.ceil(view.clock.remainingMs / 60000)} 分钟</p>
      )}
      <ul>
        {view.coverage.map((c) => (
          <li key={c.criterionId}>
            {c.criterionId}：{owners[c.owner] ?? c.owner}
            {c.workIds.length ? `（${c.workIds.join('、')}）` : ''}；语义结果以候选验证回执为准
          </li>
        ))}
      </ul>
      {view.conflicts.map((c) => (
        <p key={c.scopeId} role="status">
          {c.scopeId}：{c.reason}
        </p>
      ))}
      {view.plan?.composition.map((c) => (
        <p key={c.id}>组合检查：{c.description}</p>
      ))}
      {view.checks?.map((c) => (
        <p key={c.id}>
          {c.id}：
          {
            { NOT_CHECKED: '未检查', PASS: '通过', FAIL: '失败', INCONCLUSIVE: '证据不足' }[
              c.status
            ]
          }{' '}
          · {c.diagnostic}
          {c.reportHash && (
            <button className="text-button" onClick={() => openArtifact(c.reportHash!)}>
              检查原件
            </button>
          )}
        </p>
      ))}
      {view.plan && (
        <button className="text-button" onClick={() => openArtifact(view.plan!.version)}>
          读取完整计划
        </button>
      )}
      <details>
        <summary>耗时与比较依据</summary>
        <pre>{JSON.stringify({ timing: view.timing, comparisons: view.comparisons }, null, 2)}</pre>
      </details>
    </details>
  );
}
