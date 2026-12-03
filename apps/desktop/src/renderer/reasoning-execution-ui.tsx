import { useState } from 'react';
import type { ConnectionSummary } from '../shared/types.js';
import type { CreateModelTaskInput } from '../../../../packages/contracts/src/model-task-plan.js';
import type { CollaborationModelInputSchema } from '../../../../packages/contracts/src/collaboration.js';
import type { z } from 'zod';
import type { ReasoningExecutionDraft } from './reasoning-draft.js';
import { reasoningMinimumCalls } from './reasoning-draft.js';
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
  const [editing, setEditing] = useState<'solver' | 'critic' | 'synthesis' | null>(null);
  const [editingSingle, setEditingSingle] = useState(false);
  const current: ReasoningExecutionDraft = execution ?? { kind: 'SINGLE' as const };
  const [lastReview, setLastReview] = useState<Extract<
    ReasoningExecutionDraft,
    { kind: 'SEQUENTIAL_REVIEW' }
  > | null>(current.kind === 'SEQUENTIAL_REVIEW' ? current : null);
  const update = (next: ReasoningExecutionDraft) => {
    if (next.kind === 'SEQUENTIAL_REVIEW') setLastReview(next);
    onChange(next);
  };
  const selected = current.kind === 'SEQUENTIAL_REVIEW' && editing ? current[editing] : null;
  const selectedSlot = selected && 'connectionId' in selected ? selected : null;
  const modelLabel = (slot: Slot | null) => {
    if (!slot) return '尚未配置';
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
          setEditing(null);
          setEditingSingle(false);
          update(next);
        }}
      />
      <details className="reasoning-execution-editor panel-section">
        <summary>
          高级执行方式 ·
          {
            {
              SINGLE: '单执行者',
              SEQUENTIAL_REVIEW: '求解、批判与合成',
              BILATERAL_DIALOGUE: '双助手推理',
            }[current.kind]
          }
        </summary>
        <label>
          本次推理执行方式
          <select
            aria-label="本次推理执行方式"
            value={current.kind}
            disabled={disabled}
            onChange={(event) => {
              setEditing(null);
              update(
                event.target.value === 'SINGLE'
                  ? { kind: 'SINGLE' }
                  : event.target.value === 'BILATERAL_DIALOGUE'
                    ? { kind: 'BILATERAL_DIALOGUE', purpose: 'EXPLORE' }
                    : (lastReview ?? {
                        kind: 'SEQUENTIAL_REVIEW',
                        solver: primary,
                        critic: null,
                        synthesis: { reuse: 'SOLVER' },
                        rounds: 1,
                        note: '',
                      }),
              );
            }}
          >
            <option value="SINGLE">单执行者</option>
            <option value="SEQUENTIAL_REVIEW">求解 → 定向批判 → 回应合成</option>
            <option value="BILATERAL_DIALOGUE">双助手推理</option>
          </select>
        </label>
        {current.kind === 'SINGLE' ? (
          <>
            <div className="reasoning-role-row">
              <span>推理模型</span>
              <strong>{modelLabel(current.model ?? primary)}</strong>
              <button
                type="button"
                className="text-button"
                disabled={disabled}
                onClick={() => setEditingSingle(!editingSingle)}
              >
                配置
              </button>
            </div>
            {editingSingle && (
              <ModelConfigurationForm
                connections={connections}
                busy={disabled ? '推理提交待核对' : ''}
                fixedBudgetMicroUsd={budgetMicroUsd}
                fixedBudgetUnit={primary.priceProfile.unit}
                initialConfiguration={{ ...(current.model ?? primary), budgetMicroUsd }}
                hideTaskTitle
                submitLabel="使用此模型"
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
        ) : current.kind === 'BILATERAL_DIALOGUE' ? (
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
        ) : (
          <>
            <p className="form-note">
              仅作用于这次推理。根任务的模型、协作方式和总额度保持各自的权威配置。
            </p>
            <div className="reasoning-role-list">
              {(['solver', 'critic', 'synthesis'] as const).map((role) => (
                <div className="reasoning-role-row" key={role}>
                  <span>{{ solver: '求解', critic: '批判', synthesis: '回应合成' }[role]}</span>
                  <strong>
                    {role === 'synthesis' && current.synthesis && 'reuse' in current.synthesis
                      ? '复用求解模型'
                      : modelLabel(
                          current[role] && 'connectionId' in current[role] ? current[role] : null,
                        )}
                  </strong>
                  <button
                    type="button"
                    className="text-button"
                    disabled={
                      disabled ||
                      (role === 'synthesis' && !!current.synthesis && 'reuse' in current.synthesis)
                    }
                    onClick={() => setEditing(role)}
                  >
                    配置{role === 'solver' ? '求解' : role === 'critic' ? '批判' : '合成'}模型
                  </button>
                </div>
              ))}
            </div>
            <label className="inline-check">
              <input
                type="checkbox"
                disabled={disabled}
                checked={!!current.synthesis && 'reuse' in current.synthesis}
                onChange={(event) => {
                  setEditing(null);
                  update({
                    ...current,
                    synthesis: event.target.checked ? { reuse: 'SOLVER' } : null,
                  });
                }}
              />
              回应合成复用求解模型
            </label>
            <label>
              批判与合成轮数
              <select
                aria-label="批判与合成轮数"
                value={current.rounds}
                disabled={disabled}
                onChange={(event) => update({ ...current, rounds: Number(event.target.value) })}
              >
                {[1, 2, 3, 4].map((round) => (
                  <option key={round} value={round}>
                    {round} 轮
                  </option>
                ))}
              </select>
            </label>
            <p className="form-note">
              至少 {reasoningMinimumCalls(current)}{' '}
              次调用：求解一次，每轮各一次批判与合成。阶段内继续推进也计入本次调用上限。
            </p>
            <details>
              <summary>可选备注</summary>
              <label>
                本次审阅备注
                <textarea
                  aria-label="本次审阅备注"
                  rows={2}
                  maxLength={1024}
                  value={current.note ?? ''}
                  disabled={disabled}
                  onChange={(event) => update({ ...current, note: event.target.value })}
                />
              </label>
            </details>
            {editing && (
              <section
                className="reasoning-role-configuration"
                aria-label={
                  { solver: '配置求解模型', critic: '配置批判模型', synthesis: '配置合成模型' }[
                    editing
                  ]
                }
              >
                <div className="project-card-heading">
                  <strong>
                    {{ solver: '求解模型', critic: '批判模型', synthesis: '合成模型' }[editing]}
                  </strong>
                  <button type="button" className="text-button" onClick={() => setEditing(null)}>
                    收起
                  </button>
                </div>
                <ModelConfigurationForm
                  key={editing}
                  connections={connections}
                  busy={disabled ? '推理提交待核对' : ''}
                  fixedBudgetMicroUsd={budgetMicroUsd}
                  fixedBudgetUnit={primary.priceProfile.unit}
                  hideTaskTitle
                  submitLabel="采用这项阶段模型配置"
                  onConnections={onConnections}
                  {...(selectedSlot
                    ? {
                        initialConfiguration: {
                          ...selectedSlot,
                          budgetMicroUsd,
                        } as CreateModelTaskInput,
                      }
                    : {})}
                  onCreate={async ({
                    connectionId,
                    connectionRevision,
                    priceProfile,
                    maxOutputTokens,
                  }) => {
                    update({
                      ...current,
                      [editing]: {
                        connectionId,
                        connectionRevision,
                        priceProfile,
                        maxOutputTokens,
                      },
                    });
                    setEditing(null);
                  }}
                />
              </section>
            )}
            <p className="form-note">
              发送后，这些模型将接收本次推理问题、根约束与获准资料，调用共用任务运行额度。
            </p>
            <p className="form-note">
              批判与合成是模型产物，不构成独立验证；最终候选仍需检查与明确处置。
            </p>
          </>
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
      推理配置
      <select
        aria-label="推理配置"
        value={matchingPreset?.id ?? ''}
        disabled={disabled}
        onChange={(event) => {
          const selectedPreset = presets.find((preset) => preset.id === event.target.value);
          const next = selectedPreset && reasoningExecutionFromPreset(selectedPreset);
          if (next) onChange(next);
        }}
      >
        <option value="">选择已保存的推理模型…</option>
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
