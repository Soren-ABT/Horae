import { ChatContent } from './features/chat/chat-ui.js';
import { checkLabels } from './presentation.js';
import { advisoryDispositions } from './reasoning-policy-ui.js';

import type { ReasoningDetailViewModel } from './reasoning-detail-controller.js';
import { phaseLabels } from './reasoning-labels.js';
type ReasoningRunActionsProps = Pick<
  ReasoningDetailViewModel,
  'allowedActions' | 'busy' | 'control' | 'onArtifact' | 'unit'
>;
export function ReasoningRunActions(props: ReasoningRunActionsProps) {
  const { allowedActions, busy, control, onArtifact, unit } = props;
  return (
    <>
      <div className="reasoning-actions">
        {allowedActions.pause && (
          <button className="text-button" disabled={busy} onClick={() => control('PAUSE')}>
            暂停这次推理
          </button>
        )}
        {allowedActions.resume && (
          <button className="text-button" disabled={busy} onClick={() => control('RESUME')}>
            恢复这次推理
          </button>
        )}
        {allowedActions.cancel && (
          <button className="text-button danger" disabled={busy} onClick={() => control('CANCEL')}>
            取消这次推理
          </button>
        )}
        <button className="text-button" onClick={() => onArtifact(unit.configArtifactHash)}>
          查看问题与授权原件 ↗
        </button>
      </div>
    </>
  );
}

type ReasoningAnswerProps = Pick<
  ReasoningDetailViewModel,
  'answer' | 'changeAnswer' | 'busy' | 'answerPending' | 'answerError' | 'submitAnswer'
>;
export function ReasoningAnswer(props: ReasoningAnswerProps) {
  const { answer, changeAnswer, busy, answerPending, answerError, submitAnswer } = props;
  return (
    <>
      <div className="reasoning-judgment">
        <label>
          补充这次推理需要的信息
          <textarea
            rows={3}
            maxLength={8192}
            value={answer}
            aria-label="补充这次推理需要的信息"
            onChange={(event) => changeAnswer(event.target.value)}
          />
        </label>
        <p className="form-note">仅交给这次推理，不修改根目标；不会隐式恢复已暂停的主任务。</p>
        <button
          className="primary-button"
          disabled={busy || !!answerPending || !!answerError || !answer.trim()}
          onClick={submitAnswer}
        >
          提交局部补充
        </button>
      </div>
    </>
  );
}

type ReasoningProgressProps = Pick<ReasoningDetailViewModel, 'unit'>;
export function ReasoningProgress(props: ReasoningProgressProps) {
  const { unit } = props;
  if (!unit.frontier) return null;
  return (
    <>
      <details className="panel-section" open>
        <summary>当前进展</summary>
        <ChatContent text={unit.frontier.summary} />
        {unit.frontier.nextSteps.length > 0 && (
          <ul>
            {unit.frontier.nextSteps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ul>
        )}
        {unit.frontier.unresolved.length > 0 && (
          <>
            <h3>仍未解决</h3>
            <ul>
              {unit.frontier.unresolved.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          </>
        )}
      </details>
    </>
  );
}

type ReasoningExecutionProps = Pick<ReasoningDetailViewModel, 'unit' | 'onArtifact'>;
export function ReasoningExecution(props: ReasoningExecutionProps) {
  const { unit, onArtifact } = props;
  if (!unit.executionState || !unit.executionPlan) return null;
  return (
    <>
      <details className="panel-section">
        <summary>阶段模型与审阅原件</summary>
        <ul>
          {(['solver', 'critic', 'synthesis'] as const).map((role) => (
            <li key={role}>
              <strong>{{ solver: '求解', critic: '批判', synthesis: '回应合成' }[role]}</strong>
              <span>
                {unit.executionPlan![role].modelBinding.model} · v
                {unit.executionPlan![role].modelBinding.connectionRevision}
              </span>
            </li>
          ))}
        </ul>
        <button
          className="text-button"
          onClick={() => onArtifact(unit.executionPlan!.configArtifactHash)}
        >
          查看冻结执行配置 ↗
        </button>
        {(
          [
            ['原始求解候选', unit.executionState.initialCandidateRef],
            ['当前阶段候选', unit.executionState.actorCandidateRef],
            ['本轮批判', unit.executionState.critiqueRef],
            ['回应合成', unit.executionState.synthesisRef],
          ] as const
        ).map(
          ([label, reference]) =>
            reference && (
              <button
                key={label}
                className="text-button"
                onClick={() => onArtifact(reference.artifactHash)}
              >
                查看{label}原件 ↗
              </button>
            ),
        )}
      </details>
    </>
  );
}

type ReasoningChecksProps = Pick<ReasoningDetailViewModel, 'unit' | 'onArtifact'>;
export function ReasoningChecks(props: ReasoningChecksProps) {
  const { unit, onArtifact } = props;
  return (
    <>
      <details className="panel-section" open>
        <summary>已记录的人工检查</summary>
        <ul>
          {unit.checks.map((check) => (
            <li key={check.id}>
              <strong>{checkLabels[check.status]}</strong>
              <p>{check.reason}</p>
              <small>人工判断，非自动证明</small>
              <button className="text-button" onClick={() => onArtifact(check.artifactHash)}>
                查看检查原件 ↗
              </button>
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

type ReasoningHandoffProps = Pick<
  ReasoningDetailViewModel,
  'reason' | 'setReason' | 'busy' | 'complete' | 'handoff' | 'unit'
>;
export function ReasoningHandoff(props: ReasoningHandoffProps) {
  const { reason, setReason, busy, complete, handoff, unit } = props;
  return (
    <>
      <div className="reasoning-judgment">
        <label>
          交接说明
          <textarea
            rows={2}
            aria-label="交接说明"
            maxLength={8192}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        <button
          className="primary-button"
          disabled={busy || !complete || !reason.trim()}
          onClick={handoff}
        >
          {unit.consumer && unit.consumer.scopeId !== 'root' ? '交回原工作包' : '交回当前任务'}
        </button>
      </div>
    </>
  );
}

type ReasoningAdvisoryProps = Pick<ReasoningDetailViewModel, 'data' | 'onArtifact'>;
export function ReasoningAdvisory(props: ReasoningAdvisoryProps) {
  const { data, onArtifact } = props;
  if (!data.autoAdvisory) return null;
  return (
    <>
      <details className="panel-section" open>
        <summary>主线如何处理这条建议</summary>
        <p className="form-note">
          未经独立验证；检查覆盖 NONE。主线只决定如何使用建议，不产生 PASS。
        </p>
        {data.autoAdvisory.disposition ? (
          <>
            <strong>{advisoryDispositions[data.autoAdvisory.disposition.decision]}</strong>
            <p>{data.autoAdvisory.disposition.reason}</p>
            <button
              className="text-button"
              onClick={() => onArtifact(data.autoAdvisory!.disposition!.artifactHash)}
            >
              查看主线回应原件 ↗
            </button>
          </>
        ) : (
          <p className="form-note">
            {data.autoAdvisory.status === 'PENDING'
              ? '等待主线回应'
              : data.autoAdvisory.status === 'STALE'
                ? '来源已变化；仅供历史查看'
                : data.autoAdvisory.status === 'CANCELLED'
                  ? '本次建议已取消'
                  : '当前建议未完成有效回应'}
          </p>
        )}
      </details>
    </>
  );
}

type ReasoningStagesProps = Pick<ReasoningDetailViewModel, 'data' | 'onArtifact'>;
export function ReasoningStages(props: ReasoningStagesProps) {
  const { data, onArtifact } = props;
  return (
    <>
      <details className="panel-section">
        <summary>逐轮记录 · {data.stages.length}</summary>
        <ol>
          {data.stages.map((stage) => (
            <li key={stage.id}>
              <span>
                第 {stage.ordinal} 次 ·{' '}
                {stage.execution
                  ? `${phaseLabels[stage.execution.phase]} / 第 ${stage.execution.round} 轮`
                  : (stage.kind ?? '等待产物')}
              </span>
              {stage.artifactHash && (
                <button className="text-button" onClick={() => onArtifact(stage.artifactHash!)}>
                  查看公开产物 ↗
                </button>
              )}
            </li>
          ))}
        </ol>
      </details>
    </>
  );
}
