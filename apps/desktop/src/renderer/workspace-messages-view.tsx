import { SummaryReaderHost } from './features/chat/summary-reader-host.js';
import { t } from './i18n.js';
import { stopReasons } from './workspace-presentation.js';
import { Fragment, type ReactNode } from 'react';
import { WorkspaceAccessPrompt } from './workspace-access.js';
import { ApprovalCard } from './approval-ui.js';
import { AttachmentHistory } from './attachments-ui.js';
import {
  useAssistantAnswerPreview,
  ToolPreparation,
  RateLimitWait,
  keyedTranscriptEntries,
  transcriptEntryKey,
  type TranscriptEntry,
} from './features/chat/assistant-preview.js';
import { CoordinationStatus } from './coordination-status.js';
import { ActivityInline } from './features/chat/activity-inline.js';
import { activityNote } from './features/chat/activity-format.js';
import { TranscriptChanges, useTranscriptChanges } from './features/chat/change-inline.js';
import { ChatContent } from './features/chat/chat-ui.js';
import { ReplyRunActivity } from './features/chat/reply-run-activity.js';
import { ReasoningRequestActivity } from './features/chat/reasoning-request-activity.js';
import { readyDialogueReport, settlingDialogueCall } from './reasoning-sidebar-model.js';
import { ToolActivity } from './features/chat/tool-activity.js';
import { PaperTurnResults, usePaperTurnIds } from './paper-results.js';
import {
  ActivityBurst,
  ActivityNarration,
  activityBursts,
} from './features/chat/activity-burst.js';
import { useTranscriptFollow } from './features/chat/use-transcript-follow.js';
import { TranscriptOutline } from './features/chat/transcript-outline.js';
import { presentReadSequences } from './features/chat/read-sequence.js';
import {
  TranscriptFailure,
  isRecoveryNotice,
  repeatedFailures,
} from './features/chat/transcript-failure.js';
import { StoredMessageContent } from './features/chat/stored-message-content.js';
import { SummaryDisclosure } from './features/chat/summary-disclosure.js';
import { Icon } from './icons.js';
import { AdvisoryDisclosure } from './reasoning-policy-ui.js';
import { isPendingManualQuestion, ReasoningStatus } from './reasoning-ui.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { locatedTranscriptMessage, type ReportAnswerOrigin } from './message-navigation.js';
import { MessageActions, type MessageActionsProps } from './workspace-message-toolbar.js';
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
      aria-label={!('id' in entry) ? (entry.text ? t('回复预览') : t('思考预览')) : undefined}
      data-streaming={!item || undefined}
      data-stage={item?.kind === 'progress' || undefined}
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
          aria-label={t('报告对应的答复，返回对应报告')}
          title={t('返回对应报告')}
          onClick={() => props.onReturnToReport(reportAnswer)}
        >
          <Icon name="link" size={14} />
          {t('报告对应的答复')}
        </button>
      )}
      {group && <ActivityInline group={group} task={props.task} />}
      <StoredMessageContent message={entry} />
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
  preview?: ReturnType<typeof useAssistantAnswerPreview>;
  live?: TranscriptContentProps;
  liveActivity?: ReactNode;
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
        {t('深入推理 · 查看报告')}
        <Icon name="chevron" size={12} />
      </span>
      {question && <span className="transcript-report-question">{question}</span>}
      {request.numericUnconfirmed && (
        <span className="transcript-report-reason" role="status">
          {t('答复与推理报告的数值是否一致，尚未确认。')}
        </span>
      )}
    </button>
  );
}

function hiddenRequest(entry: MessageActionsProps['item']) {
  return (
    entry.role === 'user' &&
    (entry.internal || entry.excerpt.startsWith('The user explicitly rejected candidate artifact'))
  );
}

function TranscriptTool({
  entry,
  bursts,
  props,
}: {
  entry: MessageActionsProps['item'];
  bursts: ReturnType<typeof activityBursts>;
  props: TranscriptMessagesProps;
}) {
  const parts = bursts.runs.get(entry.id);
  const common = {
    task: props.task,
    hash: entry.artifactHash,
    proposalHash: proposalForMessage(entry, props.page),
  };
  return (
    <>
      <ActivityNarration text={bursts.narration.get(entry.id)} />
      {parts?.length ? (
        <ActivityBurst parts={parts} {...common} />
      ) : (
        <PaperTurnResults
          turnId={entry.turnId ?? ''}
          fallback={
            <ToolActivity
              {...common}
              group={props.messageActivities.get(entry.id)}
              kind={entry.kind}
              excerpt={
                entry.internal || (entry.kind === 'tool' && !entry.truncated) ? '' : entry.excerpt
              }
            />
          }
        />
      )}
    </>
  );
}

export function TranscriptMessages(props: TranscriptMessagesProps) {
  const returnToReport = (origin: ReportAnswerOrigin) => {
    props.reasoning.select(origin.reportWorkUnitId, origin);
    props.openPanel('reasoning');
  };
  const entries = props.page.messages;
  const changes = useTranscriptChanges(props.task, entries, props.messageActivities);
  const bursts = activityBursts(entries, props.messageActivities, usePaperTurnIds(), changes);
  const failures = repeatedFailures(entries, props.searchJump?.source);
  const rows = keyedTranscriptEntries(entries).map(({ entry, key }, index) => {
    if ('id' in entry) {
      if (bursts.inside.has(entry.id)) return null;
      if (hiddenRequest(entry)) return null;
      if (entry.kind === 'invalid') {
        return (
          <TranscriptFailure
            key={key}
            message={entry}
            count={failures.get(entry.id)}
            highlighted={locatedTranscriptMessage(entry, props.searchJump?.source)}
          />
        );
      }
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
      if (
        entry.role === 'assistant' &&
        entry.kind === 'progress' &&
        entry.excerpt === 'Continuing the provider session.' &&
        !entry.reasoningSummary &&
        !entry.reportRequest &&
        !props.messageActivities.has(entry.id) &&
        !locatedTranscriptMessage(entry, props.searchJump?.source)
      )
        return null;
      if (
        entry.role === 'assistant' &&
        entry.kind === 'progress' &&
        !entry.internal &&
        entry.excerpt.startsWith('Native tool batch rejected:') &&
        !locatedTranscriptMessage(entry, props.searchJump?.source)
      )
        return (
          <Fragment key={key}>
            {entry.reasoningSummary && (
              <SummaryDisclosure
                text={entry.reasoningSummary}
                operationId={entry.operationId}
                truncated={entry.reasoningSummaryTruncated}
              />
            )}
            <ToolActivity
              task={props.task}
              hash={entry.artifactHash}
              proposalHash={null}
              kind="progress"
              excerpt={entry.excerpt}
            />
          </Fragment>
        );
      if (entry.kind === 'tool' || entry.kind === 'recall' || entry.kind === 'cluster')
        return <TranscriptTool key={key} entry={entry} bursts={bursts} props={props} />;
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
  });
  const changeRows = new Map<string, ReactNode[]>();
  for (const [key, sets] of changes ?? []) {
    changeRows.set(
      key,
      sets.map((set) => <TranscriptChanges key={'change-' + set.rowId} {...props} set={set} />),
    );
  }
  const history = presentReadSequences(entries, rows, bursts, changeRows);
  return <TranscriptStream {...props} history={history} onReturnToReport={returnToReport} />;
}

function proposalForMessage(
  entry: MessageActionsProps['item'],
  page: TranscriptMessagesProps['page'],
) {
  return (
    page.turns.find((turn) => turn.id === entry.turnId)?.responseArtifactHash ??
    page.view.operations.find((op) => op.id === entry.operationId)?.artifactHash ??
    null
  );
}

/** Only this component subscribes to deltas. The history elements are reused between
 * paints, and the preview and its saved version stay siblings with the same key. */
function TranscriptStream(
  props: TranscriptMessagesProps & {
    history: ReactNode[];
    onReturnToReport: TranscriptMessageProps['onReturnToReport'];
  },
) {
  const { page, task, live } = props;
  const current = useAssistantAnswerPreview(
    task,
    page.messagePage.latest && !props.cancelled ? live?.run : null,
    page.messages,
  );
  const preview = props.preview ?? current;
  const rows = props.history.slice();
  if (preview?.text || preview?.reasoningSummary) {
    rows.push(
      <Fragment key={transcriptEntryKey(preview)}>
        <TranscriptMessage key="message" {...props} entry={preview} />
      </Fragment>,
    );
  }
  rows.push(
    <Fragment key="reply-activity">
      {preview?.rateLimitWait ? (
        <RateLimitWait {...preview.rateLimitWait} />
      ) : preview?.preparingTools ? (
        <ToolPreparation count={preview.preparingTools} />
      ) : preview?.reasoningSummary && !preview.text ? null : live ? (
        <TranscriptReply {...live} streaming={!!preview?.text} />
      ) : (
        props.liveActivity
      )}
    </Fragment>,
  );
  return <>{rows}</>;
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
  currentCandidate: UserWorkspaceController['currentCandidate'];
  openCandidate: UserWorkspaceController['openCandidate'];
  candidate: UserWorkspaceController['candidate'];
  permission: UserWorkspaceController['permission'];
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
    | 'messageActivities'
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
  const last = page.messages.at(-1);
  const continuing =
    last?.role === 'assistant' &&
    !last.historical &&
    (isRecoveryNotice(last) || last.kind === 'answer') &&
    rootTurns.some((turn) => turn.id === last.turnId);
  const phase =
    run?.state === 'PAUSING'
      ? 'stopping'
      : task.runtime?.contextManagement?.active
        ? 'context'
        : continuing
          ? 'continuing'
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
  if (!page.messagePage.latest || cancelled) return null;
  if (
    task.view.task.stopReason === 'EXECUTOR_ERROR' &&
    !page.messages.some(
      (m) =>
        m.kind === 'invalid' &&
        !isRecoveryNotice(m) &&
        task.turns.some((t) => t.runId === run?.id && t.id === m.turnId),
    )
  )
    return (
      <p className="composer-feedback" role="status">
        {t(stopReasons.EXECUTOR_ERROR!)}
      </p>
    );
  if (!showProgress) return null;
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
  const answering =
    props.streaming && (phase === 'waiting' || phase === 'working' || phase === 'continuing');
  const recentTool = page.messages.findLast(
    (message) =>
      message.kind === 'tool' &&
      rootTurns.some((item) => item.id === message.turnId) &&
      props.messageActivities.has(message.id),
  );
  const group = recentTool ? props.messageActivities.get(recentTool.id) : undefined;
  if (
    !answering &&
    phase === 'working' &&
    recentTool === page.messages.at(-1) &&
    group?.entries.some(
      (entry) => entry.status === 'RUNNING' && entry.pendingState === 'DISPATCHED',
    )
  )
    return null;
  return (
    <ReplyRunActivity
      phase={answering ? 'answering' : phase}
      group={group}
      note={recentTool && !recentTool.internal ? activityNote(recentTool.excerpt) : null}
      task={task}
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
  const { view, pendingApproval } = props;
  const target = props.searchJump?.source;
  const atLocatedAnswer =
    props.searchJump?.reportWorkUnitId &&
    target?.kind === 'MESSAGE' &&
    !props.page.hasMore &&
    props.page.messages.at(-1)?.id === target.messageId;
  const goToPage = (cursor: Parameters<typeof props.setCursor>[0]) => {
    props.followLatest.current = cursor === 'latest';
    props.setSearchJump(null);
    props.setMessageRead(null);
    props.setCursor(cursor);
    const viewport = props.scroll.current;
    if (viewport) {
      viewport.scrollTop = cursor === 'latest' ? viewport.scrollHeight : 0;
      viewport.focus({ preventScroll: true });
    }
  };
  return (
    <div className="chat-column">
      {props.page.messagePage.hasEarlier && (
        <button
          type="button"
          className="load-earlier"
          onClick={() => goToPage({ beforeSequence: props.page.messages[0]!.sequence })}
        >
          <Icon name="arrow-up" size={14} />
          {t('更早的消息')}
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
      <TranscriptMessages {...props} live={props} />
      {props.pageError && (
        <p className="model-reason" role="alert">
          {props.pageError}
        </p>
      )}
      {(!props.page.messagePage.latest || props.searchJump) && (
        <div className="history-actions">
          {props.page.hasMore && (
            <button
              type="button"
              className="load-latest"
              onClick={() => goToPage(props.page.nextSequence)}
            >
              {t('较新的消息')}
              <Icon name="chevron" size={12} />
            </button>
          )}
          <button type="button" className="load-latest" onClick={() => goToPage('latest')}>
            <Icon name="arrow-down" size={14} />
            {atLocatedAnswer ? t('结束定位') : t('回到最新消息')}
          </button>
        </div>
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
      {!pendingApproval && props.page.messagePage.latest && !props.searchJump && (
        <WorkspaceAccessPrompt {...props} />
      )}
      {pendingApproval && (
        <ApprovalCard
          key={pendingApproval.id}
          request={pendingApproval}
          task={props.task}
          pending={props.approvals.view?.pendingCount ?? 1}
          busy={props.isPending('approval-' + pendingApproval.id)}
          onDecision={(decision, reason) => props.decideApproval(pendingApproval, decision, reason)}
          onDetails={props.openResources}
        />
      )}
      {!pendingApproval && !!props.approvals.view?.pendingCount && (
        <button className="text-button" onClick={props.openResources}>
          {t('有 {count} 项操作等待批准', { count: props.approvals.view.pendingCount })}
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
  currentCandidate: UserWorkspaceController['currentCandidate'];
  openCandidate: UserWorkspaceController['openCandidate'];
  candidate: UserWorkspaceController['candidate'];
  permission: UserWorkspaceController['permission'];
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
    <SummaryReaderHost key={props.view.task.id}>
      <div
        className="chat-scroll"
        ref={props.scroll}
        role="region"
        aria-label={t('主对话消息')}
        tabIndex={0}
      >
        <TranscriptContent {...props} />
      </div>
      <TranscriptOutline key={props.view.task.id} view={props.scroll} />
    </SummaryReaderHost>
  );
}
