import { t } from './i18n.js';
import { Icon } from './icons.js';
import { chatModelLabel } from './resource-composer.js';
import { eligibleMembers } from './resource-settings/resource-presentation.js';
import type { ModelResourceCatalog } from '../../../../packages/contracts/src/model-resources.js';
import type { InitialReasoning } from '../../../../packages/contracts/src/user-open.js';
import {
  ReasoningDialogueMinimumCalls,
  ReasoningDiscussionCallsPerRound,
  configuredDiscussionLimit,
} from '../../../../packages/contracts/src/reasoning-dialogue.js';
import type { SettingsSection } from './settings-registry.js';
import './resource-reasoning-editor.css';

export function welcomeReasoningIssue(
  catalog: ModelResourceCatalog | null | undefined,
  selection: InitialReasoning | undefined,
  goal: string,
  attachments: boolean,
) {
  if (!selection) return '';
  if (attachments) return t('请先用普通消息发送附件，再在会话中发起推理。');
  if (goal.trim().length > 8192) return t('推理问题最多 8192 字符。');
  if (!catalog || catalog.preferences.reasoning?.mode === 'OFF')
    return t('请在深入推理设置中开启手动或自动推理。');
  const models = eligibleMembers(catalog, 'REASONING');
  if (!models.length) return t('请先为推理角色添加模型。');
  const selected =
    selection.kind === 'SINGLE'
      ? [selection.modelEntryId]
      : [selection.aModelEntryId, selection.bModelEntryId];
  if (selected.some((id) => id && !models.some((model) => model.id === id)))
    return t('所选模型已不可用');
  const { maxCalls, maxSteps } = catalog.preferences.limits;
  const min = selection.kind === 'SINGLE' ? 2 : ReasoningDialogueMinimumCalls;
  const left = Math.min(maxCalls, maxSteps);
  return left < min ? t('至少需要 {min} 次调用，当前授权剩余 {left} 次', { min, left }) : '';
}

export function WelcomeReasoning({
  catalog,
  selection,
  onChange,
  disabled,
  issue,
  openSettings,
}: {
  catalog: ModelResourceCatalog;
  selection: InitialReasoning;
  onChange: (next?: InitialReasoning) => void;
  disabled: boolean;
  issue: string;
  openSettings: (section: SettingsSection) => void;
}) {
  const models = eligibleMembers(catalog, 'REASONING');
  const off = catalog.preferences.reasoning?.mode === 'OFF';
  const single = selection.kind === 'SINGLE';
  const modelName = (id?: string) =>
    models
      .find((m) => m.id === id)
      ?.model.trim()
      .toLowerCase();
  const same =
    !single &&
    (selection.aModelEntryId && selection.bModelEntryId
      ? modelName(selection.aModelEntryId) === modelName(selection.bModelEntryId)
      : new Set(models.map((m) => m.model.trim().toLowerCase())).size === 1);
  const pick = (label: string, value: string | undefined, change: (id?: string) => void) => (
    <label>
      <span>{label}</span>
      <select
        aria-label={label}
        value={value ?? ''}
        onChange={(e) => change(e.target.value || undefined)}
      >
        <option value="">{t('按池配置分配')}</option>
        {value && !models.some((model) => model.id === value) && (
          <option disabled value={value}>
            {t('所选模型已不可用')}
          </option>
        )}
        {models.map((model) => (
          <option value={model.id} key={model.id}>
            {chatModelLabel(catalog, model)}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <>
      <div className="reasoning-draft-chip">
        <Icon name="reasoning" size={15} />
        {t('深入推理')}
        <button
          type="button"
          aria-label={t('改为普通消息')}
          disabled={disabled}
          onClick={() => onChange()}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      <fieldset
        className="reasoning-pool-choice"
        aria-label={t('推理池执行配置')}
        disabled={disabled}
      >
        <div>
          <label>
            <span>{t('推理方式')}</span>
            <select
              aria-label={t('推理池执行方式')}
              value={selection.kind}
              onChange={(e) =>
                onChange(
                  e.target.value === 'SINGLE' ? { kind: 'SINGLE' } : { kind: 'BILATERAL_DIALOGUE' },
                )
              }
            >
              <option value="SINGLE">{t('独立求解')}</option>
              <option value="BILATERAL_DIALOGUE">{t('双助手讨论')}</option>
            </select>
          </label>
          {models.length > 0 &&
            (single ? (
              pick(t('推理模型'), selection.modelEntryId, (modelEntryId) =>
                onChange({ ...selection, modelEntryId }),
              )
            ) : (
              <>
                {pick(t('助手 A 的模型'), selection.aModelEntryId, (aModelEntryId) =>
                  onChange({ ...selection, aModelEntryId }),
                )}
                {pick(t('助手 B 的模型'), selection.bModelEntryId, (bModelEntryId) =>
                  onChange({ ...selection, bModelEntryId }),
                )}
              </>
            ))}
        </div>
        {issue ? (
          <small role="status">
            {issue}
            {(off || !models.length) && (
              <button
                type="button"
                className="text-button"
                onClick={() => openSettings(off ? 'reasoning' : 'presets')}
              >
                {off ? t('深入推理') : t('模型角色池')}
              </button>
            )}
          </small>
        ) : (
          <small>
            {single
              ? t('求解 1 次，报告交回原会话或工作包，至少预留 2 次调用。')
              : t(
                  '双助手每轮 {calls} 次，最多 {rounds} 轮。首轮含分题和回交，至少预留 {min} 次调用。',
                  {
                    calls: ReasoningDiscussionCallsPerRound,
                    rounds: configuredDiscussionLimit(catalog.preferences.reasoning),
                    min: ReasoningDialogueMinimumCalls,
                  },
                )}
          </small>
        )}
        {!issue && same && <small role="status">{t('两位助手使用同一模型，分别生成意见。')}</small>}
      </fieldset>
    </>
  );
}
