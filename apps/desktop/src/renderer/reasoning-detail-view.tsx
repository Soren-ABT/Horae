import { ChatContent } from './features/chat/chat-ui.js';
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
  | 'reading'
  | 'preview'
  | 'readError'
  | 'complete'
  | 'read'
  | 'isAuto'
  | 'allowedActions'
  | 'status'
  | 'setStatus'
  | 'reason'
  | 'setReason'
  | 'busy'
  | 'checkCandidate'
>;
export function ReasoningCandidate(props: ReasoningCandidateProps) {
  const {
    reading,
    preview,
    readError,
    complete,
    read,
    isAuto,
    allowedActions,
    status,
    setStatus,
    reason,
    setReason,
    busy,
    checkCandidate,
  } = props;
  return (
    <>
      <details className="panel-section" open>
        <summary>推理候选与依据</summary>
        <p className="form-note">
          先查看完整公开推导、结论和适用条件；候选与人工判断不会自动成为证明。
        </p>
        <button className="text-button" disabled={reading} onClick={() => void preview()}>
          {reading ? '正在读取原件' : '查看完整推理候选与报告'}
        </button>
        {readError && (
          <p role="alert" className="model-reason">
            {readError}
          </p>
        )}
        {complete && read && (
          <div className="reasoning-report" aria-label="公开推理报告">
            <ChatContent text={read.message} />
            {read.reviewContent && (
              <details open>
                <summary>本轮批判与逐项回应</summary>
                <h3>定向批判原件</h3>
                <pre className="public-artifact-content">{read.reviewContent}</pre>
                <h3>回应与保留理由</h3>
                <pre className="public-artifact-content">{read.responseContent}</pre>
              </details>
            )}
            <h3>{resultLabels[read.report.result]}</h3>
            {read.report.claims.length > 0 && (
              <>
                <h3>结论</h3>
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
                <h3>适用假设</h3>
                <ul>
                  {read.report.assumptions.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              </>
            )}
            {read.report.unresolved.length > 0 && (
              <>
                <h3>尚未验证或未解决</h3>
                <ul>
                  {read.report.unresolved.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
        {!isAuto && allowedActions.check && (
          <div className="reasoning-judgment">
            <label>
              人工检查结论
              <select
                aria-label="人工检查结论"
                value={status}
                onChange={(e) => setStatus(e.target.value as typeof status)}
              >
                <option value="INCONCLUSIVE">证据未定</option>
                <option value="PASS">通过 · 人工判断</option>
                <option value="FAIL">不通过 · 人工判断</option>
                <option value="HARNESS_ERROR">检查条件异常</option>
              </select>
            </label>
            <label>
              检查范围与理由
              <textarea
                maxLength={8192}
                rows={3}
                aria-label="检查范围与理由"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <button
              className="primary-button"
              disabled={busy || !complete || !reason.trim()}
              onClick={checkCandidate}
            >
              保存人工检查
            </button>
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
        <summary>结论交接与处置</summary>
        {data.handoffs.map((handoff) => (
          <div className="reasoning-handoff" key={handoff.id}>
            <p>
              {handoff.freshness === 'CURRENT' ? '交接记录适用当前版本' : '历史交接 · 来源已变化'}
            </p>
            <button className="text-button" onClick={() => onArtifact(handoff.artifactHash)}>
              查看交接原件 ↗
            </button>
            {data.adoptions
              .filter((item) => item.handoffId === handoff.id)
              .map((item) => (
                <div key={item.id}>
                  <strong>
                    {decisions[item.decision]}
                    {item.freshness === 'STALE' ? ' · 已失效' : ''}
                  </strong>
                  <p>{item.reason}</p>
                  <button className="text-button" onClick={() => onArtifact(item.artifactHash)}>
                    查看处置原件 ↗
                  </button>
                </div>
              ))}
          </div>
        ))}
        {currentHandoffs.length > 0 && allowedActions.adopt && (
          <div className="reasoning-judgment">
            <label>
              当前任务如何使用结论
              <select
                aria-label="当前任务如何使用结论"
                value={decision}
                onChange={(e) => setDecision(e.target.value as typeof decision)}
              >
                {Object.entries(decisions).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              使用条件与理由
              <textarea
                rows={3}
                aria-label="使用条件与理由"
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
              记录结论处置
            </button>
            <p className="form-note">
              纳入结论不代表根任务验收。部分结果、需要资料或非通过检查仍保留相应依赖；暂存也不会自动解除等待。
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
  | 'status'
  | 'setStatus'
  | 'reason'
  | 'setReason'
  | 'checkCandidate'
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
    <section className="reasoning-details" aria-label="推理子过程详情">
      {unit.consumer && unit.consumer.scopeId !== 'root' && (
        <p className="form-note">工作包：{unit.consumer.scopeId} · 结果仅返回此工作包</p>
      )}
      <div className="reasoning-heading">
        <strong>{states[unit.state]}</strong>
        <small>{unit.waitReason ? waits[unit.waitReason] : null}</small>
      </div>
      <ChatContent text={reasoningQuestionLabel(unit)} />
      {unit.executionState && <p className="form-note">{executionLabel(unit)}</p>}
      {isAuto && (
        <p className="reasoning-advisory-warning">自动诊断建议 · 未独立验证 · 无检查覆盖</p>
      )}
      <ReasoningRunActions {...props} />
      <p className="form-note">
        {executionModel(unit)} · {isAuto ? '诊断' : '已分配'} {unit.callsAllocated}/{unit.maxCalls}{' '}
        次{isAuto ? ' · 包含主线回应' : '调用'} · 已用 {budgetAmount(data.view, data.usage.spent)}
        {data.usage.reserved > 0 ? ` · 预留 ${budgetAmount(data.view, data.usage.reserved)}` : ''}
        {data.usage.unknown > 0 ? ` · 未确认 ${budgetAmount(data.view, data.usage.unknown)}` : ''}
      </p>
      {data.activeOperations.length > 0 && (
        <p className="form-note">
          仍有 {data.activeOperations.length}{' '}
          个在途或待核对操作。局部暂停或取消不代表调用已经确认结束。
        </p>
      )}
      {unit.reason &&
        (reasonLabels[unit.reason] ? (
          <p className="form-note">{reasonLabels[unit.reason]}</p>
        ) : (
          <details>
            <summary>运行诊断</summary>
            <code>{unit.reason}</code>
          </details>
        ))}
      {!!unit.userMessages?.length && (
        <details className="panel-section">
          <summary>本次推理的局部补充</summary>
          {unit.userMessages.map((item) => (
            <article key={item.id}>
              <ChatContent text={item.text} />
              <button className="text-button" onClick={() => onArtifact(item.artifactHash)}>
                查看补充原件 ↗
              </button>
            </article>
          ))}
        </details>
      )}
      {!isAuto && allowedActions.answer && <ReasoningAnswer {...props} />}
      {answerPending && (
        <div className="form-note">
          <p>正在核对局部补充回执；不会自动重发或改成根消息。</p>
          <button className="text-button" disabled={busy} onClick={retryAnswer}>
            核对并重试原局部补充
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
      {!isAuto && data.handoffs.length > 0 && <ReasoningAdoption {...props} />}
      {isAuto && data.autoAdvisory && <ReasoningAdvisory {...props} />}
      {data.stages.length > 0 && <ReasoningStages {...props} />}
    </section>
  );
}
