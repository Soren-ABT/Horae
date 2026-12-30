import { t } from './i18n.js';
import { ChatContent } from './features/chat/chat-content.js';
import { budgetAmount } from './presentation.js';

import type { ReasoningDetailViewModel } from './reasoning-detail-controller.js';
import {
  ReasoningAdvisory,
  ReasoningAnswer,
  ReasoningChecks,
  ReasoningExecution,
  ReasoningHandoff,
  ReasoningProgress,
  ReasoningRunActions,
  ReasoningStages,
} from './reasoning-detail-sections.js';
import {
  decisions,
  executionLabel,
  executionModel,
  reasonLabels,
  reasoningQuestionLabel,
  resultLabels,
  states,
  waits,
} from './reasoning-labels.js';
type ReasoningCandidateProps = Pick<
  ReasoningDetailViewModel,
  'reading' | 'preview' | 'readError' | 'complete' | 'read'
>;
export function ReasoningCandidate(props: ReasoningCandidateProps) {
  const { reading, preview, readError, complete, read } = props;
  return (
    <>
      <details className="panel-section" open>
        <summary>{t('推理候选与依据')}</summary>
        <p className="form-note">{t('查看报告中的推导、结论和适用条件。')}</p>
        <button className="text-button" disabled={reading} onClick={() => void preview()}>
          {reading ? t('正在读取原件') : t('查看完整推理候选与报告')}
        </button>
        {readError && (
          <p role="alert" className="model-reason">
            {readError}
          </p>
        )}
        {complete && read && (
          <div className="reasoning-report" aria-label={t('公开推理报告')}>
            <ChatContent text={read.message} />
            {read.reviewContent && (
              <details open>
                <summary>{t('本轮批判与逐项回应')}</summary>
                <h3>{t('定向批判原件')}</h3>
                <pre className="public-artifact-content">{read.reviewContent}</pre>
                <h3>{t('回应与保留理由')}</h3>
                <pre className="public-artifact-content">{read.responseContent}</pre>
              </details>
            )}
            <h3>{t(resultLabels[read.report.result]!)}</h3>
            {read.report.claims.length > 0 && (
              <>
                <h3>{t('结论')}</h3>
                <ul>
                  {read.report.claims.map((item) => (
                    <li key={item.id}>
                      <ChatContent text={item.text} />
                    </li>
                  ))}
                </ul>
              </>
            )}
            {read.report.assumptions.length > 0 && (
              <>
                <h3>{t('适用假设')}</h3>
                <ul>
                  {read.report.assumptions.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              </>
            )}
            {read.report.unresolved.length > 0 && (
              <>
                <h3>{t('尚未验证或未解决')}</h3>
                <ul>
                  {read.report.unresolved.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </details>
    </>
  );
}

type ReasoningAdoptionProps = Pick<
  ReasoningDetailViewModel,
  | 'data'
  | 'handoff'
  | 'onArtifact'
  | 'currentHandoffs'
  | 'allowedActions'
  | 'decision'
  | 'setDecision'
  | 'reason'
  | 'setReason'
  | 'busy'
  | 'complete'
  | 'unit'
  | 'adopt'
>;
export function ReasoningAdoption(props: ReasoningAdoptionProps) {
  const {
    data,
    onArtifact,
    currentHandoffs,
    allowedActions,
    decision,
    setDecision,
    reason,
    setReason,
    busy,
    complete,
    unit,
    adopt,
  } = props;
  return (
    <>
      <details className="panel-section" open>
        <summary>{t('结论交接与处置')}</summary>
        {data.handoffs.map((handoff) => (
          <div className="reasoning-handoff" key={handoff.id}>
            <p>
              {handoff.freshness === 'CURRENT'
                ? t('交接记录适用当前版本')
                : t('历史交接 · 来源已变化')}
            </p>
            <button className="text-button" onClick={() => onArtifact(handoff.artifactHash)}>
              {t('查看交接原件 ↗')}
            </button>
            {data.adoptions
              .filter((item) => item.handoffId === handoff.id)
              .map((item) => (
                <div key={item.id}>
                  <strong>
                    {t(decisions[item.decision]!)}
                    {item.freshness === 'STALE' ? ' ' + t('· 已失效') : ''}
                  </strong>
                  <p>{item.reason}</p>
                  <button className="text-button" onClick={() => onArtifact(item.artifactHash)}>
                    {t('查看处置原件 ↗')}
                  </button>
                </div>
              ))}
          </div>
        ))}
        {currentHandoffs.length > 0 && allowedActions.adopt && (
          <div className="reasoning-judgment">
            <label>
              {t('当前任务如何使用结论')}
              <select
                aria-label={t('当前任务如何使用结论')}
                value={decision}
                onChange={(e) => setDecision(e.target.value as typeof decision)}
              >
                {Object.entries(decisions).map(([value, label]) => (
                  <option key={value} value={value}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('使用条件与理由')}
              <textarea
                rows={3}
                aria-label={t('使用条件与理由')}
                maxLength={8192}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <button
              className="primary-button"
              disabled={
                busy ||
                !complete ||
                !reason.trim() ||
                unit.state === 'STALE' ||
                unit.state === 'CANCELLED'
              }
              onClick={adopt}
            >
              {t('记录结论处置')}
            </button>
            <p className="form-note">
              {t('报告尚缺资料或仅覆盖部分问题时，原任务会保留对应的待办项。')}
            </p>
          </div>
        )}
      </details>
    </>
  );
}

type ReasoningDetailsViewProps = Pick<
  ReasoningDetailViewModel,
  | 'unit'
  | 'isAuto'
  | 'data'
  | 'onArtifact'
  | 'allowedActions'
  | 'answerPending'
  | 'busy'
  | 'retryAnswer'
  | 'answerError'
  | 'control'
  | 'answer'
  | 'changeAnswer'
  | 'submitAnswer'
  | 'reading'
  | 'preview'
  | 'readError'
  | 'complete'
  | 'read'
  | 'reason'
  | 'setReason'
  | 'handoff'
  | 'currentHandoffs'
  | 'decision'
  | 'setDecision'
  | 'adopt'
>;
export function ReasoningDetailsView(props: ReasoningDetailsViewProps) {
  const {
    unit,
    isAuto,
    data,
    onArtifact,
    allowedActions,
    answerPending,
    busy,
    retryAnswer,
    answerError,
  } = props;
  return (
    <section className="reasoning-details" aria-label={t('推理子过程详情')}>
      {unit.consumer && unit.consumer.scopeId !== 'root' && (
        <p className="form-note">
          {t('工作包：')}
          {unit.consumer.scopeId} {t('· 结果仅返回此工作包')}
        </p>
      )}
      <div className="reasoning-heading">
        <strong>{t(states[unit.state]!)}</strong>
        <small>{unit.waitReason ? t(waits[unit.waitReason]!) : null}</small>
      </div>
      <ChatContent text={reasoningQuestionLabel(unit)} />
      {unit.executionState && <p className="form-note">{executionLabel(unit)}</p>}
      {isAuto && (
        <p className="reasoning-advisory-warning">{t('自动诊断建议 · 未独立验证 · 无检查覆盖')}</p>
      )}
      <ReasoningRunActions {...props} />
      <p className="form-note">
        {executionModel(unit)} · {isAuto ? t('诊断') : t('已分配')} {unit.callsAllocated}/
        {unit.maxCalls} {t('次')}
        {isAuto ? ' ' + t('· 包含主线回应') : t('调用')} {t('· 已用')}{' '}
        {budgetAmount(data.view, data.usage.spent)}
        {data.usage.reserved > 0
          ? t(' · 预留 {value1}', { value1: String(budgetAmount(data.view, data.usage.reserved)) })
          : ''}
        {data.usage.unknown > 0
          ? t(' · 未确认 {value1}', { value1: String(budgetAmount(data.view, data.usage.unknown)) })
          : ''}
      </p>
      {data.activeOperations.length > 0 && (
        <p className="form-note">
          {t('仍有')} {data.activeOperations.length}{' '}
          {t('个在途或待核对操作。局部暂停或取消不代表调用已经确认结束。')}
        </p>
      )}
      {unit.reason &&
        ((reasonLabels[unit.reason] ? t(reasonLabels[unit.reason]!) : undefined) ? (
          <p className="form-note">
            {reasonLabels[unit.reason] ? t(reasonLabels[unit.reason]!) : undefined}
          </p>
        ) : (
          <details>
            <summary>{t('运行诊断')}</summary>
            <code>{unit.reason}</code>
          </details>
        ))}
      {!!unit.userMessages?.length && (
        <details className="panel-section">
          <summary>{t('本次推理的局部补充')}</summary>
          {unit.userMessages.map((item) => (
            <article key={item.id}>
              <ChatContent text={item.text} />
              <button className="text-button" onClick={() => onArtifact(item.artifactHash)}>
                {t('查看补充原件 ↗')}
              </button>
            </article>
          ))}
        </details>
      )}
      {!isAuto && allowedActions.answer && <ReasoningAnswer {...props} />}
      {answerPending && (
        <div className="form-note">
          <p>{t('正在核对局部补充回执；不会自动重发或改成根消息。')}</p>
          <button className="text-button" disabled={busy} onClick={retryAnswer}>
            {t('核对并重试原局部补充')}
          </button>
        </div>
      )}
      {answerError && (
        <p className="model-reason" role="alert">
          {answerError}
        </p>
      )}
      {unit.frontier && <ReasoningProgress {...props} />}
      {unit.executionPlan && unit.executionState && <ReasoningExecution {...props} />}
      {unit.candidate && <ReasoningCandidate {...props} />}
      {!isAuto && unit.checks.length > 0 && <ReasoningChecks {...props} />}
      {!isAuto && allowedActions.handoff && <ReasoningHandoff {...props} />}
      {unit.singlePass && data.handoffs.length > 0 && (
        <p className="form-note">{t('报告已交回，结论仍需核实。')}</p>
      )}
      {!isAuto && !unit.singlePass && data.handoffs.length > 0 && <ReasoningAdoption {...props} />}
      {isAuto && data.autoAdvisory && <ReasoningAdvisory {...props} />}
      {data.stages.length > 0 && <ReasoningStages {...props} />}
    </section>
  );
}
