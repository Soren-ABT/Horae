import { t } from './i18n.js';
import { useState } from 'react';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { ConnectionSummary, Mode } from '../shared/types.js';
import { ModelConfigurationForm } from './model-task.js';
import { modes } from './presentation.js';

function PreviousHandoff({
  handoff,
  onArtifact,
}: {
  handoff: NonNullable<UserTaskView['handoff']>;
  onArtifact: (hash: string) => void;
}) {
  return (
    <div className="handoff-receipt">
      <span>
        {t('最近交接：')}
        {handoff.from.modelBinding.model} → {handoff.to.modelBinding.model}
      </span>
      <button type="button" onClick={() => onArtifact(handoff.artifactHash)}>
        {t('预览交接原件 ↗')}
      </button>
    </div>
  );
}

export function TaskHandoff({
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
  const [mode, setMode] = useState<Mode>(task.view.task.mode);
  const [reason, setReason] = useState('');
  const [consent, setConsent] = useState<number | null>(null);
  const confirmed = task.allowedActions.migrate && task.view.task.revision === consent;
  const setConfirmed = (next: boolean) => setConsent(next ? task.view.task.revision : null);
  return (
    <section className="task-handoff" aria-label={t('模型与模式交接')}>
      {task.handoff && <PreviousHandoff handoff={task.handoff} onArtifact={onArtifact} />}
      <details
        open={open}
        onToggle={(event) => {
          if (!event.currentTarget.open) setConfirmed(false);
          onOpenChange(event.currentTarget.open);
        }}
      >
        <summary>
          {t('模型与模式交接')} <span>{t('同一任务继续推进')}</span>
        </summary>
        <div className="handoff-body">
          <p>
            {t(
              '目标、硬约束、历史、手动授权和已用额度会保留。默认论文服务随模式调整。旧候选与修改审查需要重新确认。',
            )}
          </p>
          {task.collaboration && (
            <p className="form-note">
              {t('旧版审阅已停用。交接后，已有审阅记录仍可在「运行记录」中查阅。')}
            </p>
          )}
          {!task.allowedActions.migrate ? (
            <p className="model-reason" role="status">
              {t('先暂停推进，并完成未决调用和工具核对，再进行交接。')}
            </p>
          ) : (
            <>
              <div className="form-columns">
                <label>
                  {t('接续工作模式')}
                  <select
                    value={mode}
                    onChange={(event) => {
                      setMode(event.target.value as Mode);
                      setConfirmed(false);
                    }}
                  >
                    {mode === 'reasoning' && (
                      <option value="reasoning" disabled>
                        {t('Horae · 历史推理任务')}
                      </option>
                    )}
                    {modes.map((item) => (
                      <option value={item.id} key={item.id}>
                        {item.title} · {t(item.description)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('交接原因')}
                  <input
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    maxLength={2048}
                    placeholder={t('例如：转入实验分析，或更换接续模型')}
                  />
                </label>
              </div>
              {mode === 'reasoning' && (
                <p className="form-note">
                  {t('历史任务可按原模式继续；若要交接，请明确选择 Metis、Hephaestus 或 Horae。')}
                </p>
              )}
              <label className="handoff-confirm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                {t('我确认后续推进可向所选模型发送当前任务历史和获准资料。')}
              </label>
              {!connections.length ? (
                <p className="model-reason">{t('请先在模型设置中保存接续连接。')}</p>
              ) : (
                <ModelConfigurationForm
                  connections={connections}
                  onConnectionChange={() => setConfirmed(false)}
                  busy={busy}
                  initialConnectionKey={JSON.stringify([
                    task.root.modelBinding.connectionId,
                    task.root.modelBinding.connectionRevision,
                  ])}
                  fixedBudgetMicroUsd={task.view.budget.limit}
                  fixedBudgetUnit={
                    task.view.task.budgetUnit === 'modelCalls' ? 'modelCalls' : 'microUSD'
                  }
                  canSubmit={mode !== 'reasoning' && confirmed && !!reason.trim()}
                  onConnections={() => {
                    onOpenChange(false);
                  }}
                  submitLabel={t('保存交接')}
                  onCreate={async ({
                    connectionId,
                    connectionRevision,
                    priceProfile,
                    maxOutputTokens,
                  }) => {
                    if (mode === 'reasoning' || !confirmed || !reason.trim() || busy) return;
                    await perform('migrate-user', async () => {
                      await window.horae.migrateUserTask({
                        taskId: task.view.task.id,
                        expectedRevision: task.view.task.revision,
                        mode,
                        connectionId,
                        connectionRevision,
                        priceProfile,
                        maxOutputTokens,
                        reason: reason.trim(),
                      });
                      setReason('');
                      setConfirmed(false);
                      onOpenChange(false);
                    });
                  }}
                />
              )}
            </>
          )}
          <p className="form-note">{t('原件预览限 256 KiB；完整记录保存在本地内容寻址产物中。')}</p>
        </div>
      </details>
    </section>
  );
}
