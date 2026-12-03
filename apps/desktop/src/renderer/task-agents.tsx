import { useEffect, useState } from 'react';
import type { ReasoningConsumer } from '../../../../packages/contracts/src/reasoning-assist.js';
import type {
  UserClusterView,
  ClusterAction,
  ClusterScope,
} from '../../../../packages/contracts/src/cluster.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { RunPresetVersion } from '../../../../packages/contracts/src/navigation.js';
import { slotInput, collaborationLabels } from './run-presets.js';
import { budgetAmount } from './presentation.js';
import { ResourceScopeHandoff } from './resource-task-handoff.js';
import { UltraGraph, scopeStatusLabel } from './ultra-graph.js';
import type {
  ModelResourceCatalog,
  TaskResourceSnapshot,
} from '../../../../packages/contracts/src/model-resources.js';

const planLabels = { ACTIVE: '已启用', PAUSED: '已暂停', CANCELLED: '已取消', DISABLED: '已停用' };
const reasonLabels: Record<string, string> = {
  APPROVAL_REQUIRED: '等待你批准具体操作',
  USER_INTERRUPTED: '用户已中断此工作包',
  USER_CANCELLED: '用户已取消此工作包',
  DEPENDENCY_WAIT: '等待依赖完成',
  NEEDS_INPUT: '等待补充输入',
  REASONING: '等待推理结果',
  BUDGET_EXHAUSTED: '可用额度不足',
  TURN_LIMIT: '已到轮次上限',
};
export function ScopeStopReason({ scope }: { scope: Pick<ClusterScope, 'state' | 'reason'> }) {
  if (
    !scope.reason ||
    !['WAITING', 'PAUSED', 'BLOCKED', 'FAILED', 'CANCELLED'].includes(scope.state)
  )
    return null;
  return (
    <p className="model-reason" title={scope.reason}>
      {reasonLabels[scope.reason] ?? '工作包已停止推进，可展开查看状态详情。'}
    </p>
  );
}
export function TaskAgents({
  task,
  presets,
  enabled,
  busy,
  perform,
  onArtifact,
  taskResources,
  resources,
  onTaskResources,
  onReasoning,
}: {
  task: UserTaskView;
  presets: RunPresetVersion[];
  enabled: boolean;
  busy: string;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
  onArtifact: (hash: string) => void;
  taskResources?: TaskResourceSnapshot | null;
  resources?: ModelResourceCatalog | null;
  onTaskResources?: (snapshot: TaskResourceSnapshot) => void;
  onReasoning?: (consumer: ReasoningConsumer, label: string) => void;
}) {
  const [cluster, setCluster] = useState<UserClusterView | null>(null);
  const [error, setError] = useState('');
  const [selectedPreset, setSelectedPreset] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [roleId, setRoleId] = useState('');
  const [goal, setGoal] = useState('');
  const [acceptance, setAcceptance] = useState('');
  const [target, setTarget] = useState('');
  const [message, setMessage] = useState('');
  const [selectedScope, setSelectedScope] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void window.horae
      .getUserCluster({ taskId: task.view.task.id, limit: 100 })
      .then((value) => {
        if (current) {
          setCluster(value);
          setError('');
        }
      })
      .catch((e) => {
        if (current) setError(e instanceof Error ? e.message : '无法读取集群');
      });
    return () => {
      current = false;
    };
  }, [task.view.task.id, task.view.task.revision]);
  const plan = cluster?.plan;
  const terminal = ['ACCEPTED', 'CANCELLED'].includes(task.view.task.status);
  const locked = !!busy || terminal;
  const preset = presets.find((item) => item.id === selectedPreset);
  const clusterPresets = presets.filter((item) => item.collaboration.kind === 'ULTRA');
  const action = (value: ClusterAction) => {
    if (!plan || terminal) return;
    void perform('cluster-' + value.kind, async () => {
      const next = await window.horae.userClusterAction({
        id: crypto.randomUUID(),
        taskId: task.view.task.id,
        planId: plan.id,
        ownerEpoch: task.view.task.ownerEpoch,
        scopeId: 'root',
        scopeEpoch: plan.revision,
        action: value,
      });
      setCluster(next);
    });
  };
  return (
    <section className="agent-panel" aria-label="Agent 集群">
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {plan ? (
        <>
          <div className="agent-plan-summary">
            <strong>{plan.strategy === 'ULTRA' ? 'Ultra' : '旧协作'}</strong>
            <span>
              {planLabels[plan.state]} · {cluster?.activeCalls ?? 0} 个调用进行中
            </span>
            <button className="text-button" onClick={() => onArtifact(plan.configArtifactHash)}>
              配置原件 ↗
            </button>
          </div>
          <dl className="compact-facts">
            <div>
              <dt>活跃上限</dt>
              <dd>{plan.maxActive}</dd>
            </div>
            <div>
              <dt>已建工作包</dt>
              <dd>
                {cluster?.scopes.length ?? 0} / {plan.maxScopes}
              </dd>
            </div>
            <div>
              <dt>共享已结</dt>
              <dd>{budgetAmount(task.view, cluster?.budget.spent ?? 0)}</dd>
            </div>
            <div>
              <dt>共享预留</dt>
              <dd>{budgetAmount(task.view, cluster?.budget.reserved ?? 0)}</dd>
            </div>
          </dl>
          <UltraGraph
            scopes={cluster?.scopes ?? []}
            selected={selectedScope}
            onSelect={setSelectedScope}
          />
          <div className="agent-scope-list">
            {cluster?.scopes
              .filter((scope) => scope.id === selectedScope)
              .map((scope) => (
                <article key={scope.id} className="agent-scope">
                  <header>
                    <strong>
                      {plan.roles.find((role) => role.id === scope.roleId)?.label ?? scope.roleId}
                    </strong>
                    <span>{scopeStatusLabel(scope)}</span>
                  </header>
                  <small>
                    {scope.slot.modelBinding.model} · {scope.turnsAllocated} / {scope.maxTurns} 轮
                  </small>
                  <p>{scope.packet.goal}</p>
                  {scope.frontier && <p className="scope-frontier">{scope.frontier.summary}</p>}
                  <ScopeStopReason scope={scope} />
                  <small>
                    已结 {budgetAmount(task.view, scope.usage?.spent ?? 0)} · 预留{' '}
                    {budgetAmount(task.view, scope.usage?.reserved ?? 0)}
                    {scope.usage?.unknown ? ` · 未决 ${scope.usage.unknown}` : ''}
                  </small>
                  {scope.dependencies.length > 0 && (
                    <small>依赖：{scope.dependencies.join('、')}</small>
                  )}
                  <details>
                    <summary>工作包与允许范围</summary>
                    <p>{scope.packet.acceptance.join('\n')}</p>
                    <p>工具：{scope.allowedTools.join('、') || '无'}</p>
                    <p>写路径：{scope.writePaths.join('、') || '无'}</p>
                    <code>
                      {scope.id} · epoch {scope.epoch}
                    </code>
                  </details>
                  <div className="row-actions">
                    {taskResources && onReasoning && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={
                          locked ||
                          !scope.reasoningConsumer ||
                          !!scope.reasoningWait ||
                          !!scope.pendingJobId ||
                          !!scope.pendingToolRequestId
                        }
                        onClick={() =>
                          scope.reasoningConsumer &&
                          onReasoning(scope.reasoningConsumer, scope.packet.goal)
                        }
                      >
                        推理此工作包
                      </button>
                    )}
                    <button className="text-button" onClick={() => setTarget(scope.id)}>
                      消息
                    </button>
                    {!['CLOSED', 'CANCELLED'].includes(scope.state) && (
                      <>
                        <button
                          className="text-button"
                          disabled={locked}
                          onClick={() =>
                            action({
                              kind: 'interrupt',
                              target: scope.id,
                              reason: '用户在Agent面板暂停此工作包。',
                            })
                          }
                        >
                          中断
                        </button>
                        <button
                          className="text-button danger"
                          disabled={locked}
                          onClick={() =>
                            action({
                              kind: 'cancel',
                              target: scope.id,
                              reason: '用户在Agent面板取消此工作包。',
                            })
                          }
                        >
                          取消
                        </button>
                      </>
                    )}
                    {scope.candidate && (
                      <button
                        className="text-button"
                        onClick={() => onArtifact(scope.candidate!.artifactHash)}
                      >
                        查看候选 ↗
                      </button>
                    )}
                  </div>
                  {taskResources && !['CLOSED', 'CANCELLED'].includes(scope.state) && (
                    <ResourceScopeHandoff
                      key={`${scope.id}:${scope.epoch}`}
                      scope={scope}
                      plan={plan}
                      snapshot={taskResources}
                      catalog={resources ?? null}
                      locked={locked}
                      onAction={action}
                    />
                  )}
                  {scope.candidate && !scope.resolution && (
                    <div className="scope-merge">
                      <span>提交候选不代表根任务完成</span>
                      {(['INCLUDE', 'REJECT', 'DEFER'] as const).map((disposition) => (
                        <button
                          key={disposition}
                          className="text-button"
                          disabled={locked}
                          onClick={() =>
                            action({
                              kind: 'merge',
                              scopeId: scope.id,
                              candidateArtifactHash: scope.candidate!.artifactHash,
                              disposition,
                              reason: '用户在Agent面板明确选择' + disposition,
                            })
                          }
                        >
                          {
                            { INCLUDE: '纳入汇合', REJECT: '不采纳', DEFER: '保留争议' }[
                              disposition
                            ]
                          }
                        </button>
                      ))}
                    </div>
                  )}
                  {scope.resolution && (
                    <small>
                      汇合决定：{scope.resolution.disposition} · {scope.resolution.reason}
                    </small>
                  )}
                </article>
              ))}
          </div>
          {target && (
            <form
              className="agent-message-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (message.trim()) {
                  action({
                    kind: 'send',
                    messageId: crypto.randomUUID(),
                    to: target,
                    messageType: 'FOLLOW_UP',
                    informationKind: 'CONSTRAINT',
                    message: message.trim(),
                  });
                  setMessage('');
                }
              }}
            >
              <label>
                向工作包发送消息
                <select
                  aria-label="消息接收工作包"
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                >
                  {cluster?.scopes.map((scope) => (
                    <option value={scope.id} key={scope.id}>
                      {plan.roles.find((role) => role.id === scope.roleId)?.label ?? scope.id}
                    </option>
                  ))}
                </select>
              </label>
              <textarea
                aria-label="Agent 消息"
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                maxLength={8192}
                rows={2}
              />
              <button className="primary-button" disabled={locked || !message.trim()}>
                发送消息
              </button>
            </form>
          )}
          <details className="agent-dispatch">
            <summary>派发工作包</summary>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const role = plan.roles.find((item) => item.id === roleId);
                const criteria = task.root.acceptanceCriteria.map((item) => item.id);
                const lines = acceptance
                  .split('\n')
                  .map((x) => x.trim())
                  .filter(Boolean);
                if (role && goal.trim() && lines.length && criteria.length) {
                  action({
                    kind: 'spawn',
                    scopeId: crypto.randomUUID(),
                    roleId: role.id,
                    packet: {
                      goal: goal.trim(),
                      criterionIds: criteria,
                      acceptance: lines,
                      facts: [],
                      obligations: [],
                      artifactHashes: [],
                    },
                    dependencies: [],
                  });
                  setGoal('');
                  setAcceptance('');
                }
              }}
            >
              <label>
                执行角色
                <select value={roleId} onChange={(e) => setRoleId(e.target.value)}>
                  <option value="">选择已冻结角色</option>
                  {plan.roles.map((role) => (
                    <option value={role.id} key={role.id}>
                      {role.label} · {role.slot.modelBinding.model}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                明确目标
                <textarea
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  rows={3}
                  maxLength={8192}
                />
              </label>
              <label>
                验收要求（每行一项）
                <textarea
                  value={acceptance}
                  onChange={(e) => setAcceptance(e.target.value)}
                  rows={3}
                  maxLength={8192}
                />
              </label>
              <button
                className="primary-button"
                disabled={
                  !!busy || plan.state !== 'ACTIVE' || !roleId || !goal.trim() || !acceptance.trim()
                }
              >
                派发
              </button>
            </form>
          </details>
          <details>
            <summary>通信记录</summary>
            {cluster?.messages.map((item) => (
              <article className="agent-message-record" key={item.id}>
                <small>
                  {item.from} → {item.to} · {item.type} · {item.status}
                </small>
                <p>{item.message}</p>
                <button className="text-button" onClick={() => onArtifact(item.artifactHash)}>
                  原件 ↗
                </button>
              </article>
            ))}
            {cluster?.hasMore && (
              <p className="form-note">当前显示本页记录；完整历史仍保存在内核。</p>
            )}
          </details>
          {!taskResources && (
            <button
              className="text-button"
              disabled={locked || !task.allowedActions.configureCollaboration}
              onClick={() =>
                void perform('disable-cluster', () =>
                  window.horae.disableUserCluster({
                    taskId: task.view.task.id,
                    expectedRevision: task.view.task.revision,
                    reason: '用户明确关闭集群，保留历史。',
                  }),
                )
              }
            >
              停用集群配置
            </button>
          )}
        </>
      ) : (
        <p className="form-note">当前任务采用单执行者。新聊天可选择 Ultra。</p>
      )}
      {taskResources ? (
        <details>
          <summary>本任务可用模型</summary>
          <div className="resource-member-info">
            {taskResources.pools
              .filter((pool) => pool.members.length)
              .map((pool) => (
                <p key={pool.role}>
                  {
                    {
                      LARGE_EXECUTOR: '大执行者',
                      SMALL_EXECUTOR: '小执行者',
                      COMMANDER: '指挥者',
                      REASONING: '推理',
                      CONTEXT: '上下文',
                      EMBEDDING: '语义检索',
                      VISION: '文档视觉',
                    }[pool.role]
                  }
                  ：{pool.members.map((member) => member.label).join('、')}
                </p>
              ))}
          </div>
          {resources && resources.revision !== taskResources.catalogRevision && (
            <>
              <p className="form-note">
                应用当前设置后，新增模型可读取本任务获准资料。已有工作继续使用原模型。
              </p>
              <button
                type="button"
                className="text-button"
                disabled={locked || !task.allowedActions.configureCollaboration}
                onClick={() =>
                  void perform('refresh-task-resources', async () => {
                    const next = await window.horae.refreshTaskModelResources({
                      taskId: task.view.task.id,
                      expectedRevision: task.view.task.revision,
                      expectedResourcesRevision: resources.revision,
                    });
                    onTaskResources?.(next);
                  })
                }
              >
                更新本任务可用模型
              </button>
            </>
          )}
        </details>
      ) : (
        <details>
          <summary>{plan ? '变更集群配置' : '应用集群运行预设'}</summary>
          {!enabled ? (
            <p className="model-reason">真实集群执行尚未通过当前版本验收。</p>
          ) : (
            <>
              <label>
                运行预设
                <select value={selectedPreset} onChange={(e) => setSelectedPreset(e.target.value)}>
                  <option value="">选择多模型预设</option>
                  {clusterPresets.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {collaborationLabels[item.collaboration.kind]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="inline-check">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                允许冻结的角色模型读取本任务历史和获准资料，共享剩余额度。
              </label>
              <button
                className="primary-button"
                disabled={
                  !!busy || !confirmed || !preset || !task.allowedActions.configureCollaboration
                }
                onClick={() => {
                  if (
                    !preset ||
                    (preset.collaboration.kind !== 'DELEGATED' &&
                      preset.collaboration.kind !== 'ULTRA')
                  )
                    return;
                  const { roles, ...limits } = preset.collaboration.cluster;
                  void perform('configure-cluster', () =>
                    window.horae.configureUserCluster({
                      taskId: task.view.task.id,
                      expectedRevision: task.view.task.revision,
                      ...limits,
                      roles: roles.map(({ slot, ...role }) => ({
                        ...role,
                        model: slotInput(slot),
                      })),
                      reason: '用户应用已确认的运行预设 ' + preset.name + ' v' + preset.revision,
                    }),
                  );
                }}
              >
                保存集群配置
              </button>
            </>
          )}
        </details>
      )}
    </section>
  );
}
