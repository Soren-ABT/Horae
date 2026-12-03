import { Fragment, useId, useLayoutEffect, useState } from 'react';
import { ApprovalCard } from './approval-ui.js';
import { AttachmentHistory } from './attachments-ui.js';
import {
  useAssistantAnswerPreview,
  keyedTranscriptEntries,
  type TranscriptEntry,
} from './features/chat/assistant-preview.js';
import { CoordinationStatus } from './coordination-status.js';
import { ActivityInline } from './features/chat/activity-inline.js';
import { TranscriptChanges } from './features/chat/change-inline.js';
import { ChatContent } from './features/chat/chat-ui.js';
import { ReplyRunActivity } from './features/chat/reply-run-activity.js';
import { ReasoningRequestActivity } from './features/chat/reasoning-request-activity.js';
import { readyDialogueReport, settlingDialogueCall } from './reasoning-sidebar-model.js';
import { ToolActivity } from './features/chat/tool-activity.js';
import { useTranscriptFollow } from './features/chat/use-transcript-follow.js';
import { StoredMessageContent } from './features/chat/stored-message-content.js';
import { Icon } from './icons.js';
import { AdvisoryDisclosure } from './reasoning-policy-ui.js';
import { isPendingManualQuestion, ReasoningStatus } from './reasoning-ui.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { locatedTranscriptMessage, type ReportAnswerOrigin } from './message-navigation.js';
import { copyWorkspaceMessage, speakWorkspaceMessage } from './workspace-message-actions.js';
import { usePopupMenu } from './ui/popup-menu.js';
type MessageActionsProps = {
  item: UserWorkspaceController['page']['messages'][number];
  lastAssistantId: UserWorkspaceController['lastAssistantId'];
  onForkMessage: (sequence: number) => void;
  helpful: UserWorkspaceController['helpful'];
  toggleHelpful: UserWorkspaceController['toggleHelpful'];
  speakMessage: UserWorkspaceController['speakMessage'];
  openPublic: UserWorkspaceController['openPublic'];
  turnTiming: UserWorkspaceController['turnTiming'];
};
export function MessageActions(props: MessageActionsProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const menu = usePopupMenu(open, () => setOpen(false));
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = menu.trigger.current;
    const panel = menu.root.current?.querySelector<HTMLElement>('[role="menu"]');
    const scroll = trigger?.closest('.chat-scroll');
    if (!trigger || !panel || !scroll) return;
    const place = () => {
      const button = trigger.getBoundingClientRect();
      const area = scroll.getBoundingClientRect();
      const above = button.top - area.top;
      const below = area.bottom - button.bottom;
      const opensBelow = above < panel.scrollHeight + 6 && below > above;
      panel.dataset.placement = opensBelow ? 'below' : 'above';
      panel.style.maxHeight = Math.max(0, (opensBelow ? below : above) - 4) + 'px';
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(scroll);
    scroll.addEventListener('scroll', place, { passive: true });
    return () => {
      resize.disconnect();
      scroll.removeEventListener('scroll', place);
    };
  }, [open, menu.trigger, menu.root]);
  const copy = () => copyWorkspaceMessage(props.item);
  const speak = () => speakWorkspaceMessage(props.item, props.speakMessage);
  const choose = (action: () => void) => {
    menu.dismiss();
    action();
  };
  const timing = props.item.turnId ? props.turnTiming.get(props.item.turnId) : undefined;
  const helpful = !!props.helpful[props.item.artifactHash];
  return (
    <footer
      className="chat-message-actions"
      data-latest-answer={props.item.id === props.lastAssistantId || undefined}
    >
      <span
        className="chat-message-source"
        title={'输入 v' + props.item.inputVersion + ' / 契约 v' + props.item.contractVersion}
      >
        {props.item.modelSource?.model ?? (props.item.role === 'user' ? '本地用户' : '先前助手')}
        {props.item.historical ? ' · 历史版本' : ''}
      </span>
      <button
        type="button"
        className="icon-button chat-message-action"
        aria-label="复制消息"
        title="复制消息"
        onClick={copy}
      >
        <Icon name="copy" size={15} />
      </button>
      <div className="message-more" ref={menu.root}>
        <button
          ref={menu.trigger}
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-label="更多消息操作"
          title="更多消息操作"
          onClick={() => setOpen(!open)}
          onKeyDown={(event) => {
            if (!open && event.key === 'ArrowDown') {
              event.preventDefault();
              event.stopPropagation();
              setOpen(true);
            }
          }}
        >
          ···
        </button>
        {open && (
          <div
            id={menuId}
            role="menu"
            aria-label="消息操作"
            aria-describedby={timing ? menuId + '-time' : undefined}
            onKeyDown={(event) => {
              if (event.key === 'Tab') menu.dismiss();
              else menu.onMenuKeyDown(event);
            }}
          >
            {timing && (
              <span id={menuId + '-time'} className="chat-message-time">
                {timing.clock}
                {props.item.role === 'assistant' && ' · 用时 ' + timing.duration}
              </span>
            )}
            <button role="menuitem" type="button" onClick={() => choose(copy)}>
              复制
            </button>
            <button
              role="menuitem"
              type="button"
              onClick={() => choose(() => props.openPublic(props.item.artifactHash))}
            >
              查看原件
            </button>
            <button role="menuitem" type="button" onClick={() => choose(speak)}>
              朗读
            </button>
            <button
              role="menuitemcheckbox"
              type="button"
              aria-checked={helpful}
              onClick={() => choose(() => props.toggleHelpful(props.item.artifactHash))}
            >
              标记为有帮助
            </button>
            {!props.item.internal && !props.item.reasoningWorkUnitId && (
              <button
                role="menuitem"
                type="button"
                onClick={() => choose(() => props.onForkMessage(props.item.sequence))}
              >
                从此消息分叉
              </button>
            )}
          </div>
        )}
      </div>
    </footer>
  );
}
type TranscriptMessageProps = {
  onReturnToReport: (origin: ReportAnswerOrigin) => void;
  onForkMessage: MessageActionsProps['onForkMessage'];
  entry: TranscriptEntry;
  helpful: UserWorkspaceController['helpful'];
  toggleHelpful: UserWorkspaceController['toggleHelpful'];
  speakMessage: UserWorkspaceController['speakMessage'];
  openPublic: UserWorkspaceController['openPublic'];
  view: UserWorkspaceController['view'];
  cancelled: UserWorkspaceController['cancelled'];
  isPending: UserWorkspaceController['isPending'];
  revokeAttachment: UserWorkspaceController['revokeAttachment'];
  searchJump: UserWorkspaceController['searchJump'];
  messageActivities: UserWorkspaceController['messageActivities'];
  turnTiming: UserWorkspaceController['turnTiming'];
  lastAssistantId: UserWorkspaceController['lastAssistantId'];
  task: UserWorkspaceController['task'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
  openWorkbenchFile: UserWorkspaceController['openWorkbenchFile'];
};
export function TranscriptMessage(props: TranscriptMessageProps) {
  const { view, entry } = props;
  const item = 'id' in entry ? entry : undefined;
  const target = props.searchJump?.source;
  const highlighted = item?.taskId === view.task.id && locatedTranscriptMessage(item, target);
  const reportAnswer = highlighted && props.searchJump?.reportWorkUnitId ? props.searchJump : null;
  const group = item && props.messageActivities.get(item.id);
  return (
    <article
      className={
        'chat-message ' +
        (item?.role === 'user' ? 'from-user' : 'from-assistant') +
        (highlighted ? ' search-message-target' : '')
      }
      aria-label={!item ? '回复预览' : undefined}
      data-report-answer={!!reportAnswer || undefined}
      data-message-id={item?.id}
      data-message-sequence={item?.sequence}
      data-message-hash={item?.artifactHash}
      tabIndex={-1}
    >
      {reportAnswer && (
        <button
          type="button"
          className="report-answer-caption"
          aria-label="报告对应的答复，返回对应报告"
          title="返回对应报告"
          onClick={() => props.onReturnToReport(reportAnswer)}
        >
          <Icon name="link" size={14} />
          报告对应的答复
        </button>
      )}
      {group && <ActivityInline group={group} task={props.task} />}
      {item?.directDialogueReply && (
        <div className="direct-dialogue-source">
          <Icon name="reasoning" size={14} />
          主模型直接作答 · 本次未发起双助手核对
        </div>
      )}
      <StoredMessageContent message={entry} />
      {item && item.id === props.lastAssistantId && <TranscriptChanges {...props} />}
      {item && <MessageActions {...props} item={item} />}
      {item && (
        <AttachmentHistory
          associations={item.attachments}
          taskId={view.task.id}
          authorizationVersion={view.task.authorizationVersion}
          revokeDisabled={
            props.cancelled ||
            view.task.status === 'ACCEPTED' ||
            props.isPending('revoke-attachment')
          }
          onRevoke={props.revokeAttachment}
        />
      )}
    </article>
  );
}

type TranscriptMessagesProps = {
  reasoning: UserWorkspaceController['reasoning'];
  openPanel: UserWorkspaceController['openPanel'];
  preview: ReturnType<typeof useAssistantAnswerPreview>;
  onForkMessage: MessageActionsProps['onForkMessage'];
  page: UserWorkspaceController['page'];
  openPublic: UserWorkspaceController['openPublic'];
  searchJump: UserWorkspaceController['searchJump'];
  messageActivities: UserWorkspaceController['messageActivities'];
  turnTiming: UserWorkspaceController['turnTiming'];
  lastAssistantId: UserWorkspaceController['lastAssistantId'];
  task: UserWorkspaceController['task'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
  openWorkbenchFile: UserWorkspaceController['openWorkbenchFile'];
  helpful: UserWorkspaceController['helpful'];
  toggleHelpful: UserWorkspaceController['toggleHelpful'];
  speakMessage: UserWorkspaceController['speakMessage'];
  view: UserWorkspaceController['view'];
  cancelled: UserWorkspaceController['cancelled'];
  isPending: UserWorkspaceController['isPending'];
  revokeAttachment: UserWorkspaceController['revokeAttachment'];
};
function ReportRequestBeforeAnswer({
  item,
  previousQuestion,
  openReport,
}: {
  item: MessageActionsProps['item'];
  previousQuestion: string | undefined;
  openReport: (origin: ReportAnswerOrigin) => void;
}) {
  const request = item.reportRequest;
  if (!request) return null;
  const question = request.question.trim() !== previousQuestion?.trim() ? request.question : null;
  return (
    <button
      type="button"
      className="reasoning-status-line"
      data-report-request={request.workUnitId}
      onClick={() =>
        openReport({
          reportWorkUnitId: request.workUnitId,
          reportArtifactHash: request.reportArtifactHash,
          source: {
            kind: 'MESSAGE',
            taskId: item.taskId,
            messageId: item.id,
            sequence: item.sequence,
            artifactHash: item.artifactHash,
          },
        })
      }
    >
      <span className="transcript-report-link">
        <Icon name="reasoning" size={14} />
        深入推理 · 查看报告
        <Icon name="chevron" size={12} />
      </span>
      {question && <span className="transcript-report-question">{question}</span>}
    </button>
  );
}

export function TranscriptMessages(props: TranscriptMessagesProps) {
  const returnToReport = (origin: ReportAnswerOrigin) => {
    props.reasoning.select(origin.reportWorkUnitId, origin);
    props.openPanel('reasoning');
  };
  const entries: TranscriptEntry[] = props.preview
    ? [...props.page.messages, props.preview]
    : props.page.messages;
  return (
    <>
      {keyedTranscriptEntries(entries).map(({ entry, key }, index) => {
        if ('id' in entry) {
          if (
            entry.role === 'user' &&
            (entry.internal ||
              entry.excerpt.startsWith('The user explicitly rejected candidate artifact'))
          )
            return null;
          if (entry.kind === 'invalid') return null;
          if (entry.role === 'assistant' && entry.kind === 'request_reasoning' && !entry.internal) {
            return (
              <ReasoningRequestActivity
                key={key}
                item={entry}
                highlighted={locatedTranscriptMessage(entry, props.searchJump?.source)}
                openOriginal={() => props.openPublic(entry.artifactHash)}
                openUnit={(id) => {
                  props.reasoning.select(id);
                  props.openPanel('reasoning');
                }}
              />
            );
          }
          if (entry.kind === 'tool' || entry.kind === 'recall' || entry.kind === 'cluster')
            return (
              <ToolActivity
                key={entry.id}
                task={props.task}
                group={props.messageActivities.get(entry.id)}
                hash={entry.artifactHash}
                proposalHash={
                  props.page.turns.find((turn) => turn.id === entry.turnId)?.responseArtifactHash ??
                  props.page.view.operations.find((op) => op.id === entry.operationId)
                    ?.artifactHash ??
                  null
                }
                kind={entry.kind}
                excerpt={entry.excerpt}
                onOriginal={entry.internal ? undefined : () => props.openPublic(entry.artifactHash)}
              />
            );
          if (entry.internal) return null;
        }
        const previous = entries[index - 1];
        const previousQuestion =
          previous &&
          'id' in previous &&
          previous.role === 'user' &&
          !previous.internal &&
          !previous.truncated
            ? previous.excerpt
            : index === 0 && props.page.messagePage.atStart
              ? props.task.root.goal
              : undefined;
        return (
          <Fragment key={key}>
            {'id' in entry && entry.reportRequest && (
              <ReportRequestBeforeAnswer
                item={entry}
                previousQuestion={previousQuestion}
                openReport={returnToReport}
              />
            )}
            <TranscriptMessage
              key="message"
              {...props}
              entry={entry}
              onReturnToReport={returnToReport}
            />
          </Fragment>
        );
      })}
      {props.page.messagePage.latest && !props.lastAssistantId && <TranscriptChanges {...props} />}
    </>
  );
}

type TranscriptContentProps = {
  onForkMessage: MessageActionsProps['onForkMessage'];
  page: UserWorkspaceController['page'];
  followLatest: UserWorkspaceController['followLatest'];
  setSearchJump: UserWorkspaceController['setSearchJump'];
  setMessageRead: UserWorkspaceController['setMessageRead'];
  setCursor: UserWorkspaceController['setCursor'];
  scroll: UserWorkspaceController['scroll'];
  searchJump: UserWorkspaceController['searchJump'];
  view: UserWorkspaceController['view'];
  root: UserWorkspaceController['root'];
  task: UserWorkspaceController['task'];
  cancelled: UserWorkspaceController['cancelled'];
  isPending: UserWorkspaceController['isPending'];
  revokeAttachment: UserWorkspaceController['revokeAttachment'];
  openPublic: UserWorkspaceController['openPublic'];
  messageActivities: UserWorkspaceController['messageActivities'];
  turnTiming: UserWorkspaceController['turnTiming'];
  lastAssistantId: UserWorkspaceController['lastAssistantId'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
  openWorkbenchFile: UserWorkspaceController['openWorkbenchFile'];
  helpful: UserWorkspaceController['helpful'];
  toggleHelpful: UserWorkspaceController['toggleHelpful'];
  speakMessage: UserWorkspaceController['speakMessage'];
  pageError: UserWorkspaceController['pageError'];
  reasoning: UserWorkspaceController['reasoning'];
  openPanel: UserWorkspaceController['openPanel'];
  review: UserWorkspaceController['review'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  openCandidate: UserWorkspaceController['openCandidate'];
  candidate: UserWorkspaceController['candidate'];
  pendingApproval: UserWorkspaceController['pendingApproval'];
  approvals: UserWorkspaceController['approvals'];
  decideApproval: UserWorkspaceController['decideApproval'];
  openResources: UserWorkspaceController['openResources'];
  active: UserWorkspaceController['active'];
  reasoningOwnsWork: UserWorkspaceController['reasoningOwnsWork'];
  run: UserWorkspaceController['run'];
};
export function TranscriptReply(
  props: Pick<
    TranscriptContentProps,
    | 'page'
    | 'task'
    | 'run'
    | 'cancelled'
    | 'active'
    | 'pendingApproval'
    | 'approvals'
    | 'reasoningOwnsWork'
    | 'reasoning'
    | 'openPanel'
  > & { streaming: boolean },
) {
  const { page, task, run, cancelled } = props;
  const liveRun = page.messagePage.latest && run?.state === 'ACTIVE' && !cancelled ? run : null;
  const rootTurns = liveRun
    ? task.turns.filter(
        (turn) => turn.runId === liveRun.id && !turn.reasoning && !turn.reasoningAdvisory,
      )
    : [];
  const pendingTurns = rootTurns.filter(
    (turn) => turn.status === 'ADMITTED' || turn.status === 'DISPATCHED',
  );
  const awaitingModel = pendingTurns.length > 0;
  const phase =
    run?.state === 'PAUSING'
      ? 'stopping'
      : task.runtime?.contextManagement?.active
        ? 'context'
        : awaitingModel
          ? 'waiting'
          : 'working';
  const showProgress =
    props.active &&
    !cancelled &&
    !props.pendingApproval &&
    !props.approvals.view?.pendingCount &&
    !props.reasoningOwnsWork &&
    (awaitingModel ||
      !liveRun ||
      props.reasoning.current?.unit.sourceRunId !== liveRun.id ||
      !settlingDialogueCall(props.reasoning.current));
  if (!showProgress || !page.messagePage.latest) return null;
  const turn = rootTurns.at(-1);
  if (
    phase === 'waiting' &&
    !props.streaming &&
    liveRun &&
    turn &&
    pendingTurns.length === 1 &&
    turn === pendingTurns[0] &&
    reportCardShowsTurn(
      currentReasoningForPage(props.reasoning.current, page),
      turn,
      liveRun,
      task.view.task.id,
    )
  )
    return null;
  const answering = props.streaming && (phase === 'waiting' || phase === 'working');
  return (
    <ReplyRunActivity
      phase={answering ? 'answering' : phase}
      onOpen={() => props.openPanel('run')}
    />
  );
}

function reportCardShowsTurn(
  card: TranscriptContentProps['reasoning']['current'],
  turn: TranscriptContentProps['task']['turns'][number],
  run: NonNullable<TranscriptContentProps['run']>,
  taskId: string,
) {
  if (!card || card.unit.taskId !== taskId || turn.taskId !== taskId || run.taskId !== taskId)
    return false;
  const { unit } = card;
  if (unit.sourceRunId !== run.id || card.run?.id !== run.id || card.run.state !== 'ACTIVE')
    return false;
  return (
    unit.state === 'RETURNED' &&
    isPendingManualQuestion(unit) &&
    !!readyDialogueReport(unit) &&
    turn.dialogueReportWorkUnitId === unit.workUnitId &&
    turn.id === unit.dialogue?.directed?.issuedTurnId
  );
}

function currentReasoningForPage(
  current: TranscriptContentProps['reasoning']['current'],
  page: Pick<TranscriptContentProps['page'], 'hasMore' | 'messages'>,
) {
  if (!current || page.hasMore) return null;
  const { unit } = current;
  return (unit.origin === 'MANUAL' && current.deliveredAnswer) ||
    page.messages.some((m) => m.reportRequest?.workUnitId === unit.workUnitId)
    ? null
    : current;
}

export function CurrentReasoningStatus({
  reasoning,
  page,
  openPanel,
}: {
  reasoning: Pick<TranscriptContentProps['reasoning'], 'current' | 'select'>;
  page: Pick<TranscriptContentProps['page'], 'hasMore' | 'messages'>;
  openPanel: TranscriptContentProps['openPanel'];
}) {
  const current = currentReasoningForPage(reasoning.current, page);
  if (
    !current ||
    page.messages.some(
      (m) =>
        m.reasoningRequestActivity?.admitted &&
        m.reasoningRequestActivity.workUnitId === current.unit.workUnitId,
    )
  )
    return null;
  const unit = current.unit;
  return (
    <ReasoningStatus
      data={current}
      onOpen={() => {
        reasoning.select(unit.workUnitId);
        openPanel('reasoning');
      }}
    />
  );
}

export function TranscriptContent(props: TranscriptContentProps) {
  const { view, candidate, pendingApproval } = props;
  const target = props.searchJump?.source;
  const atLocatedAnswer =
    props.searchJump?.reportWorkUnitId &&
    target?.kind === 'MESSAGE' &&
    !props.page.hasMore &&
    props.page.messages.at(-1)?.id === target.messageId;
  const preview = useAssistantAnswerPreview(
    props.task,
    props.page.messagePage.latest && !props.cancelled ? props.run : null,
    props.page.messages,
  );
  return (
    <div className="chat-column">
      {props.page.messagePage.hasEarlier && (
        <button
          type="button"
          className="load-earlier"
          onClick={() => {
            props.followLatest.current = false;
            props.setSearchJump(null);
            props.setMessageRead(null);
            props.setCursor({ beforeSequence: props.page.messages[0]!.sequence });
            if (props.scroll.current) props.scroll.current.scrollTop = 0;
          }}
        >
          上 20 条消息
          <Icon name="chevron" size={12} />
        </button>
      )}
      {props.page.messagePage.atStart && (
        <article
          className={
            'chat-message from-user' +
            (props.searchJump?.source.kind === 'ROOT_GOAL' ? ' search-message-target' : '')
          }
          data-root-goal={view.task.id}
          tabIndex={-1}
        >
          <ChatContent text={props.root.goal} />
          <AttachmentHistory
            associations={props.task.rootAttachments}
            taskId={view.task.id}
            authorizationVersion={view.task.authorizationVersion}
            revokeDisabled={
              props.cancelled ||
              view.task.status === 'ACCEPTED' ||
              props.isPending('revoke-attachment')
            }
            onRevoke={props.revokeAttachment}
          />
        </article>
      )}
      <TranscriptMessages {...props} preview={preview} />
      <TranscriptReply {...props} streaming={!!preview} />
      {props.pageError && (
        <p className="model-reason" role="alert">
          {props.pageError}
        </p>
      )}
      {(!props.page.messagePage.latest || props.searchJump) && (
        <button
          type="button"
          className="load-latest"
          onClick={() => {
            props.followLatest.current = true;
            props.setSearchJump(null);
            props.setMessageRead(null);
            props.setCursor('latest');
            props.scroll.current?.focus({ preventScroll: true });
          }}
        >
          {atLocatedAnswer ? '结束定位' : '回到最新消息'}
        </button>
      )}
      <CoordinationStatus task={props.task} openArtifact={(hash) => void props.openPublic(hash)} />
      <AdvisoryDisclosure
        advisories={props.task.reasoningAdvisories}
        onOpen={(id) => {
          props.reasoning.select(id);
          props.openPanel('reasoning');
        }}
        onArtifact={(hash) => void props.openPublic(hash)}
      />
      <CurrentReasoningStatus {...props} />
      {props.review && props.currentCandidate && candidate && (
        <section className="chat-review-decision" aria-label="候选结果决定">
          <div>
            <strong>当前候选等待你的决定</strong>
            <small>
              {props.review.workspaceReviewRequired
                ? '请先在「文件与修改」中批准当前工作副本，再确认完成。'
                : '审阅原件后，可确认完成或继续改进。'}
            </small>
          </div>
          <button
            type="button"
            className="primary-button"
            disabled={!props.review.canApprove}
            onClick={props.review.onApprove}
          >
            确认完成此版本
          </button>
          <button
            type="button"
            className="text-button"
            disabled={!props.review.canReject}
            onClick={props.review.onReject}
          >
            继续改进
          </button>
          <button
            type="button"
            className="text-button"
            onClick={props.openCandidate}
            disabled={props.isPending(`candidate-artifact:${candidate.artifactHash}`)}
          >
            查看候选
          </button>
        </section>
      )}
      {pendingApproval && (
        <ApprovalCard
          request={pendingApproval}
          pending={props.approvals.view?.pendingCount ?? 1}
          busy={props.isPending('approval-' + pendingApproval.id)}
          onDecision={(decision) => props.decideApproval(pendingApproval, decision)}
          onDetails={props.openResources}
        />
      )}
      {!pendingApproval && !!props.approvals.view?.pendingCount && (
        <button className="text-button" onClick={props.openResources}>
          有 {props.approvals.view.pendingCount} 项操作等待批准
        </button>
      )}
    </div>
  );
}
type TranscriptScrollProps = {
  onForkMessage: MessageActionsProps['onForkMessage'];
  scroll: UserWorkspaceController['scroll'];
  followLatest: UserWorkspaceController['followLatest'];
  setAtBottom: UserWorkspaceController['setAtBottom'];
  page: UserWorkspaceController['page'];
  setSearchJump: UserWorkspaceController['setSearchJump'];
  setMessageRead: UserWorkspaceController['setMessageRead'];
  setCursor: UserWorkspaceController['setCursor'];
  searchJump: UserWorkspaceController['searchJump'];
  view: UserWorkspaceController['view'];
  root: UserWorkspaceController['root'];
  task: UserWorkspaceController['task'];
  cancelled: UserWorkspaceController['cancelled'];
  isPending: UserWorkspaceController['isPending'];
  revokeAttachment: UserWorkspaceController['revokeAttachment'];
  openPublic: UserWorkspaceController['openPublic'];
  messageActivities: UserWorkspaceController['messageActivities'];
  turnTiming: UserWorkspaceController['turnTiming'];
  lastAssistantId: UserWorkspaceController['lastAssistantId'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
  openWorkbenchFile: UserWorkspaceController['openWorkbenchFile'];
  helpful: UserWorkspaceController['helpful'];
  toggleHelpful: UserWorkspaceController['toggleHelpful'];
  speakMessage: UserWorkspaceController['speakMessage'];
  pageError: UserWorkspaceController['pageError'];
  reasoning: UserWorkspaceController['reasoning'];
  openPanel: UserWorkspaceController['openPanel'];
  review: UserWorkspaceController['review'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  openCandidate: UserWorkspaceController['openCandidate'];
  candidate: UserWorkspaceController['candidate'];
  pendingApproval: UserWorkspaceController['pendingApproval'];
  approvals: UserWorkspaceController['approvals'];
  decideApproval: UserWorkspaceController['decideApproval'];
  openResources: UserWorkspaceController['openResources'];
  active: UserWorkspaceController['active'];
  reasoningOwnsWork: UserWorkspaceController['reasoningOwnsWork'];
  run: UserWorkspaceController['run'];
};
export function TranscriptScroll(props: TranscriptScrollProps) {
  useTranscriptFollow(
    props.scroll,
    props.followLatest,
    props.setAtBottom,
    props.page.messagePage.latest && !props.searchJump,
  );
  return (
    <div
      className="chat-scroll"
      ref={props.scroll}
      role="region"
      aria-label="主对话消息"
      tabIndex={0}
    >
      <TranscriptContent {...props} />
    </div>
  );
}
