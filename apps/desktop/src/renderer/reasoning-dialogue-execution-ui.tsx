import { useState } from 'react';
import type { ConnectionSummary } from '../shared/types.js';
import type { ReasoningExecutionDraft } from './reasoning-draft.js';
import { reasoningMinimumCalls } from './reasoning-draft.js';
import { ModelConfigurationForm } from './model-task.js';

type DialogueDraft = Extract<ReasoningExecutionDraft, { kind: 'BILATERAL_DIALOGUE' }>;
type Seat = NonNullable<DialogueDraft['a']>;

export function DialogueExecutionFields({
  current,
  primary,
  connections,
  disabled,
  budgetMicroUsd,
  onChange,
  onConnections,
  modelLabel,
}: {
  current: DialogueDraft;
  primary: Seat;
  connections: ConnectionSummary[];
  disabled: boolean;
  budgetMicroUsd: number;
  onChange: (next: DialogueDraft) => void;
  onConnections: () => void;
  modelLabel: (slot: Seat) => string;
}) {
  const [editingSeat, setEditingSeat] = useState<'a' | 'b' | null>(null);
  return (
    <>
      <DialoguePurposeEditor
        purpose={current.purpose}
        disabled={disabled}
        onChange={(purpose) => onChange({ ...current, purpose })}
      />
      <div className="reasoning-role-list">
        {(['a', 'b'] as const).map((seat) => (
          <div className="reasoning-role-row" key={seat}>
            <span>助手 {seat.toUpperCase()}</span>
            <strong>{modelLabel(current[seat] ?? primary)}</strong>
            <button
              type="button"
              className="text-button"
              disabled={disabled}
              onClick={() => setEditingSeat(editingSeat === seat ? null : seat)}
            >
              配置助手 {seat.toUpperCase()} 的模型
            </button>
          </div>
        ))}
      </div>
      {editingSeat && (
        <ModelConfigurationForm
          key={editingSeat}
          connections={connections}
          busy={disabled ? '推理提交待核对' : ''}
          fixedBudgetMicroUsd={budgetMicroUsd}
          fixedBudgetUnit={primary.priceProfile.unit}
          initialConfiguration={{ ...(current[editingSeat] ?? primary), budgetMicroUsd }}
          hideTaskTitle
          submitLabel="使用此模型"
          onConnections={onConnections}
          onCreate={async ({ connectionId, connectionRevision, priceProfile, maxOutputTokens }) => {
            onChange({
              ...current,
              [editingSeat]: {
                connectionId,
                connectionRevision,
                priceProfile,
                maxOutputTokens,
              },
            });
            setEditingSeat(null);
          }}
        />
      )}
      <p className="form-note">
        两个助手共享主会话历史，分别起草，再交换意见。至少 {reasoningMinimumCalls(current)}{' '}
        次推理调用。
      </p>
    </>
  );
}

export function DialoguePurposeEditor({
  purpose,
  disabled,
  onChange,
}: {
  purpose: 'DIAGNOSE' | 'EXPLORE';
  disabled: boolean;
  onChange: (purpose: 'DIAGNOSE' | 'EXPLORE') => void;
}) {
  return (
    <label>
      讨论目标
      <select
        aria-label="讨论目标"
        disabled={disabled}
        value={purpose}
        onChange={(event) => onChange(event.target.value === 'DIAGNOSE' ? 'DIAGNOSE' : 'EXPLORE')}
      >
        <option value="EXPLORE">探索不同路线</option>
        <option value="DIAGNOSE">诊断现有方案</option>
      </select>
    </label>
  );
}
