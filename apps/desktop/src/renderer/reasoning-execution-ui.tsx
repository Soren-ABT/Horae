import { t } from './i18n.js';
import { useState } from 'react';
import type { ConnectionSummary } from '../shared/types.js';
import type { CollaborationModelInputSchema } from '../../../../packages/contracts/src/collaboration.js';
import type { z } from 'zod';
import type { ReasoningExecutionDraft } from './reasoning-draft.js';
import { ModelConfigurationForm } from './model-task.js';
import { DialogueExecutionFields } from './reasoning-dialogue-execution-ui.js';
import type { RunPresetVersion } from '../../../../packages/contracts/src/navigation.js';
import { reasoningExecutionFromPreset } from './reasoning-preset.js';
import { canonicalJson } from '../../../../packages/contracts/src/index.js';

type Slot = z.infer<typeof CollaborationModelInputSchema>;
export function ReasoningExecutionEditor({
  execution,
  primary,
  connections,
  budgetMicroUsd,
  presets = [],
  disabled,
  onChange,
  onConnections,
}: {
  execution: ReasoningExecutionDraft | undefined;
  primary: Slot;
  connections: ConnectionSummary[];
  budgetMicroUsd: number;
  presets?: RunPresetVersion[];
  disabled: boolean;
  onChange: (next: ReasoningExecutionDraft) => void;
  onConnections: () => void;
}) {
  const [editingSingle, setEditingSingle] = useState(false);
  const current =
    execution?.kind === 'SEQUENTIAL_REVIEW'
      ? { kind: 'SINGLE' as const, ...(execution.solver && { model: execution.solver }) }
      : (execution ?? { kind: 'SINGLE' as const });
  const update = onChange;
  const modelLabel = (slot: Slot | null) => {
    if (!slot) return t('尚未配置');
    const connection = connections.find(
      (item) => item.id === slot.connectionId && item.revision === slot.connectionRevision,
    );
    return (connection?.model ?? slot.priceProfile.model) + ' · v' + slot.connectionRevision;
  };
  return (
    <>
      <ReasoningPresetSelect
        presets={presets}
        current={current}
        primary={primary}
        disabled={disabled}
        onChange={(next) => {
          setEditingSingle(false);
          update(next);
        }}
      />
      <details className="reasoning-execution-editor panel-section">
        <summary>
          {t('高级执行方式 ·')}
          {
            {
              SINGLE: t('单执行者'),
              BILATERAL_DIALOGUE: t('双助手推理'),
            }[current.kind]
          }
        </summary>
        <label>
          {t('本次推理执行方式')}
          <select
            aria-label={t('本次推理执行方式')}
            value={current.kind}
            disabled={disabled}
            onChange={(event) => {
              update(
                event.target.value === 'SINGLE'
                  ? { kind: 'SINGLE' }
                  : { kind: 'BILATERAL_DIALOGUE', purpose: 'EXPLORE' },
              );
            }}
          >
            <option value="SINGLE">{t('单执行者')}</option>
            <option value="BILATERAL_DIALOGUE">{t('双助手推理')}</option>
          </select>
        </label>
        {current.kind === 'SINGLE' ? (
          <>
            <div className="reasoning-role-row">
              <span>{t('推理模型')}</span>
              <strong>{modelLabel(current.model ?? primary)}</strong>
              <button
                type="button"
                className="text-button"
                disabled={disabled}
                onClick={() => setEditingSingle(!editingSingle)}
              >
                {t('配置')}
              </button>
            </div>
            {editingSingle && (
              <ModelConfigurationForm
                connections={connections}
                busy={disabled ? t('推理提交待核对') : ''}
                fixedBudgetMicroUsd={budgetMicroUsd}
                fixedBudgetUnit={primary.priceProfile.unit}
                initialConfiguration={{ ...(current.model ?? primary), budgetMicroUsd }}
                hideTaskTitle
                submitLabel={t('使用此模型')}
                onConnections={onConnections}
                onCreate={async ({
                  connectionId,
                  connectionRevision,
                  priceProfile,
                  maxOutputTokens,
                }) => {
                  update({
                    kind: 'SINGLE',
                    model: { connectionId, connectionRevision, priceProfile, maxOutputTokens },
                  });
                  setEditingSingle(false);
                }}
              />
            )}
          </>
        ) : (
          <DialogueExecutionFields
            current={current}
            primary={primary}
            connections={connections}
            disabled={disabled}
            budgetMicroUsd={budgetMicroUsd}
            onChange={update}
            onConnections={onConnections}
            modelLabel={modelLabel}
          />
        )}
      </details>
    </>
  );
}

function ReasoningPresetSelect({
  presets,
  current,
  primary,
  disabled,
  onChange,
}: {
  presets: RunPresetVersion[];
  current: ReasoningExecutionDraft;
  primary: Slot;
  disabled: boolean;
  onChange: (next: ReasoningExecutionDraft) => void;
}) {
  const matchingPreset = presets.find((preset) => {
    const configured = reasoningExecutionFromPreset(preset);
    return configured !== null && canonicalJson(configured) === canonicalJson(current);
  });
  if (!presets.some((preset) => preset.purpose === 'REASONING')) return null;
  return (
    <label>
      {t('推理配置')}
      <select
        aria-label={t('推理配置')}
        value={matchingPreset?.id ?? ''}
        disabled={disabled}
        onChange={(event) => {
          const selectedPreset = presets.find((preset) => preset.id === event.target.value);
          const next = selectedPreset && reasoningExecutionFromPreset(selectedPreset);
          if (next) onChange(next);
        }}
      >
        <option value="">{t('选择已保存的推理模型…')}</option>
        {presets
          .filter((preset) => preset.purpose === 'REASONING')
          .map((preset) => (
            <option
              key={preset.id}
              value={preset.id}
              disabled={preset.primary.priceProfile.unit !== primary.priceProfile.unit}
            >
              {preset.name} · {preset.primary.modelBinding.model}
            </option>
          ))}
      </select>
    </label>
  );
}
