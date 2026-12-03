import { useCallback, useState } from 'react';
import { AttachmentComposer } from './attachments-ui.js';
import { QueuedInput, queueNeedsReceipt } from './queued-input.js';
import { ChatDictationButton, ChatInput } from './features/chat/chat-ui.js';
import { ComposerControls } from './features/chat/composer-controls.js';
import { shouldSubmitOnEnter } from './features/settings/preferences.js';
import { Icon } from './icons.js';
import { TaskStopControls } from './task-stop-controls.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { TranscriptScroll } from './workspace-messages-view.js';
import { WorkspaceForkDialog } from './workspace-fork-dialog.js';
import type { ForkConversation } from './workspace-branch.js';
import { createWorkspacePermissionActions } from './workspace-permission-actions.js';
import { stopReasons } from './workspace-presentation.js';
type ComposerSubmitProps = {
  submissionGesture: UserWorkspaceController['submissionGesture'];
  renderedSubmissionAction: UserWorkspaceController['renderedSubmissionAction'];
  requestComposerSubmit: UserWorkspaceController['requestComposerSubmit'];
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  attachments: UserWorkspaceController['attachments'];
  reasoningBlocked: UserWorkspaceController['reasoningBlocked'];
  reasoning: UserWorkspaceController['reasoning'];
  isPending: UserWorkspaceController['isPending'];
  sendDisabled: UserWorkspaceController['sendDisabled'];
  message: UserWorkspaceController['message'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  submissionLabel: UserWorkspaceController['submissionLabel'];
  allowedActions: UserWorkspaceController['allowedActions'];
};
type OrdinarySubmitProps = Pick<
  ComposerSubmitProps,
  | 'message'
  | 'attachments'
  | 'pendingSubmission'
  | 'submissionLabel'
  | 'allowedActions'
  | 'sendDisabled'
  | 'reasoning'
>;
function ordinarySubmitAction(props: OrdinarySubmitProps) {
  const hasInput = props.message.trim() || props.attachments.hasItems || props.pendingSubmission;
  return {
    label: hasInput ? props.submissionLabel : props.allowedActions.resume ? '恢复任务' : '继续任务',
    disabled:
      props.sendDisabled ||
      !!props.reasoning.selectionError ||
      props.reasoning.pendingRecordInvalid,
  };
}
export function ComposerSubmit(props: ComposerSubmitProps) {
  const ordinary = ordinarySubmitAction(props);
  return (
    <button
      className="composer-send"
      type="submit"
      onPointerDown={(event) => {
        if (event.button === 0 && event.isPrimary)
          props.submissionGesture.beginPointer(event.pointerId, props.renderedSubmissionAction);
      }}
      onPointerCancel={(event) => props.submissionGesture.cancelPointer(event.pointerId)}
      onPointerLeave={(event) => props.submissionGesture.cancelPointer(event.pointerId)}
      onBlur={() => props.submissionGesture.cancel()}
      onClick={(event) => {
        event.preventDefault();
        props.requestComposerSubmit(
          event.currentTarget.form,
          props.submissionGesture.click(props.renderedSubmissionAction, event.detail > 0),
          event.currentTarget,
        );
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        if (event.repeat || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
          return;
        if (event.key === ' ') props.submissionGesture.beginSpace(props.renderedSubmissionAction);
        else
          props.requestComposerSubmit(
            event.currentTarget.form,
            props.submissionGesture.beginKeyboard(props.renderedSubmissionAction),
            event.currentTarget,
          );
      }}
      onKeyUp={(event) => {
        if (event.key !== ' ') return;
        event.preventDefault();
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
          props.submissionGesture.cancel();
          return;
        }
        props.requestComposerSubmit(
          event.currentTarget.form,
          props.submissionGesture.takeSpace(),
          event.currentTarget,
        );
      }}
      disabled={
        props.reasoningDraft
          ? props.attachments.hasItems ||
            props.reasoningBlocked ||
            !!props.reasoning.rejectedCode ||
            props.isPending('reasoning-start')
          : ordinary.disabled
      }
      aria-label={
        props.reasoningDraft
          ? props.reasoning.pending
            ? '核对并重试推理提交'
            : '开始推理'
          : ordinary.label
      }
      title={
        props.reasoningDraft
          ? props.reasoning.pending
            ? '核对原推理提交'
            : '发起双助手讨论'
          : ordinary.label
      }
    >
      <Icon
        name={
          props.isPending('submit-user') || props.isPending('reasoning-start')
            ? 'clock'
            : 'arrow-up'
        }
        size={21}
      />
    </button>
  );
}
type ComposerActionsProps = {
  active: UserWorkspaceController['active'];
  message: UserWorkspaceController['message'];
  attachments: UserWorkspaceController['attachments'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  task: UserWorkspaceController['task'];
  perform: UserWorkspaceController['perform'];
  isPending: UserWorkspaceController['isPending'];
  submissionGesture: UserWorkspaceController['submissionGesture'];
  renderedSubmissionAction: UserWorkspaceController['renderedSubmissionAction'];
  requestComposerSubmit: UserWorkspaceController['requestComposerSubmit'];
  reasoningBlocked: UserWorkspaceController['reasoningBlocked'];
  reasoning: UserWorkspaceController['reasoning'];
  sendDisabled: UserWorkspaceController['sendDisabled'];
  submissionLabel: UserWorkspaceController['submissionLabel'];
  allowedActions: UserWorkspaceController['allowedActions'];
};
export function ComposerActions(props: ComposerActionsProps) {
  return (
    <>
      {props.active &&
      !props.message.trim() &&
      !props.attachments.hasItems &&
      !props.pendingSubmission &&
      !props.reasoningDraft ? (
        <TaskStopControls
          compact
          task={props.task}
          perform={props.perform}
          isPending={props.isPending}
        />
      ) : (
        <ComposerSubmit {...props} />
      )}
    </>
  );
}
type ComposerFooterProps = {
  connections: UserWorkspaceController['connections'];
  taskResources: UserWorkspaceController['taskResources'];
  collaborationModel: UserWorkspaceController['collaborationModel'];
  task: UserWorkspaceController['task'];
  clusterStrategy: UserWorkspaceController['clusterStrategy'];
  openPanel: UserWorkspaceController['openPanel'];
  ultra: UserWorkspaceController['ultra'];
  permission: UserWorkspaceController['permission'];
  perform: UserWorkspaceController['perform'];
  view: UserWorkspaceController['view'];
  openCollaboration: UserWorkspaceController['openCollaboration'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  cancelled: UserWorkspaceController['cancelled'];
  attachments: UserWorkspaceController['attachments'];
  openResources: UserWorkspaceController['openResources'];
  openSettings: UserWorkspaceController['openSettings'];
  reasoning: UserWorkspaceController['reasoning'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  active: UserWorkspaceController['active'];
  message: UserWorkspaceController['message'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  isPending: UserWorkspaceController['isPending'];
  submissionGesture: UserWorkspaceController['submissionGesture'];
  renderedSubmissionAction: UserWorkspaceController['renderedSubmissionAction'];
  requestComposerSubmit: UserWorkspaceController['requestComposerSubmit'];
  reasoningBlocked: UserWorkspaceController['reasoningBlocked'];
  sendDisabled: UserWorkspaceController['sendDisabled'];
  submissionLabel: UserWorkspaceController['submissionLabel'];
  allowedActions: UserWorkspaceController['allowedActions'];
};
export function ComposerFooter(props: ComposerFooterProps) {
  return (
    <div className="composer-bottom">
      <ComposerControls
        connections={props.connections}
        taskResources={props.taskResources ?? null}
        model={props.collaborationModel}
        collaborationActive={!!props.task.collaboration}
        {...(props.clusterStrategy ? { clusterActive: props.clusterStrategy } : {})}
        onConfigureCluster={() => props.openPanel('agents')}
        openSettings={props.openSettings}
        ultraReady={props.ultra}
        {...(props.permission.view
          ? {
              permissionPreset: props.permission.view.preset,
              permissionEnforcement: props.permission.view.enforcement,
              onPermissionPreset: createWorkspacePermissionActions(props).selectPreset,
            }
          : {})}
        onConfigureCollaboration={props.openCollaboration}
        onConfigureModel={() => {
          props.openPanel('models');
          props.setHandoffOpen(true);
        }}
        additions={[
          ...(!props.cancelled
            ? [
                {
                  label: '添加文件',
                  description: 'PDF、UTF-8 文本、代码和数据',
                  icon: 'paperclip' as const,
                  action: props.attachments.addFiles,
                },
                {
                  label: '从资料空间选择',
                  description: '仅附加所选文档',
                  icon: 'folder' as const,
                  action: () => props.attachments.setPickerOpen(true),
                },
              ]
            : []),
          {
            label: '文件与工作副本',
            description: '查看获准项目、修改和工具',
            icon: 'folder',
            action: () => props.openPanel('files'),
          },
          {
            label: '资料与上下文',
            description: '知识库、来源与任务约束',
            icon: 'paperclip',
            action: props.openResources,
          },
          {
            label: '深入推理',
            description: '用输入框中的问题发起双助手讨论',
            icon: 'reasoning',
            action: () => {
              if (!props.reasoning.pending)
                props.reasoning.setSelection({ ...props.reasoning.selection, enabled: true });
              props.openPanel('reasoning');
            },
          },
        ]}
        approvals={[
          {
            label: '当前权限范围',
            description: '真实项目、修改和隔离执行授权',
            icon: 'shield',
            action: props.openResources,
          },
          {
            label: '修改审查',
            description: '检查工作副本的确切版本',
            icon: 'compose',
            action: () => props.openPanel('files'),
          },
          {
            label: '结果验收',
            description: props.currentCandidate ? '审阅当前候选' : '查看已有证据',
            icon: 'folder',
            action: () => props.openPanel('evidence'),
          },
        ]}
      />
      <ChatDictationButton inputId="followup-message" />
      {<ComposerActions {...props} />}
    </div>
  );
}
type ComposerFormProps = {
  submissionGesture: UserWorkspaceController['submissionGesture'];
  renderedSubmissionAction: UserWorkspaceController['renderedSubmissionAction'];
  currentSubmissionAction: UserWorkspaceController['currentSubmissionAction'];
  continueTask: UserWorkspaceController['continueTask'];
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  reasoning: UserWorkspaceController['reasoning'];
  openPanel: UserWorkspaceController['openPanel'];
  isPending: UserWorkspaceController['isPending'];
  attachments: UserWorkspaceController['attachments'];
  cancelled: UserWorkspaceController['cancelled'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  message: UserWorkspaceController['message'];
  updateMessage: UserWorkspaceController['updateMessage'];
  requestComposerSubmit: UserWorkspaceController['requestComposerSubmit'];
  connections: UserWorkspaceController['connections'];
  taskResources: UserWorkspaceController['taskResources'];
  collaborationModel: UserWorkspaceController['collaborationModel'];
  task: UserWorkspaceController['task'];
  clusterStrategy: UserWorkspaceController['clusterStrategy'];
  ultra: UserWorkspaceController['ultra'];
  permission: UserWorkspaceController['permission'];
  perform: UserWorkspaceController['perform'];
  view: UserWorkspaceController['view'];
  openCollaboration: UserWorkspaceController['openCollaboration'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  openResources: UserWorkspaceController['openResources'];
  openSettings: UserWorkspaceController['openSettings'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  active: UserWorkspaceController['active'];
  reasoningBlocked: UserWorkspaceController['reasoningBlocked'];
  sendDisabled: UserWorkspaceController['sendDisabled'];
  submissionLabel: UserWorkspaceController['submissionLabel'];
  allowedActions: UserWorkspaceController['allowedActions'];
};
export function ComposerForm(props: ComposerFormProps) {
  return (
    <form
      className="chat-composer"
      onSubmit={(event) => {
        event.preventDefault();
        const identity = props.submissionGesture.submit(
          props.renderedSubmissionAction,
          props.currentSubmissionAction(),
        );
        if (identity) props.continueTask(identity);
      }}
      onReset={() => props.submissionGesture.cancel()}
    >
      {(props.reasoningDraft || props.reasoning.selectionError) && (
        <div className="reasoning-draft-chip">
          <button type="button" onClick={() => props.openPanel('reasoning')}>
            <Icon name="reasoning" size={14} />
            深入推理
          </button>
          <button
            type="button"
            aria-label="改为普通消息"
            disabled={!!props.reasoning.pending || props.isPending('reasoning-start')}
            onClick={() =>
              props.reasoning.setSelection({ ...props.reasoning.selection, enabled: false })
            }
          >
            ×
          </button>
        </div>
      )}
      <label className="sr-only" htmlFor="followup-message">
        后续补充消息
      </label>
      <AttachmentComposer
        controller={props.attachments}
        disabled={props.cancelled}
        {...(props.pendingSubmission?.attachments
          ? { frozen: props.pendingSubmission.attachments }
          : {})}
      />
      {props.reasoningDraft && props.attachments.hasItems && (
        <p className="attachment-status">
          附件保留在普通消息草稿中；请先改为普通消息发送，再在任务内发起推理。
        </p>
      )}
      <ChatInput
        id="followup-message"
        aria-keyshortcuts="F4"
        value={props.message}
        maxLength={32768}
        disabled={props.cancelled}
        onChange={(event) => props.updateMessage(event.target.value)}
        placeholder={props.reasoningDraft ? '要单独推理的具体问题' : '随心输入'}
        onKeyDown={(event) => {
          if (shouldSubmitOnEnter(event)) {
            event.preventDefault();
            if (!event.repeat)
              props.requestComposerSubmit(
                event.currentTarget.form,
                props.submissionGesture.beginKeyboard(props.renderedSubmissionAction),
              );
          }
        }}
      />
      <ComposerFooter {...props} />
    </form>
  );
}
type ReasoningComposerFeedbackProps = {
  reasoning: UserWorkspaceController['reasoning'];
  reasoningQuestionInvalid: UserWorkspaceController['reasoningQuestionInvalid'];
  reasoningTargetStale: UserWorkspaceController['reasoningTargetStale'];
  run: UserWorkspaceController['run'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  view: UserWorkspaceController['view'];
  reasoningExecutionInvalid: UserWorkspaceController['reasoningExecutionInvalid'];
  reasoningRunTooShort: UserWorkspaceController['reasoningRunTooShort'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  taskResources: UserWorkspaceController['taskResources'];
  messageRef: UserWorkspaceController['messageRef'];
  updateMessage: UserWorkspaceController['updateMessage'];
};
export function ReasoningComposerFeedback(props: ReasoningComposerFeedbackProps) {
  const { reasoning, reasoningPolicy, run, view } = props;
  const issue =
    reasoning.selectionError ||
    reasoning.error ||
    reasoningPolicy.error ||
    (reasoning.pending && '推理提交待确认') ||
    (props.reasoningQuestionInvalid && '问题最多 8192 字符') ||
    (props.reasoningTargetStale && '请重新选择推理范围') ||
    (reasoningPolicy.data?.policy.mode === 'OFF' && '深入推理已关闭，可在设置中开启') ||
    (props.reasoningExecutionInvalid && '当前会话没有可用的推理模型') ||
    props.reasoningRunTooShort ||
    ((run?.state === 'PAUSED' || run?.state === 'PAUSING') && '请先恢复会话') ||
    (view.task.status === 'ACCEPTED' && '提交新消息后可发起推理') ||
    (props.pendingSubmission && '当前消息待确认');
  if (!issue && !reasoning.rejectedCode) return null;
  return (
    <div className="composer-feedback" role="status">
      {issue}
      {props.reasoning.rejectedCode && (
        <button
          type="button"
          className="text-button"
          onClick={() => {
            if (!props.messageRef.current.trim() && props.reasoning.pending)
              props.updateMessage(props.reasoning.pending.question);
            props.reasoning.reconfirmRejected();
          }}
        >
          重新确认
        </button>
      )}
    </div>
  );
}
type SubmissionFeedbackProps = OrdinarySubmitProps & {
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  reasoningQuestionInvalid: UserWorkspaceController['reasoningQuestionInvalid'];
  reasoningTargetStale: UserWorkspaceController['reasoningTargetStale'];
  run: UserWorkspaceController['run'];
  view: UserWorkspaceController['view'];
  reasoningExecutionInvalid: UserWorkspaceController['reasoningExecutionInvalid'];
  reasoningRunTooShort: UserWorkspaceController['reasoningRunTooShort'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  taskResources: UserWorkspaceController['taskResources'];
  messageRef: UserWorkspaceController['messageRef'];
  updateMessage: UserWorkspaceController['updateMessage'];
};
export function SubmissionFeedback(props: SubmissionFeedbackProps) {
  const ordinary = ordinarySubmitAction(props);
  return (
    <>
      {props.run?.state === 'PAUSED' &&
        props.run.reason === 'REASONING_PARTICIPATION_UNCONFIRMED' && (
          <div className="composer-feedback" role="status">
            {stopReasons[props.run.reason]}
            {!props.reasoningDraft &&
              !ordinary.disabled &&
              `点击输入框右下角的箭头可${ordinary.label}。`}
          </div>
        )}
      {(props.reasoning.selectionError ||
        props.reasoning.error ||
        props.reasoning.pending ||
        props.reasoningDraft) && <ReasoningComposerFeedback {...props} />}
    </>
  );
}
type ComposerContentProps = {
  submissionGesture: UserWorkspaceController['submissionGesture'];
  renderedSubmissionAction: UserWorkspaceController['renderedSubmissionAction'];
  currentSubmissionAction: UserWorkspaceController['currentSubmissionAction'];
  continueTask: UserWorkspaceController['continueTask'];
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  reasoning: UserWorkspaceController['reasoning'];
  openPanel: UserWorkspaceController['openPanel'];
  isPending: UserWorkspaceController['isPending'];
  attachments: UserWorkspaceController['attachments'];
  cancelled: UserWorkspaceController['cancelled'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  message: UserWorkspaceController['message'];
  updateMessage: UserWorkspaceController['updateMessage'];
  requestComposerSubmit: UserWorkspaceController['requestComposerSubmit'];
  connections: UserWorkspaceController['connections'];
  taskResources: UserWorkspaceController['taskResources'];
  collaborationModel: UserWorkspaceController['collaborationModel'];
  task: UserWorkspaceController['task'];
  clusterStrategy: UserWorkspaceController['clusterStrategy'];
  ultra: UserWorkspaceController['ultra'];
  permission: UserWorkspaceController['permission'];
  perform: UserWorkspaceController['perform'];
  view: UserWorkspaceController['view'];
  openCollaboration: UserWorkspaceController['openCollaboration'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  openResources: UserWorkspaceController['openResources'];
  openSettings: UserWorkspaceController['openSettings'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  active: UserWorkspaceController['active'];
  reasoningBlocked: UserWorkspaceController['reasoningBlocked'];
  sendDisabled: UserWorkspaceController['sendDisabled'];
  submissionLabel: UserWorkspaceController['submissionLabel'];
  allowedActions: UserWorkspaceController['allowedActions'];
  reasoningQuestionInvalid: UserWorkspaceController['reasoningQuestionInvalid'];
  reasoningTargetStale: UserWorkspaceController['reasoningTargetStale'];
  run: UserWorkspaceController['run'];
  reasoningExecutionInvalid: UserWorkspaceController['reasoningExecutionInvalid'];
  reasoningRunTooShort: UserWorkspaceController['reasoningRunTooShort'];
  messageRef: UserWorkspaceController['messageRef'];
  draftSaveError: UserWorkspaceController['draftSaveError'];
  messageTooLarge: UserWorkspaceController['messageTooLarge'];
  submissionError: UserWorkspaceController['submissionError'];
  queuedMessages: UserWorkspaceController['queuedMessages'];
  connectionIssue: UserWorkspaceController['connectionIssue'];
};
export function ComposerContent(props: ComposerContentProps) {
  return (
    <div className="chat-composer-width">
      <span className="sr-only" role="status">
        {props.queuedMessages.length ? `${props.queuedMessages.length} 条待发消息` : ''}
      </span>
      <QueuedInput
        messages={props.queuedMessages}
        waitingForReceipt={queueNeedsReceipt(props.view)}
        cancelled={props.cancelled}
        onReconcile={
          props.allowedActions.reconcile
            ? () => window.horae.reconcileUserTask({ taskId: props.view.task.id })
            : undefined
        }
      />
      <ComposerForm {...props} />
      <SubmissionFeedback {...props} />
      {props.task.paymentRequired && (
        <div className="composer-feedback" role="status">
          模型服务要求付款（HTTP 402）。请检查模型账户余额或计费设置。本次调用的费用仍待确认。
        </div>
      )}
      {(props.draftSaveError ||
        props.messageTooLarge ||
        props.submissionError ||
        props.pendingSubmission ||
        props.connectionIssue) && (
        <div className="composer-feedback" role="status">
          {props.draftSaveError ||
            props.submissionError ||
            (props.messageTooLarge
              ? '消息超过 64 KiB，请拆分后发送。'
              : props.pendingSubmission
                ? props.isPending('submit-user')
                  ? '正在发送消息…'
                  : '尚未确认发送，可以重试同一条消息。'
                : props.connectionIssue)}
        </div>
      )}
    </div>
  );
}
type ComposerDockProps = {
  submissionGesture: UserWorkspaceController['submissionGesture'];
  renderedSubmissionAction: UserWorkspaceController['renderedSubmissionAction'];
  currentSubmissionAction: UserWorkspaceController['currentSubmissionAction'];
  continueTask: UserWorkspaceController['continueTask'];
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  reasoning: UserWorkspaceController['reasoning'];
  openPanel: UserWorkspaceController['openPanel'];
  isPending: UserWorkspaceController['isPending'];
  attachments: UserWorkspaceController['attachments'];
  cancelled: UserWorkspaceController['cancelled'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  message: UserWorkspaceController['message'];
  updateMessage: UserWorkspaceController['updateMessage'];
  requestComposerSubmit: UserWorkspaceController['requestComposerSubmit'];
  connections: UserWorkspaceController['connections'];
  taskResources: UserWorkspaceController['taskResources'];
  collaborationModel: UserWorkspaceController['collaborationModel'];
  task: UserWorkspaceController['task'];
  clusterStrategy: UserWorkspaceController['clusterStrategy'];
  ultra: UserWorkspaceController['ultra'];
  permission: UserWorkspaceController['permission'];
  perform: UserWorkspaceController['perform'];
  view: UserWorkspaceController['view'];
  openCollaboration: UserWorkspaceController['openCollaboration'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  openResources: UserWorkspaceController['openResources'];
  openSettings: UserWorkspaceController['openSettings'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  active: UserWorkspaceController['active'];
  reasoningBlocked: UserWorkspaceController['reasoningBlocked'];
  sendDisabled: UserWorkspaceController['sendDisabled'];
  submissionLabel: UserWorkspaceController['submissionLabel'];
  allowedActions: UserWorkspaceController['allowedActions'];
  reasoningQuestionInvalid: UserWorkspaceController['reasoningQuestionInvalid'];
  reasoningTargetStale: UserWorkspaceController['reasoningTargetStale'];
  run: UserWorkspaceController['run'];
  reasoningExecutionInvalid: UserWorkspaceController['reasoningExecutionInvalid'];
  reasoningRunTooShort: UserWorkspaceController['reasoningRunTooShort'];
  messageRef: UserWorkspaceController['messageRef'];
  draftSaveError: UserWorkspaceController['draftSaveError'];
  messageTooLarge: UserWorkspaceController['messageTooLarge'];
  submissionError: UserWorkspaceController['submissionError'];
  queuedMessages: UserWorkspaceController['queuedMessages'];
  connectionIssue: UserWorkspaceController['connectionIssue'];
};
export function ComposerDock(props: ComposerDockProps) {
  return (
    <div className="chat-composer-dock">
      <ComposerContent {...props} />
    </div>
  );
}
type WorkspaceConversationProps = {
  forkConversation: ForkConversation;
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
  openSettings: UserWorkspaceController['openSettings'];
  active: UserWorkspaceController['active'];
  reasoningOwnsWork: UserWorkspaceController['reasoningOwnsWork'];
  run: UserWorkspaceController['run'];
  atBottom: UserWorkspaceController['atBottom'];
  submissionGesture: UserWorkspaceController['submissionGesture'];
  renderedSubmissionAction: UserWorkspaceController['renderedSubmissionAction'];
  currentSubmissionAction: UserWorkspaceController['currentSubmissionAction'];
  continueTask: UserWorkspaceController['continueTask'];
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  attachments: UserWorkspaceController['attachments'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  message: UserWorkspaceController['message'];
  updateMessage: UserWorkspaceController['updateMessage'];
  requestComposerSubmit: UserWorkspaceController['requestComposerSubmit'];
  connections: UserWorkspaceController['connections'];
  taskResources: UserWorkspaceController['taskResources'];
  collaborationModel: UserWorkspaceController['collaborationModel'];
  clusterStrategy: UserWorkspaceController['clusterStrategy'];
  ultra: UserWorkspaceController['ultra'];
  permission: UserWorkspaceController['permission'];
  openCollaboration: UserWorkspaceController['openCollaboration'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  reasoningBlocked: UserWorkspaceController['reasoningBlocked'];
  sendDisabled: UserWorkspaceController['sendDisabled'];
  submissionLabel: UserWorkspaceController['submissionLabel'];
  allowedActions: UserWorkspaceController['allowedActions'];
  reasoningQuestionInvalid: UserWorkspaceController['reasoningQuestionInvalid'];
  reasoningTargetStale: UserWorkspaceController['reasoningTargetStale'];
  reasoningExecutionInvalid: UserWorkspaceController['reasoningExecutionInvalid'];
  reasoningRunTooShort: UserWorkspaceController['reasoningRunTooShort'];
  messageRef: UserWorkspaceController['messageRef'];
  draftSaveError: UserWorkspaceController['draftSaveError'];
  messageTooLarge: UserWorkspaceController['messageTooLarge'];
  submissionError: UserWorkspaceController['submissionError'];
  queuedMessages: UserWorkspaceController['queuedMessages'];
  connectionIssue: UserWorkspaceController['connectionIssue'];
};
import { BrowserTaskControls } from './features/chat/browser-task-controls.js';
export function WorkspaceConversation(props: WorkspaceConversationProps) {
  const [forkBoundary, setForkBoundary] = useState<number | null>(null);
  const closeFork = useCallback(() => setForkBoundary(null), []);
  return (
    <section className="chat-main" aria-label="工作对话">
      <BrowserTaskControls taskId={props.task.view.task.id} />
      <div className="chat-transcript-stage">
        <TranscriptScroll {...props} onForkMessage={setForkBoundary} />
        {!props.atBottom && props.page.messagePage.latest && !props.searchJump && (
          <button
            type="button"
            className="scroll-to-bottom"
            onClick={() => {
              const viewport = props.scroll.current;
              if (!viewport) return;
              props.followLatest.current = true;
              viewport.scrollTop = viewport.scrollHeight;
              props.setAtBottom(true);
              viewport.focus({ preventScroll: true });
            }}
          >
            <Icon name="arrow-down" size={15} />
            回到最新
          </button>
        )}
      </div>
      {forkBoundary !== null && (
        <WorkspaceForkDialog
          task={props.task}
          throughSequence={forkBoundary}
          forkConversation={props.forkConversation}
          onClose={closeFork}
        />
      )}
      <ComposerDock {...props} />
    </section>
  );
}
