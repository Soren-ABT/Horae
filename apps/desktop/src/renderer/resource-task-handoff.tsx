import { t } from './i18n.js';
import { useState } from 'react';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type {
  ClusterAction,
  ClusterPlan,
  ClusterScope,
} from '../../../../packages/contracts/src/cluster.js';
import type {
  ModelResourceCatalog,
  TaskResourceSnapshot,
} from '../../../../packages/contracts/src/model-resources.js';
import { modes } from './presentation.js';

export function requestModeSwitch(
  task: UserTaskView,
  target: 'SINGLE' | 'ULTRA',
  modelEntryId: string,
) {
  return window.horae.controlTaskArchitecture({
    commandId: crypto.randomUUID(),
    runtime: {
      taskId: task.view.task.id,
      architecture: task.runtime!.binding.architecture,
      implementationVersion: task.runtime!.binding.implementationVersion,
      generation: task.runtime!.binding.generation,
    },
    expectedTaskRevision: task.view.task.revision,
    expectedBindingRevision: task.runtime!.binding.revision,
    action: 'switch_architecture',
    target,
    modelEntryId,
  });
}

export function ResourceTaskHandoff({
  task,
  snapshot,
  busy,
  perform,
  onArtifact,
}: {
  task: UserTaskView;
  snapshot: TaskResourceSnapshot;
  busy: string;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
  onArtifact: (hash: string) => void;
}) {
  const [modelId, setModelId] = useState('');
  const [switchModel, setSwitchModel] = useState('');
  const target = task.runtime?.binding.architecture === 'ULTRA' ? 'SINGLE' : 'ULTRA';
  const switchPool = snapshot.pools.find(
    (p) => p.role === (target === 'ULTRA' ? 'COMMANDER' : snapshot.preferences.executorPool),
  );
  const transition = task.runtime?.architectureSwitch;
  const switching = transition && ['DRAINING', 'BLOCKED'].includes(transition.state);
  const [mode, setMode] = useState<'general' | 'coding' | 'research'>(
    task.view.task.mode === 'reasoning' ? 'general' : task.view.task.mode,
  );
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const pool = snapshot.pools.find(
    (p) =>
      p.role ===
      (snapshot.preferences.strategy === 'ULTRA' ? 'COMMANDER' : snapshot.preferences.executorPool),
  );
  return (
    <section className="task-handoff" aria-label={t('任务模型交接')}>
      {task.runtime && (
        <div className="handoff-body" aria-label={t('切换执行方式')}>
          <strong>
            {t('当前：{mode}', {
              mode: task.runtime.binding.architecture === 'ULTRA' ? 'Ultra' : t('单执行者'),
            })}
          </strong>
          {switching ? (
            <>
              <PendingSwitch task={task} transition={transition} busy={busy} perform={perform} />
            </>
          ) : (
            <>
              <label>
                {t('切换后的{role}', { role: target === 'ULTRA' ? t('指挥者') : t('执行者') })}
                <select
                  aria-label={t('切换后的模型')}
                  value={switchModel}
                  onChange={(e) => setSwitchModel(e.target.value)}
                >
                  <option value="">{t('选择本任务已授权模型')}</option>
                  {switchPool?.members.map((m) => (
                    <option key={m.modelEntryId} value={m.modelEntryId}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={
                  !!busy ||
                  !switchModel ||
                  ['ACCEPTED', 'CANCELLED'].includes(task.view.task.status)
                }
                onClick={() =>
                  void perform('switch-architecture', async () => {
                    await requestModeSwitch(task, target, switchModel);
                    setSwitchModel('');
                  })
                }
              >
                {target === 'ULTRA'
                  ? t('切换为 Ultra')
                  : t('切换为{mode}', { mode: t('单执行者') })}
              </button>
              <small>{t('当前动作完成后切换，保留会话、成果和剩余额度。')}</small>
            </>
          )}
          {transition?.handoffHash && (
            <button
              type="button"
              className="text-button"
              onClick={() => onArtifact(transition.handoffHash!)}
            >
              {t('查看交接记录 ↗')}
            </button>
          )}
        </div>
      )}
      {task.handoff && (
        <div className="handoff-receipt">
          <span>
            {task.handoff.from.modelBinding.model} → {task.handoff.to.modelBinding.model}
          </span>
          <button type="button" onClick={() => onArtifact(task.handoff!.artifactHash)}>
            {t('交接记录 ↗')}
          </button>
        </div>
      )}
      <details>
        <summary>
          {snapshot.preferences.strategy === 'ULTRA' ? t('更换指挥者') : t('更换执行者')}
        </summary>
        <form
          className="handoff-body"
          onSubmit={(event) => {
            event.preventDefault();
            if (!modelId || !reason.trim() || !confirmed) return;
            void perform('resource-root-handoff', async () => {
              await window.horae.handoffTaskModelResources({
                taskId: task.view.task.id,
                expectedRevision: task.view.task.revision,
                modelEntryId: modelId,
                mode,
                reason: reason.trim(),
              });
              setReason('');
              setConfirmed(false);
            });
          }}
        >
          <label>
            {t('工作领域')}
            <select
              aria-label={t('接续工作领域')}
              value={mode}
              onChange={(e) => setMode(e.target.value as typeof mode)}
            >
              {modes.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.title} · {t(item.description)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('接续模型')}
            <select
              aria-label={t('接续模型')}
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
            >
              <option value="">{t('选择本任务已授权模型')}</option>
              {pool?.members.map((member) => (
                <option key={member.modelEntryId} value={member.modelEntryId}>
                  {member.label} · {member.slot.modelBinding.model}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('交接原因')}
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2048} />
          </label>
          <label className="inline-check">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            {t('允许接续模型读取本任务历史和获准资料。')}
          </label>
          <p className="form-note">
            {t('先暂停并收束未决工作。交接保留历史，完成后由你继续推进。')}
          </p>
          <button
            className="primary-button"
            disabled={
              !!busy || !task.allowedActions.migrate || !modelId || !reason.trim() || !confirmed
            }
          >
            {t('保存交接')}
          </button>
        </form>
      </details>
    </section>
  );
}

export function ResourceScopeHandoff({
  scope,
  plan,
  snapshot,
  catalog,
  locked,
  onAction,
}: {
  scope: ClusterScope;
  plan: ClusterPlan;
  snapshot: TaskResourceSnapshot;
  catalog?: ModelResourceCatalog | null;
  locked: boolean;
  onAction: (value: ClusterAction) => void;
}) {
  const [roleId, setRoleId] = useState(scope.roleId);
  const [modelId, setModelId] = useState('');
  const [summary, setSummary] = useState(scope.frontier?.summary ?? scope.packet.goal);
  const [confirmed, setConfirmed] = useState(false);
  const role = plan.roles.find((r) => r.id === roleId);
  const pool = snapshot.pools.find((p) => p.role === role?.resourcePool);
  const obligations = [
    ...new Set([...scope.packet.obligations, ...(scope.frontier?.unresolved ?? [])]),
  ];
  const pending =
    !!scope.pendingJobId ||
    !!scope.pendingToolRequestId ||
    !!scope.reasoningWait ||
    !!scope.usage?.unknown ||
    scope.state === 'RUNNING';
  return (
    <details>
      <summary>{t('交接执行模型')}</summary>
      <form
        className="resource-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!modelId || !summary.trim() || !confirmed || obligations.length > 32) return;
          onAction({
            kind: 'handoff',
            target: scope.id,
            roleId,
            modelId,
            checkpoint: {
              version: 1,
              summary: summary.trim(),
              facts: scope.packet.facts,
              obligations,
              nextSteps: scope.frontier?.nextSteps ?? [],
              artifactHashes: scope.packet.artifactHashes,
              sourceScopeEpoch: scope.epoch,
              workspaceRevisionHash: scope.workspaceRevisionHash,
            },
          });
          setConfirmed(false);
        }}
      >
        <label>
          {t('接续角色')}
          <select
            aria-label={t('工作包接续角色')}
            value={roleId}
            onChange={(e) => {
              setRoleId(e.target.value);
              setModelId('');
            }}
          >
            {plan.roles
              .filter((r) => r.resourcePool)
              .map((r) => (
                <option value={r.id} key={r.id}>
                  {r.label}
                </option>
              ))}
          </select>
        </label>
        <label>
          {t('接续模型')}
          <select
            aria-label={t('工作包接续模型')}
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
          >
            <option value="">{t('选择已授权模型')}</option>
            {pool?.members.map((m) => {
              const model = catalog?.models.find((x) => x.id === m.modelEntryId),
                api = catalog?.connections.find((x) => x.id === m.apiConnectionId);
              const unavailable =
                !!catalog && (!model?.enabled || !api?.enabled || !api?.hasCredential);
              return (
                <option key={m.modelEntryId} value={m.modelEntryId} disabled={unavailable}>
                  {m.label} · {m.slot.modelBinding.model}
                  {unavailable ? t(' · 不可用') : ''}
                </option>
              );
            })}
          </select>
        </label>
        <label>
          {t('交接摘要')}
          <textarea
            aria-label={t('工作包交接摘要')}
            value={summary}
            maxLength={8192}
            rows={2}
            onChange={(e) => setSummary(e.target.value)}
          />
        </label>
        <small>
          {t('保留 {facts} 条事实、{open} 条未完成要求和获准产物。', {
            facts: scope.packet.facts.length,
            open: obligations.length,
          })}
        </small>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          {t('允许接续模型读取此工作包及交接信息。')}
        </label>
        {pending && <p className="form-note">{t('先中断并核对未决调用，再交接。')}</p>}
        <button
          className="primary-button"
          disabled={
            locked ||
            pending ||
            obligations.length > 32 ||
            !modelId ||
            !summary.trim() ||
            !confirmed
          }
        >
          {t('交接工作包')}
        </button>
      </form>
    </details>
  );
}

function PendingSwitch({
  task,
  transition,
  busy,
  perform,
}: {
  task: UserTaskView;
  transition: NonNullable<NonNullable<UserTaskView['runtime']>['architectureSwitch']>;
  busy: string;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
}) {
  return (
    <>
      <p role="status">
        {t('{status}，随后切换为 {mode}。', {
          status:
            transition.state === 'BLOCKED'
              ? t('等待处理未确认的调用或模型状态')
              : t('正在等待当前动作完成'),
          mode: transition.target === 'ULTRA' ? 'Ultra' : t('单执行者'),
        })}
      </p>
      <button
        type="button"
        disabled={!!busy}
        onClick={() =>
          void perform('cancel-architecture-switch', () =>
            window.horae.controlTaskArchitecture({
              commandId: crypto.randomUUID(),
              runtime: {
                taskId: task.view.task.id,
                architecture: task.runtime!.binding.architecture,
                implementationVersion: task.runtime!.binding.implementationVersion,
                generation: task.runtime!.binding.generation,
              },
              expectedTaskRevision: task.view.task.revision,
              expectedBindingRevision: task.runtime!.binding.revision,
              action: 'cancel_architecture_switch',
            }),
          )
        }
      >
        {t('取消切换')}
      </button>
    </>
  );
}
