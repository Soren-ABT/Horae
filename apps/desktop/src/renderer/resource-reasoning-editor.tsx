import { t } from './i18n.js';
import type { TaskResourceSnapshot } from '../../../../packages/contracts/src/model-resources.js';
import {
  reasoningAlternatives,
  sameReasoningModel,
} from '../../../../packages/contracts/src/reasoning-pool.js';
import { ReasoningDiscussionCallsPerRound } from '../../../../packages/contracts/src/reasoning-dialogue.js';
import type { ReasoningDraftSelection } from './reasoning-draft.js';
import './resource-reasoning-editor.css';

export function ResourceReasoningEditor({
  snapshot,
  selection,
  disabled,
  onChange,
  rounds,
}: {
  snapshot: TaskResourceSnapshot;
  selection: ReasoningDraftSelection;
  disabled: boolean;
  onChange: (selection: ReasoningDraftSelection) => void;
  rounds: number;
}) {
  const pool = snapshot.pools.find((pool) => pool.role === 'REASONING');
  if (!pool?.members.length) return null;
  const draft = selection.poolExecution;
  const single = draft?.kind === 'SINGLE';
  const pair =
    draft?.kind === 'BILATERAL_DIALOGUE'
      ? draft
      : {
          kind: 'BILATERAL_DIALOGUE' as const,
          purpose: 'EXPLORE' as const,
          aModelEntryId: '',
          bModelEntryId: '',
        };
  const find = (id?: string | null) => pool.members.find((m) => m.modelEntryId === id);
  const automatic =
    pool.strategy === 'RANDOM' && pool.members.length > 1
      ? undefined
      : (find(pool.defaultModelEntryId) ?? pool.members[0]);
  const companion = (model: typeof automatic) =>
    model && (reasoningAlternatives(pool, model.slot)[0] ?? model);
  const selectedB = find(pair.bModelEntryId);
  const autoA = selectedB ? companion(selectedB) : automatic;
  const a = find(pair.aModelEntryId) ?? autoA;
  const autoB = companion(a);
  const b = selectedB ?? autoB;
  const same =
    a && b
      ? sameReasoningModel(a.slot, b.slot)
      : !reasoningAlternatives(pool, pool.members[0]!.slot).length;
  const select = (
    label: string,
    id: string,
    preview: typeof automatic,
    change: (id: string) => void,
  ) => (
    <label>
      <span>{label}</span>
      <select aria-label={label} value={id} onChange={(e) => change(e.target.value)}>
        <option value="">
          {preview
            ? t('自动 · {model}', { model: preview.slot.modelBinding.model })
            : t('按池随机')}
        </option>
        {id && !find(id) && (
          <option value={id} disabled>
            {t('所选模型已不可用')}
          </option>
        )}
        {pool.members.map((member) => (
          <option key={member.modelEntryId} value={member.modelEntryId}>
            {member.label === member.slot.modelBinding.model
              ? member.label
              : member.label + ' · ' + member.slot.modelBinding.model}
          </option>
        ))}
      </select>
    </label>
  );
  return (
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
            value={single ? 'SINGLE' : 'BILATERAL_DIALOGUE'}
            onChange={(event) =>
              onChange({
                ...selection,
                poolExecution: event.target.value === 'SINGLE' ? { kind: 'SINGLE' } : pair,
              })
            }
          >
            <option value="BILATERAL_DIALOGUE">{t('双助手推理')}</option>
            <option value="SINGLE">{t('独立求解')}</option>
          </select>
        </label>
        {single ? (
          select(t('推理模型'), selection.modelEntryId ?? '', automatic, (id) =>
            onChange({ ...selection, modelEntryId: id }),
          )
        ) : (
          <>
            {select(t('助手 A 的模型'), pair.aModelEntryId, autoA, (id) =>
              onChange({ ...selection, poolExecution: { ...pair, aModelEntryId: id } }),
            )}
            {select(t('助手 B 的模型'), pair.bModelEntryId, autoB, (id) =>
              onChange({ ...selection, poolExecution: { ...pair, bModelEntryId: id } }),
            )}
          </>
        )}
      </div>
      <small>
        {single
          ? t('求解 1 次，报告交回原会话或工作包，至少预留 2 次调用。')
          : t(
              '双助手每轮 {calls} 次，最多 {rounds} 轮。首轮含分题和回交，至少预留 {min} 次调用。',
              {
                calls: ReasoningDiscussionCallsPerRound,
                rounds,
                min: ReasoningDiscussionCallsPerRound + 2,
              },
            )}
      </small>
      {!single && same && <small role="status">{t('两位助手使用同一模型，分别生成意见。')}</small>}
    </fieldset>
  );
}
