import { statusCopy } from './side-panel-types.js';
import { AgentMark } from './agent-mark.js';
import type { usePlanPanelController } from './plan-panel-controller.js';
import { TaskPlanPanel } from '../../task-plan-panel.js';
export type PlanPanelViewProps = ReturnType<typeof usePlanPanelController>;
export function PlanPanelView({
  task,
  steps,
  onAgents,
  onSubagents,
  cluster,
  plan,
  error,
}: PlanPanelViewProps) {
  return (
    <div className="side-plan">
      <div className="side-plan-scroll">
        <header className="side-plan-head">
          {plan && (
            <span className="side-eyebrow">{plan.strategy === 'ULTRA' ? 'Ultra' : '协作'}</span>
          )}
          <h2>{plan ? '实施计划' : '当前计划'}</h2>
        </header>
        <TaskPlanPanel task={task} steps={steps} />
        <section>
          <h3>根目标</h3>
          <p className="side-prose">{task.root.goal}</p>
        </section>
        <section>
          <h3>验收条件</h3>
          <ul className="side-list">
            {task.root.acceptanceCriteria.map((item) => (
              <li key={item.id}>{item.text}</li>
            ))}
          </ul>
        </section>
        {error && (
          <p className="side-muted" role="alert">
            {error}
          </p>
        )}
        {plan ? (
          <>
            <section>
              <h3>角色</h3>
              <div className="side-plan-roles">
                {plan.roles.map((role) => (
                  <div className="side-plan-role" key={role.id}>
                    <AgentMark seed={role.id} />
                    <span>
                      <strong>{role.label}</strong>
                      <small>{role.slot.modelBinding.model}</small>
                    </span>
                  </div>
                ))}
              </div>
            </section>
            <section>
              <h3>工作包</h3>
              {(cluster?.scopes.length ?? 0) === 0 ? (
                <p className="side-muted">还没有派发工作包。</p>
              ) : (
                cluster!.scopes.map((scope) => (
                  <div className="side-plan-scope" key={scope.id}>
                    <span>{statusCopy[scope.state]}</span>
                    <p>{scope.packet.goal}</p>
                  </div>
                ))
              )}
            </section>
            <button type="button" className="side-secondary" onClick={onAgents}>
              打开 Agent 集群控制台
            </button>
          </>
        ) : (
          <button type="button" className="side-secondary" onClick={onSubagents}>
            查看子智能体
          </button>
        )}
      </div>
    </div>
  );
}
