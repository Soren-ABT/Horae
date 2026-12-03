import type { TaskResourceSnapshot } from '../../../../packages/contracts/src/model-resources.js';
import { reasoningMinimumCalls, type PoolExecutionDraft } from './reasoning-draft.js';
import { DialoguePurposeEditor } from './reasoning-dialogue-execution-ui.js';

export function ResourceReasoningEditor({
  snapshot,
  modelEntryId,
  execution,
  disabled,
  onModel,
  onExecution,
}: {
  snapshot: TaskResourceSnapshot;
  modelEntryId: string;
  execution: PoolExecutionDraft | undefined;
  disabled: boolean;
  onModel: (id: string) => void;
  onExecution: (value: PoolExecutionDraft | undefined) => void;
}) {
  const members = snapshot.pools.find((pool) => pool.role === 'REASONING')?.members ?? [];
  const select = (label: string, value: string, change: (id: string) => void, required = false) => (
    <label>
      {label}
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(e) => change(e.target.value)}
      >
        <option value="">{required ? '选择推理池模型' : '按池配置分配'}</option>
        {members.map((member) => (
          <option key={member.modelEntryId} value={member.modelEntryId}>
            {member.label} · {member.slot.modelBinding.model}
          </option>
        ))}
      </select>
    </label>
  );
  const models =
    execution?.kind === 'SEQUENTIAL_REVIEW'
      ? [
          execution.solverModelEntryId,
          execution.criticModelEntryId,
          execution.reuseSolver ? execution.solverModelEntryId : execution.synthesisModelEntryId,
        ].map((id) => members.find((m) => m.modelEntryId === id)?.slot.modelBinding.model)
      : [];
  return (
    <div className="resource-form" aria-label="推理池执行配置">
      <label>
        推理执行方式
        <select
          aria-label="推理池执行方式"
          disabled={disabled}
          value={execution?.kind ?? 'SINGLE'}
          onChange={(e) =>
            onExecution(
              e.target.value === 'SINGLE'
                ? undefined
                : e.target.value === 'BILATERAL_DIALOGUE'
                  ? {
                      kind: 'BILATERAL_DIALOGUE',
                      purpose: 'EXPLORE',
                      aModelEntryId: modelEntryId,
                      bModelEntryId: '',
                    }
                  : {
                      kind: 'SEQUENTIAL_REVIEW',
                      solverModelEntryId: modelEntryId,
                      criticModelEntryId: '',
                      synthesisModelEntryId: '',
                      reuseSolver: true,
                      rounds: 1,
                    },
            )
          }
        >
          <option value="SINGLE">单次推理</option>
          <option value="SEQUENTIAL_REVIEW">求解 → 批判 → 修正</option>
          <option value="BILATERAL_DIALOGUE">双助手推理</option>
        </select>
      </label>
      {execution?.kind === 'BILATERAL_DIALOGUE' ? (
        <>
          <DialoguePurposeEditor
            purpose={execution.purpose}
            disabled={disabled}
            onChange={(purpose) => onExecution({ ...execution, purpose })}
          />
          {select('助手 A 的模型', execution.aModelEntryId, (id) =>
            onExecution({ ...execution, aModelEntryId: id }),
          )}
          {select('助手 B 的模型', execution.bModelEntryId, (id) =>
            onExecution({ ...execution, bModelEntryId: id }),
          )}
          <small>两席共享主会话历史，至少 {reasoningMinimumCalls(execution)} 次推理调用。</small>
        </>
      ) : execution ? (
        <>
          {select(
            '求解模型',
            execution.solverModelEntryId,
            (id) => onExecution({ ...execution, solverModelEntryId: id }),
            true,
          )}
          {select(
            '批判模型',
            execution.criticModelEntryId,
            (id) => onExecution({ ...execution, criticModelEntryId: id }),
            true,
          )}
          <label className="inline-check">
            <input
              type="checkbox"
              disabled={disabled}
              checked={execution.reuseSolver}
              onChange={(e) => onExecution({ ...execution, reuseSolver: e.target.checked })}
            />
            修正复用求解模型
          </label>
          {!execution.reuseSolver &&
            select(
              '修正模型',
              execution.synthesisModelEntryId,
              (id) => onExecution({ ...execution, synthesisModelEntryId: id }),
              true,
            )}
          <label>
            推理轮数
            <select
              aria-label="推理轮数"
              disabled={disabled}
              value={execution.rounds}
              onChange={(e) => onExecution({ ...execution, rounds: Number(e.target.value) })}
            >
              {[1, 2, 3, 4].map((rounds) => (
                <option key={rounds} value={rounds}>
                  {rounds}
                </option>
              ))}
            </select>
          </label>
          <small>
            至少 {1 + 2 * execution.rounds} 次调用
            {models[0] && models[0] === models[1] ? ' · 同模型复核' : ''}
          </small>
        </>
      ) : (
        select('推理池模型', modelEntryId, onModel)
      )}
      {!members.length && <small>本任务尚未配置推理模型。</small>}
    </div>
  );
}
