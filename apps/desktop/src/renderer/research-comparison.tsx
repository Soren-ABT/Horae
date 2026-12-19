import { t } from './i18n.js';
import type {
  ResearchClaimAssessment,
  ResearchCondition,
  ResearchDraft,
  ResearchVerification,
} from '../../../../packages/contracts/src/research.js';
import type { ResearchViewModel } from './research-controller.js';
import { relationLabels } from './research-labels.js';

const conditions: Record<ResearchCondition, string> = {
  dataset: '数据及版本',
  split: '样本划分',
  metric: '评价指标',
  aggregation: '汇总方式',
  unit: '单位',
  budget: '实验预算',
};
const fields = Object.keys(conditions) as ResearchCondition[];
const direction = { HIGHER: '候选值更高', LOWER: '候选值更低', TIED: '数值持平' };
type Claim = ResearchDraft['claims'][number];
type EditorProps = Pick<ResearchViewModel, 'mutateDraft'> & { claim: Claim };

export function ComparisonEditor({ claim, mutateDraft }: EditorProps) {
  const update = (change: (current: Claim) => Claim) =>
    mutateDraft((old) => ({
      ...old,
      claims: old.claims.map((item) => (item.id === claim.id ? change(item) : item)),
    }));
  const comparison = claim.comparison;
  return (
    <details>
      <summary>{t('比较条件与限定结论')}</summary>
      <label className="research-checkbox">
        <input
          type="checkbox"
          checked={!!comparison}
          onChange={(e) => {
            const checked = e.currentTarget.checked;
            update((current) => {
              const next = { ...current };
              if (checked) next.comparison = { baseline: {}, candidate: {} };
              else delete next.comparison;
              return next;
            });
          }}
        />
        {t('为此主张登记对照条件')}
      </label>
      {comparison && (
        <>
          <p className="research-note">
            {t('未知项留空。系统逐项对照填写的标签，实验设计仍需核实。')}
          </p>
          <div className="research-conditions">
            {fields.map((field) => (
              <div key={field}>
                {(['baseline', 'candidate'] as const).map((side) => (
                  <label key={side}>
                    {side === 'baseline' ? t('基线') : t('候选')} · {t(conditions[field]!)}
                    <input
                      maxLength={256}
                      value={comparison[side][field] ?? ''}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        update((current) => {
                          const pair = current.comparison!;
                          const labels = { ...pair[side] };
                          if (value.trim()) labels[field] = value;
                          else delete labels[field];
                          return { ...current, comparison: { ...pair, [side]: labels } };
                        });
                      }}
                    />
                  </label>
                ))}
              </div>
            ))}
            <label>
              {t('主张中的数值方向')}
              <select
                value={comparison.direction ?? ''}
                onChange={(e) => {
                  const value = e.currentTarget.value as keyof typeof direction | '';
                  update((current) => {
                    const pair = { ...current.comparison! };
                    if (value) pair.direction = value;
                    else delete pair.direction;
                    return { ...current, comparison: pair };
                  });
                }}
              >
                <option value="">{t('未声明')}</option>
                {Object.entries(direction).map(([key, label]) => (
                  <option key={key} value={key}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
            <small>
              {t('只对登记为支持的计算核对候选值减基线值的方向。方向不符时需修订后重新检查。')}
            </small>
          </div>
        </>
      )}
      <label>
        {t('在当前证据下能成立的结论')}
        <textarea
          maxLength={2048}
          value={claim.qualifiedConclusion ?? ''}
          onChange={(e) => {
            const text = e.currentTarget.value;
            update((current) => {
              const next = { ...current };
              if (text.trim()) next.qualifiedConclusion = text;
              else delete next.qualifiedConclusion;
              return next;
            });
          }}
        />
      </label>
    </details>
  );
}

const statusLabels = {
  UNASSESSED: '依据待核',
  HYPOTHESIS: '假设',
  CONFLICT: '存在冲突',
  LIMITED: '结论受限',
  DECLARED_SUPPORT: '已登记支持关系',
};
export function ClaimAssessment({
  assessment,
  claim,
  draft,
}: {
  assessment: ResearchClaimAssessment;
  claim: Claim;
  draft: ResearchDraft;
}) {
  const { program, declared } = assessment;
  const pair = claim.comparison;
  return (
    <>
      <p className={assessment.status === 'CONFLICT' ? 'research-error' : 'research-note'}>
        {t(statusLabels[assessment.status]!)} ·{' '}
        {assessment.dossierSubmittedBy === 'USER' ? t('用户') : t('主模型')}
        {t('提交的证据包')}
      </p>
      <p>
        {t('声明支持')} {declared.supports} {t('项，反证')} {declared.contradicts} {t('项，限制')}{' '}
        {declared.limits} {t('项。')}
      </p>
      <small>
        {
          {
            NOT_CHECKED: t('程序尚未检查依据'),
            INCOMPLETE: t('依据未通过所需检查'),
            PASSED_SCOPE: t('已通过对应登记或计算检查'),
          }[program.evidence]
        }
        {t('。原文能否推出主张仍需判断。')}
      </small>
      {pair && (
        <>
          {program.comparability === 'LABELS_MATCH' && (
            <p>{t('两侧登记标签一致，仍需核实实验条件。')}</p>
          )}
          {program.differences.map((key) => (
            <p key={key}>
              {t(conditions[key]!)}
              {t('不同 · 基线')} {pair.baseline[key]}
              {t('，候选')} {pair.candidate[key]}
            </p>
          ))}
          {!!program.missing.length && (
            <p>
              {t('待补条件 ·')} {program.missing.map((k) => t(conditions[k]!)).join(t('、'))}
            </p>
          )}
          {pair.direction && (
            <p>
              {t(direction[pair.direction]!)} ·{' '}
              {
                {
                  MATCH: t('重算方向一致'),
                  MISMATCH: t('与重算方向冲突'),
                  NOT_CHECKED: t('方向未核对'),
                }[program.direction]
              }
            </p>
          )}
        </>
      )}
      {program.aggregationReversal && (
        <p>{t('分组等权和合并样本下的比较方向不同，请分别说明。')}</p>
      )}
      {program.dependencyLimited && <p>{t('所依赖的主张仍有未决依据。')}</p>}
      {assessment.qualifiedConclusion && (
        <p>
          {t('提交者限定的结论 ·')} {assessment.qualifiedConclusion}
        </p>
      )}
      {draft.links
        .filter((l) => l.claimId === claim.id)
        .map((l) => (
          <small key={l.id} className="research-relation">
            {t(relationLabels[l.relation]!)} ·{' '}
            {l.evidence.kind === 'ANALYSIS' ? l.evidence.analysisId : l.evidence.sourceId} ·{' '}
            {l.rationale}
          </small>
        ))}
    </>
  );
}

export function RecomputedMetrics({
  value,
}: {
  value: NonNullable<ResearchVerification['recomputed']>;
}) {
  const { grouped } = value;
  if (!grouped)
    return (
      <p>
        {t('重算 n=')}
        {value.n}
        {t('，基线均值')} {value.baselineMean}
        {t('，候选均值')} {value.candidateMean}
        {t('，平均配对差')} {value.meanDifference}
      </p>
    );
  const display = (n: number) => Number(n.toPrecision(10)).toString();
  return (
    <>
      <p>
        {t('共')} {value.n} {t('组、')}
        {grouped.samples} {t('个样本，按')}
        {grouped.metric === 'POOLED_ACCURACY' ? t('合并样本') : t('分组等权')}
        {t('核对报告。')}
      </p>
      {(
        [
          [t('分组等权'), grouped.equalGroup],
          [t('合并样本'), grouped.pooled],
        ] as const
      ).map(([label, score]) => (
        <p key={label}>
          {label} {t('· 基线')} {display(score.baselineMean)}
          {t('%，候选')} {display(score.candidateMean)}
          {t('%，相差')} {display(score.meanDifference)} {t('个百分点。')}
        </p>
      ))}
      {grouped.directionChanges && <strong>{t('两种汇总方式的比较方向不同。')}</strong>}
    </>
  );
}
