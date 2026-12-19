import { t } from '../../i18n.js';
import { useId, useState, type FormEvent } from 'react';
import {
  DiscussionMaximumSchema,
  DiscussionCapacity,
  configuredDiscussionLimit,
  ReasoningDiscussionDefaultRounds,
  type ReasoningDefaults,
} from '../../../../../../packages/contracts/src/reasoning-dialogue.js';
import type { AppController } from '../../app.js';
import { useReasoningPolicy } from '../../reasoning-policy-ui.js';
import { Segmented, SettingsCard, SettingsPage, SettingsRow } from '../../ui/index.js';

const defaults: ReasoningDefaults = {
  mode: 'MANUAL',
  maxDiscussionRounds: ReasoningDiscussionDefaultRounds,
};
const modes = [
  { value: 'MANUAL', label: '手动' },
  { value: 'AUTO', label: '自动' },
  { value: 'OFF', label: '关闭' },
] as const;
const scopes = [
  { value: 'default', label: '新会话默认' },
  { value: 'current', label: '当前会话' },
] as const;
const modeNotes = { MANUAL: '由你发起', AUTO: '允许主会话按需发起，也可手动', OFF: '停止发起推理' };

type Props = Pick<AppController, 'resources' | 'setResources' | 'userTask' | 'selected'>;

export function ReasoningSettings({ resources, setResources, userTask, selected }: Props) {
  const [scope, setScope] = useState<'default' | 'current'>('default');
  const task = userTask?.view.task;
  const current =
    task && task.id === selected && !['ACCEPTED', 'CANCELLED'].includes(task.status) ? task : null;
  return (
    <SettingsPage title={t('深入推理')}>
      {(current || scope === 'current') && (
        <SettingsCard>
          <SettingsRow
            label={t('应用范围')}
            control={
              <Segmented
                label={t('应用范围')}
                options={scopes.map((option) => ({ ...option, label: t(option.label) }))}
                value={scope}
                onChange={setScope}
              />
            }
          />
        </SettingsCard>
      )}
      {scope === 'current' ? (
        current ? (
          <CurrentReasoningSettings
            key={current.id}
            taskId={current.id}
            revision={current.revision}
          />
        ) : (
          <p className="st-section-desc" role="status">
            {t('当前会话暂不可配置。')}
          </p>
        )
      ) : resources ? (
        <ReasoningPreferencesForm
          key="default"
          saved={resources.preferences.reasoning ?? defaults}
          onSave={async (reasoning) => {
            const { revision, ...preferences } = resources.preferences;
            const next = await window.horae.saveResourcePreferences({
              ...preferences,
              expectedRevision: revision,
              reasoning,
            });
            setResources((value) => (value && value.revision > next.revision ? value : next));
          }}
        />
      ) : (
        <p className="st-section-desc" role="status">
          {t('读取中…')}
        </p>
      )}
    </SettingsPage>
  );
}

function CurrentReasoningSettings({ taskId, revision }: { taskId: string; revision: number }) {
  const { data, error } = useReasoningPolicy(taskId, revision);
  const [updated, setUpdated] = useState<typeof data>(null);
  const current =
    updated && (!data || updated.policy.revision > data.policy.revision) ? updated : data;
  if (!current) {
    return error ? (
      <p className="st-section-desc" role="alert">
        {error}
      </p>
    ) : (
      <p className="st-section-desc" role="status">
        {t('读取中…')}
      </p>
    );
  }
  const { policy, view } = current;
  const save = async ({ mode, maxDiscussionRounds }: ReasoningDefaults) => {
    const next = await window.horae.configureUserReasoningPolicy({
      taskId,
      expectedRevision: view.task.revision,
      mode,
      dialogue: {
        enabled: mode === 'AUTO',
        maxDiscussionRounds,
        ...(policy.dialogue?.maxCalls === undefined ? {} : { maxCalls: policy.dialogue.maxCalls }),
        ...(policy.dialogue?.maxBudgetMicroUsd === undefined
          ? {}
          : { maxBudgetMicroUsd: policy.dialogue.maxBudgetMicroUsd }),
      },
      reason: '用户更新当前会话的深入推理设置',
    });
    setUpdated(next);
  };
  return (
    <ReasoningPreferencesForm
      saved={{
        mode: policy.mode,
        maxDiscussionRounds: configuredDiscussionLimit(policy.dialogue),
      }}
      needsSave={policy.dialogue?.maxDiscussionRounds === undefined && policy.mode === 'AUTO'}
      onSave={save}
    />
  );
}

function ReasoningPreferencesForm({
  saved,
  needsSave = false,
  onSave,
}: {
  saved: ReasoningDefaults;
  needsSave?: boolean;
  onSave: (value: ReasoningDefaults) => Promise<void>;
}) {
  const maximumId = useId();
  const [mode, setMode] = useState<ReasoningDefaults['mode'] | null>(null);
  const [rounds, setRounds] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState({ text: '', error: false });
  const activeMode = mode ?? saved.mode;
  const parsed = DiscussionMaximumSchema.safeParse(
    Number(
      activeMode === 'OFF' ? saved.maxDiscussionRounds : (rounds ?? saved.maxDiscussionRounds),
    ),
  );
  const changed =
    needsSave ||
    activeMode !== saved.mode ||
    (parsed.success && parsed.data !== saved.maxDiscussionRounds);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !parsed.success || !changed) return;
    setSaving(true);
    try {
      await onSave({ mode: activeMode, maxDiscussionRounds: parsed.data });
      setMode(null);
      setRounds(null);
      setFeedback({ text: t('已保存'), error: false });
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : t('保存失败'), error: true });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="st-section" onSubmit={save}>
      <SettingsCard>
        <SettingsRow
          label={t('开启方式')}
          description={t(modeNotes[activeMode])}
          control={
            <Segmented
              label={t('开启方式')}
              options={modes.map((option) => ({ ...option, label: t(option.label) }))}
              value={activeMode}
              onChange={(next) => {
                if (saving) return;
                setFeedback({ text: '', error: false });
                setMode(next);
              }}
            />
          }
        />
        <SettingsRow
          label={t('讨论轮数上限')}
          htmlFor={maximumId}
          description={t('双方各发言两次计一轮，解决后即可结束')}
          control={
            <span className="st-number">
              <input
                id={maximumId}
                type="number"
                min={1}
                max={DiscussionCapacity}
                value={
                  activeMode === 'OFF'
                    ? saved.maxDiscussionRounds
                    : (rounds ?? saved.maxDiscussionRounds)
                }
                disabled={saving || activeMode === 'OFF'}
                required
                onChange={(event) => {
                  setFeedback({ text: '', error: false });
                  setRounds(event.target.value);
                }}
              />
              <span className="st-unit">{t('轮')}</span>
            </span>
          }
        />
      </SettingsCard>
      <div className="st-actions">
        <button
          className="st-button"
          type="submit"
          disabled={saving || !changed || !parsed.success}
        >
          {t('保存')}
        </button>
        {feedback.text && (
          <span className="st-section-desc" role={feedback.error ? 'alert' : 'status'}>
            {feedback.text}
          </span>
        )}
      </div>
    </form>
  );
}
