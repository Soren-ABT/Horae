import { useState } from 'react';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { ConnectionSummary } from '../shared/types.js';
import { ModelConfigurationForm } from './model-task.js';
import { budgetAmount, collaborationPhaseLabels } from './presentation.js';
import { CollaborationHistory } from './collaboration-history.js';
export { collaborationPhaseLabels } from './presentation.js';
const phaseLabels = collaborationPhaseLabels;
export function TaskCollaboration({
  task,
  connections,
  busy,
  perform,
  onArtifact,
  open,
  onOpenChange,
}: {
  task: UserTaskView;
  connections: ConnectionSummary[];
  busy: string;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
  onArtifact: (hash: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const plan = task.collaboration;
  const [rounds, setRounds] = useState(String(plan?.rounds ?? 1));
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const ref = { taskId: task.view.task.id, expectedRevision: task.view.task.revision };
  return (
    <section className="task-collaboration" aria-label="额外审阅">
      {plan && (
        <div className="collaboration-status">
          <div>
            <strong>{phaseLabels[plan.state.phase]}</strong>
            <span>
              第 {plan.state.round} / {plan.rounds} 轮 · 接续 {plan.state.generation}
            </span>
          </div>
          <p>
            {plan.primary.modelBinding.model} <span>主执行</span> <span aria-hidden="true">↔</span>{' '}
            {plan.reviewer.modelBinding.model} <span>审阅</span>
          </p>
          {plan.state.phase !== 'COMPLETE' && (
            <p className="collaboration-budget">
              后续阶段保护 {budgetAmount(task.view, plan.protectedTailMicroUsd)} · 下一步至少需要{' '}
              {budgetAmount(task.view, plan.requiredBudgetMicroUsd)}
            </p>
          )}
          {plan.primary.modelBinding.provider === plan.reviewer.modelBinding.provider &&
            plan.primary.modelBinding.model === plan.reviewer.modelBinding.model && (
              <small>同模型复核</small>
            )}
        </div>
      )}
      <details open={open} onToggle={(event) => onOpenChange(event.currentTarget.open)}>
        <summary>
          额外审阅 <span>主执行 → 审阅 → 修订</span>
        </summary>
        <div className="collaboration-body">
          <p>
            主执行提交候选后交给审阅模型，再由主执行修订。两者共用任务额度；审阅意见保留来源，最终结果仍需单独验收。
          </p>
          {plan && (
            <>
              <div className="collaboration-receipts">
                <button type="button" onClick={() => onArtifact(plan.configArtifactHash)}>
                  查看配置原件 ↗
                </button>
                <button
                  type="button"
                  disabled={!!busy || !task.allowedActions.configureCollaboration}
                  onClick={() =>
                    void perform('disable-collaboration', () =>
                      window.horae.disableUserCollaboration({
                        ...ref,
                        reason: '用户关闭额外审阅配置。',
                      }),
                    )
                  }
                >
                  关闭额外审阅
                </button>
                <p className="form-note">关闭后保留已有候选、审阅记录和剩余推进授权。</p>
              </div>
              {plan.recentStages.length > 0 && (
                <div className="collaboration-history">
                  <h3>近期审阅记录</h3>
                  {plan.recentStages.map((stage) => (
                    <button
                      type="button"
                      key={stage.id}
                      onClick={() => onArtifact(stage.stageArtifactHash)}
                    >
                      <span>
                        {phaseLabels[stage.phase]} · 第 {stage.round} 轮
                      </span>
                      <small>接续 {stage.generation} · 查看原件 ↗</small>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
          <details
            className="collaboration-history-details"
            open={historyOpen}
            onToggle={(event) => setHistoryOpen(event.currentTarget.open)}
          >
            <summary>全部审阅记录</summary>
            {historyOpen && (
              <CollaborationHistory
                taskId={task.view.task.id}
                currentPlanId={plan?.id ?? null}
                revision={task.view.task.revision}
                onArtifact={onArtifact}
              />
            )}
          </details>
          {!task.allowedActions.configureCollaboration ? (
            <p className="model-reason" role="status">
              先暂停并完成当前调用和工具核对，再调整协作配置。
            </p>
          ) : (
            <>
              <h3>{plan ? '重新配置审阅' : '配置审阅'}</h3>
              <div className="collaboration-primary">
                <span>主执行模型</span>
                <strong>{task.root.modelBinding.model}</strong>
                <small>沿用任务当前模型配置</small>
              </div>
              <div className="form-columns">
                <label>
                  审阅修订轮数
                  <select
                    aria-label="审阅修订轮数"
                    value={rounds}
                    onChange={(event) => setRounds(event.target.value)}
                  >
                    {Array.from({ length: 8 }, (_, index) => (
                      <option key={index + 1} value={index + 1}>
                        {index + 1} 轮
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  审阅配置说明
                  <input
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    maxLength={2048}
                    placeholder="例如：对关键论证进行定向审阅与修订"
                  />
                </label>
              </div>
              <label className="collaboration-confirm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                我确认执行与审阅角色可在本任务中接收历史与获准资料，并共用剩余额度。
              </label>
              <h3>审阅模型配置</h3>
              {connections.length ? (
                <ModelConfigurationForm
                  connections={connections}
                  busy={busy}
                  initialConnectionKey={
                    plan
                      ? JSON.stringify([
                          plan.reviewer.modelBinding.connectionId,
                          plan.reviewer.modelBinding.connectionRevision,
                        ])
                      : ''
                  }
                  fixedBudgetMicroUsd={task.view.budget.limit}
                  fixedBudgetUnit={
                    task.view.task.budgetUnit === 'modelCalls' ? 'modelCalls' : 'microUSD'
                  }
                  canSubmit={confirmed && !!reason.trim()}
                  onConnections={() => onOpenChange(false)}
                  submitLabel="保存审阅配置"
                  onCreate={async ({
                    connectionId,
                    connectionRevision,
                    priceProfile,
                    maxOutputTokens,
                  }) => {
                    await perform('configure-collaboration', async () => {
                      await window.horae.configureUserCollaboration({
                        ...ref,
                        reviewer: {
                          connectionId,
                          connectionRevision,
                          priceProfile,
                          maxOutputTokens,
                        },
                        rounds: Number(rounds),
                        reason: reason.trim(),
                      });
                      setReason('');
                      setConfirmed(false);
                      onOpenChange(false);
                    });
                  }}
                />
              ) : (
                <p className="model-reason">请先在模型设置中保存接续连接。</p>
              )}
            </>
          )}
          <p className="form-note">
            保存后，另行选择单步或有界自动推进。审阅已读取候选，不属于独立求解或自动正确性证明。
          </p>
        </div>
      </details>
    </section>
  );
}
