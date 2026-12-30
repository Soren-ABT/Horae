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
import type { WorkMode } from './presentation.js';
import { TaskModeChoice } from './task-mode.js';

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

type HandoffProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  task: UserTaskView;
  snapshot: TaskResourceSnapshot;
  busy: string;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
  onArtifact: (hash: string) => void;
};

export function ResourceTaskHandoff(props: HandoffProps) {
  const { task, snapshot, busy, perform, onArtifact } = props;
  const [switchModel, setSwitchModel] = useState('');
  const target = task.runtime?.binding.architecture === 'ULTRA' ? 'SINGLE' : 'ULTRA';
  const switchPool = snapshot.pools.find(
    (p) => p.role === (target === 'ULTRA' ? 'COMMANDER' : snapshot.preferences.executorPool),
  );
  const transition = task.runtime?.architectureSwitch;
  const switching = transition && ['DRAINING', 'BLOCKED'].includes(transition.state);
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
      <ResourceModeForm
        key={JSON.stringify([
          task.view.task.id,
          task.root.modelBinding.revision,
          task.view.task.mode,
          snapshot.artifactHash,
        ])}
        {...props}
      />
    </section>
  );
}

function ResourceModeForm({ task, snapshot, busy, perform, open, onOpenChange }: HandoffProps) {
  const current = task.view.task.mode;
  const [mode, setMode] = useState<WorkMode | null>(current === 'reasoning' ? null : current);
  const [modelId, setModelId] = useState('');
  const [reason, setReason] = useState('');
  const [consent, setConsent] = useState<number | null>(null);
  const { revision, status } = task.view.task;
  const ready = task.allowedActions.migrate;
  const locked = !!busy || !ready;
  const confirmed = ready && consent === revision;
  const commander = snapshot.preferences.strategy === 'ULTRA';
  const pool = snapshot.pools.find(
    ({ role }) => role === (commander ? 'COMMANDER' : snapshot.preferences.executorPool),
  );
  const members = pool?.members ?? [];
  const selected = members.find((member) => member.modelEntryId === modelId);
  const canSave = !locked && confirmed && !!mode && !!selected && !!reason.trim();
  return (
    <details
      open={open}
      onToggle={(event) => {
        if (!event.currentTarget.open) setConsent(null);
        onOpenChange(event.currentTarget.open);
      }}
    >
      <summary>
        {t('模型与模式交接')} <span>{commander ? t('更换指挥者') : t('更换执行者')}</span>
      </summary>
      <form
        className="handoff-body"
        onSubmit={(event) => {
          event.preventDefault();
          if (!mode || !canSave) return;
          const summary = event.currentTarget.parentElement?.querySelector('summary');
          void perform('resource-root-handoff', async () => {
            await window.horae.handoffTaskModelResources({
              taskId: task.view.task.id,
              expectedRevision: revision,
              modelEntryId: modelId,
              mode,
              reason: reason.trim(),
            });
            setReason('');
            setConsent(null);
            onOpenChange(false);
            if (
              document.activeElement === document.body ||
              summary?.parentElement?.contains(document.activeElement)
            )
              summary?.focus({ preventScroll: true });
          });
        }}
      >
        <TaskModeChoice
          current={current}
          value={mode}
          disabled={locked}
          onChange={(next) => {
            setMode(next);
            setConsent(null);
          }}
        />
        {!ready ? (
          <p className="model-reason" role="status">
            {['ACCEPTED', 'CANCELLED'].includes(status)
              ? t('已结束的对话无法交接。')
              : t('先暂停推进，并完成未决调用和工具核对，再进行交接。')}
          </p>
        ) : (
          !mode && <p className="form-note">{t('先选择接续的工作模式。')}</p>
        )}
        <label>
          {t('接续模型')}
          <select
            aria-label={t('接续模型')}
            value={modelId}
            disabled={locked}
            onChange={(e) => {
              setModelId(e.target.value);
              setConsent(null);
            }}
          >
            <option value="">{t('选择本任务已授权模型')}</option>
            {members.map((member) => {
              const model = member.slot.modelBinding.model;
              const ambiguous = members.some(
                (other) =>
                  other !== member &&
                  other.label === member.label &&
                  other.slot.modelBinding.model === model,
              );
              return (
                <option key={member.modelEntryId} value={member.modelEntryId}>
                  {member.label}
                  {model !== member.label ? ' · ' + model : ''}
                  {ambiguous ? ' · ' + member.modelEntryId : ''}
                </option>
              );
            })}
          </select>
        </label>
        <label>
          {t('交接原因')}
          <input
            value={reason}
            disabled={locked}
            onChange={(e) => setReason(e.target.value)}
            maxLength={2048}
            placeholder={t('例如：转入实验分析，或更换接续模型')}
          />
        </label>
        <p className="form-note">
          {t(
            '目标、硬约束、历史、手动授权和已用额度会保留。默认论文服务随模式调整。旧候选与修改审查需要重新确认。',
          )}
        </p>
        <label className="handoff-confirm">
          <input
            type="checkbox"
            disabled={locked || !selected || !mode}
            checked={confirmed}
            onChange={(e) => setConsent(e.target.checked ? revision : null)}
          />
          {t('允许接续模型读取本任务历史和获准资料。')}
        </label>
        <button className="primary-button" disabled={!canSave}>
          {t('保存交接')}
        </button>
      </form>
    </details>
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
