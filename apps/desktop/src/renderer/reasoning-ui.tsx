import { flushSync } from 'react-dom';
import type { UserReasoningView } from '../../../../packages/contracts/src/reasoning-assist.js';
import { PathLoader } from './design/path-loader.js';
import { Icon } from './icons.js';
import { useReasoningDetails, type ReasoningDetailsProps } from './reasoning-detail-controller.js';
import { ReasoningDetailsView } from './reasoning-detail-view.js';
import { executionLabel, reasoningQuestionLabel, states, waits } from './reasoning-labels.js';
import { ReasoningSidebar } from './reasoning-sidebar.js';
import {
  dialogueDelivery,
  dialogueSidebarStatus,
  dialogueStopReason,
} from './reasoning-sidebar-model.js';
export { useTaskReasoning } from './reasoning-controller.js';
export { reasoningQuestionLabel } from './reasoning-labels.js';
export function isPendingManualQuestion(unit: UserReasoningView['unit']) {
  return (
    unit.origin === 'MANUAL' &&
    !unit.autoTriggerId &&
    (unit.consumer?.scopeId ?? 'root') === 'root' &&
    (['QUEUED', 'ACTIVE', 'WAITING', 'PAUSED'].includes(unit.state) ||
      (unit.state === 'RETURNED' && !!unit.dialogue?.directed && !unit.dialogue.deliveredTurnId))
  );
}
export function openTranscriptReasoning(
  event: React.MouseEvent<HTMLButtonElement>,
  onOpen: () => void,
) {
  if (event.detail !== 0) return onOpen();
  const workspace = event.currentTarget.closest('.workspace');
  flushSync(onOpen);
  workspace
    ?.querySelector<HTMLElement>(
      '.dock-panel[data-active-tab="reasoning"]:not([inert]) > [role="tabpanel"]',
    )
    ?.focus({ preventScroll: true });
}

export function ReasoningStatus({ data, onOpen }: { data: UserReasoningView; onOpen: () => void }) {
  const { unit } = data;
  const dialogue = unit.dialogue ? dialogueSidebarStatus(unit) : null;
  const label =
    dialogue?.label ??
    (unit.state === 'ACTIVE' ? executionLabel(unit) : null) ??
    states[unit.state];
  const pendingQuestion = isPendingManualQuestion(unit);
  const delivery = pendingQuestion && unit.state === 'RETURNED' ? dialogueDelivery(data) : null;
  const stop =
    pendingQuestion && ['WAITING', 'PAUSED'].includes(unit.state)
      ? dialogueStopReason(unit, data.stages.at(-1))
      : null;
  const reason = stop?.text ?? (unit.waitReason && !dialogue ? waits[unit.waitReason] : null);
  const icon =
    unit.state === 'ACTIVE' && !unit.waitReason ? (
      <PathLoader compact shape="triangle" />
    ) : (
      <Icon name="reasoning" size={15} />
    );
  return (
    <button
      type="button"
      className="reasoning-status-line"
      data-pending-report-request={pendingQuestion ? unit.workUnitId : undefined}
      title={pendingQuestion ? '查看推理详情' : undefined}
      onClick={(event) => openTranscriptReasoning(event, onOpen)}
    >
      {pendingQuestion ? (
        <>
          <span className="transcript-report-link">
            {icon}深入推理 · {delivery?.label ?? label}
            <Icon name="chevron" size={12} />
          </span>
          <span className="transcript-report-question">{unit.question}</span>
          {reason && <span className="transcript-report-reason">{reason}</span>}
        </>
      ) : (
        <>
          {icon}
          <span>
            {unit.origin === 'AUTO' ? '自动推理 · ' : ''}
            {label}
          </span>
          {unit.waitReason && !dialogue && <small>{waits[unit.waitReason]}</small>}
          <span className="reasoning-question-preview">{reasoningQuestionLabel(unit)}</span>
          <Icon name="chevron" size={12} />
        </>
      )}
    </button>
  );
}

export function ReasoningDetails(props: ReasoningDetailsProps) {
  return (
    <ReasoningDetailsTask
      key={JSON.stringify([props.data.unit.taskId, props.data.unit.workUnitId])}
      {...props}
    />
  );
}
function ReasoningDetailsTask(props: ReasoningDetailsProps) {
  const model = useReasoningDetails(props);
  if (model.unit.dialogue)
    return (
      <ReasoningSidebar
        {...model}
        dialogue={model.unit.dialogue}
        onDeliveredAnswer={props.onDeliveredAnswer}
        focusReport={props.focusReport}
        mainConversation={props.mainConversation}
      />
    );
  return <ReasoningDetailsView {...model} />;
}
