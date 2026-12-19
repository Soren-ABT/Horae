import { t } from './i18n.js';
import { useCallback, useRef, useState, type Ref } from 'react';
import { WorkspaceConnectionNotice } from './workspace-connection-notice.js';
import { ResourceReasoningEditor } from './resource-reasoning-editor.js';
import { configuredDiscussionLimit } from '../../../../packages/contracts/src/reasoning-dialogue.js';
import { attachmentActions, AttachmentComposer } from './attachments-ui.js';
import { AttachmentDropHint, useAttachmentDrop } from './attachment-drop.js';
import { QueuedInput, queueNeedsReceipt } from './queued-input.js';
import { ChatDictationButton, ChatInput } from './features/chat/chat-ui.js';
import { ComposerControls } from './features/chat/composer-controls.js';
import { SessionGoalComposer, useGoalMenu } from './features/chat/session-goal.js';
import { ComposerDelivery, DeliveryIcon } from './features/chat/composer-delivery.js';
import { chatModelLabel } from './resource-composer.js';
import { requestModeSwitch } from './resource-task-handoff.js';
import { shouldSubmitOnEnter } from './features/settings/preferences.js';
import { needsExplicitRetry } from './submission-gesture.js';
import { Icon } from './icons.js';
import { TaskStopControls } from './task-stop-controls.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { TranscriptScroll } from './workspace-messages-view.js';
import { WorkspaceForkDialog } from './workspace-fork-dialog.js';
import type { ForkConversation } from './workspace-branch.js';
import { createWorkspacePermissionActions } from './workspace-permission-actions.js';
type DeliveryProps = Pick<
  UserWorkspaceController,
  'requiresQueue' | 'delivery' | 'setDelivery' | 'awaitingApproval'
>;
type ComposerSubmitProps = DeliveryProps & {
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
    label: hasInput
      ? t(props.submissionLabel)
      : props.allowedActions.resume
        ? t('恢复任务')
        : t('继续任务'),
    disabled:
      props.sendDisabled ||
      !!props.reasoning.selectionError ||
      props.reasoning.pendingRecordInvalid,
  };
}
function deliveryCaption(props: ComposerSubmitProps) {
  if (props.reasoningDraft || props.isPending('submit-user')) return '';
  if (props.pendingSubmission) return t('重试');
  if (!props.message.trim() && !props.attachments.hasItems)
    return props.sendDisabled ? '' : props.allowedActions.resume ? t('恢复') : t('继续');
  if (props.delivery === 'interrupt') return t('中断并发送');
  if (props.delivery === 'save') return props.requiresQueue ? t('排队保存') : t('仅保存');
  return props.requiresQueue ? t('排队') : '';
}
export function ComposerSubmit(props: ComposerSubmitProps) {
  const ordinary = ordinarySubmitAction(props);
  const caption = deliveryCaption(props);
  const policy = props.reasoningDraft
    ? undefined
    : props.pendingSubmission
      ? 'retry'
      : props.message.trim() || props.attachments.hasItems
        ? props.delivery
        : undefined;
  return (
    <button
      className={caption ? 'composer-send with-caption' : 'composer-send'}
      data-delivery={policy}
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
            ? t('核对并重试推理提交')
            : t('开始推理')
          : ordinary.label
      }
      title={
        props.reasoningDraft
          ? props.reasoning.pending
            ? t('核对原推理提交')
            : props.reasoning.selection.poolExecution?.kind === 'SINGLE'
              ? t('独立求解')
              : t('发起双助手讨论')
          : ordinary.label
      }
    >
      {caption && <span aria-hidden="true">{caption}</span>}
      {props.isPending('submit-user') || props.isPending('reasoning-start') ? (
        <Icon name="hourglass" size={caption ? 16 : 20} running />
      ) : (
        <DeliveryIcon action={policy} queued={props.requiresQueue} size={caption ? 16 : 20} />
      )}
    </button>
  );
}
type ComposerActionsProps = DeliveryProps & {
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
  const hasDraft =
    props.message.trim() ||
    props.attachments.hasItems ||
    props.pendingSubmission ||
    props.reasoningDraft;
  return (
    <>
      {props.active && (
        <TaskStopControls
          compact
          task={props.task}
          perform={props.perform}
          isPending={props.isPending}
        />
      )}
      {((!props.active && !props.awaitingApproval) || hasDraft) && <ComposerSubmit {...props} />}
      {hasDraft &&
        props.allowedActions?.append !== false &&
        !props.pendingSubmission &&
        !props.reasoningDraft &&
        !props.isPending('submit-user') && <ComposerDelivery {...props} />}
    </>
  );
}
type ComposerFooterProps = DeliveryProps & {
  modelTriggerRef?: Ref<HTMLButtonElement>;
  connections: UserWorkspaceController['connections'];
  taskResources: UserWorkspaceController['taskResources'];
  resources: UserWorkspaceController['resources'];
  task: UserWorkspaceController['task'];
  clusterStrategy: UserWorkspaceController['clusterStrategy'];
  openPanel: UserWorkspaceController['openPanel'];
  ultra: UserWorkspaceController['ultra'];
  permission: UserWorkspaceController['permission'];
  perform: UserWorkspaceController['perform'];
  view: UserWorkspaceController['view'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  cancelled: UserWorkspaceController['cancelled'];
  attachments: UserWorkspaceController['attachments'];
  openResources: UserWorkspaceController['openResources'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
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
function workspaceModelOptions(props: ComposerFooterProps) {
  const boundModel =
    props.taskResources?.pools
      .flatMap((pool) => pool.members)
      .find(
        (m) => m.slot.modelBinding.connectionId === props.task.root.modelBinding.connectionId,
      ) ?? props.task.forkModel;
  const single = props.taskResources
    ? props.taskResources.preferences.strategy === 'SINGLE'
    : !!props.task.forkModel && !props.clusterStrategy;
  const currentModel =
    boundModel && props.resources?.models.find((m) => m.id === boundModel.modelEntryId);
  const currentApi =
    boundModel && props.resources?.connections.find((api) => api.id === boundModel.apiConnectionId);
  const selectedId =
    boundModel &&
    boundModel.modelRevision === currentModel?.revision &&
    boundModel.apiRevision === currentApi?.revision
      ? boundModel.modelEntryId
      : null;
  const model =
    currentModel && props.resources && selectedId
      ? chatModelLabel(props.resources, currentModel)
      : props.task.root.modelBinding.model;
  return {
    ...(props.resources &&
      (single || props.taskResources) && {
        taskPicker: {
          catalog: props.resources,
          label: model,
          selectedId,
          ...(single && !selectedId && currentModel && { updatedId: currentModel.id }),
          locked:
            props.active ||
            props.cancelled ||
            props.task.view.task.status === 'ACCEPTED' ||
            !!props.pendingSubmission ||
            props.isPending('chat-model-handoff'),
          ...(props.task.runtime &&
            props.taskResources &&
            !props.cancelled &&
            props.task.view.task.status !== 'ACCEPTED' &&
            !props.pendingSubmission &&
            !props.isPending('switch-architecture') &&
            !['DRAINING', 'BLOCKED'].includes(
              props.task.runtime.architectureSwitch?.state ?? '',
            ) && {
              switchMode: (target: 'SINGLE' | 'ULTRA', id: string) =>
                void props.perform('switch-architecture', () =>
                  requestModeSwitch(props.task, target, id),
                ),
            }),
          select: (id: string) =>
            void props.perform('chat-model-handoff', () =>
              window.horae.handoffTaskModelResources({
                taskId: props.task.view.task.id,
                expectedRevision: props.task.view.task.revision,
                expectedResourcesRevision: props.resources!.revision,
                modelEntryId: id,
                reason: '用户在聊天输入框中切换模型',
              }),
            ),
        },
      }),
    model,
  };
}

export function ComposerFooter(props: ComposerFooterProps) {
  const goalMenu = useGoalMenu();
  return (
    <div className="composer-bottom">
      <ComposerControls
        {...(props.modelTriggerRef && { modelTriggerRef: props.modelTriggerRef })}
        connections={props.connections}
        taskResources={props.taskResources ?? null}
        {...workspaceModelOptions(props)}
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
        onConfigureModel={() => {
          props.openPanel('models');
          props.setHandoffOpen(true);
        }}
        additions={[
          ...(!props.cancelled ? attachmentActions(props.attachments) : []),
          ...goalMenu,
          {
            label: t('目标与硬约束'),
            description: t('随每轮重新构建的任务要求'),
            icon: 'target',
            action: props.openResources,
          },
          {
            label: t('计划'),
            description: t('查看当前计划和待办'),
            icon: 'plan',
            action: () => props.showWorkspaceTab('plan'),
          },
          {
            label: t('深入推理'),
            description: t('选择独立求解或双助手讨论'),
            icon: 'reasoning',
            dividerAfter: true,
            disabled:
              props.cancelled || !!props.reasoning.pending || props.isPending('reasoning-start'),
            action: () => {
              props.reasoning.setSelection({ ...props.reasoning.selection, enabled: true });
              if (
                !props.taskResources?.pools.some(
                  (p) => p.role === 'REASONING' && p.members.length,
                ) ||
                props.reasoningPolicy.data?.policy.mode === 'OFF'
              )
                props.openPanel('reasoning');
              else document.getElementById('followup-message')?.focus();
            },
          },
          {
            label: t('文件与工作副本'),
            description: t('查看获准项目、修改和工具'),
            icon: 'project-files',
            action: () => props.openPanel('files'),
          },
          {
            label: t('资料与上下文'),
            description: t('知识库、来源与任务约束'),
            icon: 'context',
            action: props.openResources,
          },
        ]}
        approvals={[
          {
            label: t('当前权限范围'),
            description: t('真实项目、修改和隔离执行授权'),
            icon: 'shield',
            action: props.openResources,
          },
          {
            label: t('修改审查'),
            description: t('检查工作副本的确切版本'),
            icon: 'diff',
            action: () => props.openPanel('files'),
          },
          {
            label: t('结果与证据'),
            description: props.currentCandidate ? t('查看当前答复与检查记录') : t('查看已有证据'),
            icon: 'evidence',
            action: () => props.openPanel('evidence'),
          },
        ]}
      />
      <ChatDictationButton inputId="followup-message" disabled={props.cancelled} />
      <ComposerActions {...props} />
    </div>
  );
}
type ComposerFormProps = DeliveryProps & {
  modelTriggerRef?: Ref<HTMLButtonElement>;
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
  resources: UserWorkspaceController['resources'];
  task: UserWorkspaceController['task'];
  clusterStrategy: UserWorkspaceController['clusterStrategy'];
  ultra: UserWorkspaceController['ultra'];
  permission: UserWorkspaceController['permission'];
  perform: UserWorkspaceController['perform'];
  view: UserWorkspaceController['view'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  openResources: UserWorkspaceController['openResources'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
  openSettings: UserWorkspaceController['openSettings'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  active: UserWorkspaceController['active'];
  reasoningBlocked: UserWorkspaceController['reasoningBlocked'];
  sendDisabled: UserWorkspaceController['sendDisabled'];
  submissionLabel: UserWorkspaceController['submissionLabel'];
  allowedActions: UserWorkspaceController['allowedActions'];
};
function followupHint(props: ComposerFormProps) {
  if (props.cancelled) return t('任务已取消');
  if (props.reasoningDraft) return t('要单独推理的具体问题');
  if (props.pendingSubmission) return t('继续起草下一条消息');
  if (props.delivery === 'interrupt') return t('发送后中断当前执行，按补充内容继续');
  if (props.delivery === 'save') return t('补充任务记录，仅保存消息');
  return props.requiresQueue ? t('补充下一条消息，发送后排队') : t('继续对话');
}
function draftChanged(props: ComposerFormProps) {
  return needsExplicitRetry(
    props.message,
    props.pendingSubmission?.message ?? props.reasoning.pending?.question,
    props.attachments.hasItems,
  );
}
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
            {t('深入推理')}
          </button>
          <button
            type="button"
            aria-label={t('改为普通消息')}
            disabled={!!props.reasoning.pending || props.isPending('reasoning-start')}
            onClick={() =>
              props.reasoning.setSelection({ ...props.reasoning.selection, enabled: false })
            }
          >
            ×
          </button>
        </div>
      )}
      {props.reasoningDraft && props.taskResources && (
        <ResourceReasoningEditor
          snapshot={props.taskResources}
          selection={props.reasoning.selection}
          disabled={!!props.reasoning.pending || props.isPending('reasoning-start')}
          onChange={props.reasoning.setSelection}
          rounds={configuredDiscussionLimit(props.reasoningPolicy.data?.policy.dialogue)}
        />
      )}
      <label className="sr-only" htmlFor="followup-message">
        {t('后续补充消息')}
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
          {t('附件保留在普通消息草稿中；请先改为普通消息发送，再在任务内发起推理。')}
        </p>
      )}
      <ChatInput
        id="followup-message"
        aria-keyshortcuts="F4"
        value={props.message}
        maxLength={32768}
        disabled={props.cancelled}
        onChange={(event) => props.updateMessage(event.target.value)}
        placeholder={followupHint(props)}
        onKeyDown={(event) => {
          if (shouldSubmitOnEnter(event)) {
            event.preventDefault();
            if (!event.repeat && !draftChanged(props))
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
  resources: UserWorkspaceController['resources'];
  messageRef: UserWorkspaceController['messageRef'];
  updateMessage: UserWorkspaceController['updateMessage'];
};
export function ReasoningComposerFeedback(props: ReasoningComposerFeedbackProps) {
  const { reasoning, reasoningPolicy, run, view } = props;
  const issue =
    reasoning.selectionError ||
    reasoning.error ||
    reasoningPolicy.error ||
    (reasoning.pending && t('推理提交待确认')) ||
    (props.reasoningQuestionInvalid && t('问题最多 8192 字符')) ||
    (props.reasoningTargetStale && t('请重新选择推理范围')) ||
    (reasoningPolicy.data?.policy.mode === 'OFF' && t('深入推理已关闭，可在设置中开启')) ||
    (props.reasoningExecutionInvalid && t('当前会话没有可用的推理模型')) ||
    props.reasoningRunTooShort ||
    ((run?.state === 'PAUSED' || run?.state === 'PAUSING') && t('请先恢复会话')) ||
    (view.task.status === 'ACCEPTED' && t('提交新消息后可发起推理')) ||
    (props.pendingSubmission && t('当前消息待确认'));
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
          {t('重新确认')}
        </button>
      )}
    </div>
  );
}
type SubmissionFeedbackProps = ReasoningComposerFeedbackProps &
  Pick<UserWorkspaceController, 'reasoningDraft'>;
export function SubmissionFeedback(props: SubmissionFeedbackProps) {
  if (
    props.reasoning.selectionError ||
    props.reasoning.error ||
    props.reasoning.pending ||
    props.reasoningDraft
  )
    return <ReasoningComposerFeedback {...props} />;
  return null;
}
type ComposerContentProps = DeliveryProps & {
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
  resources: UserWorkspaceController['resources'];
  task: UserWorkspaceController['task'];
  clusterStrategy: UserWorkspaceController['clusterStrategy'];
  ultra: UserWorkspaceController['ultra'];
  permission: UserWorkspaceController['permission'];
  perform: UserWorkspaceController['perform'];
  view: UserWorkspaceController['view'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  openResources: UserWorkspaceController['openResources'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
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
  applyQueued: UserWorkspaceController['applyQueued'];
  inbox: UserWorkspaceController['inbox'];
  connectionNotice: UserWorkspaceController['connectionNotice'];
};
export function ComposerContent(props: ComposerContentProps) {
  const modelTrigger = useRef<HTMLButtonElement>(null);
  const feedback =
    (props.draftSaveError && t(props.draftSaveError)) ||
    (props.submissionError && t(props.submissionError)) ||
    (props.messageTooLarge
      ? t('消息超过 64 KiB，请拆分后发送。')
      : props.pendingSubmission
        ? props.isPending('submit-user')
          ? t('正在发送消息…')
          : t('尚未确认发送，可以重试同一条消息。')
        : null);
  return (
    <div className="chat-composer-width">
      <QueuedInput
        key={props.view.task.id}
        taskId={props.view.task.id}
        inbox={props.inbox}
        messages={props.queuedMessages}
        waitingForReceipt={queueNeedsReceipt(props.view)}
        onApply={
          props.active || props.isPending('apply-inbox')
            ? undefined
            : (submissionId) => props.applyQueued({ submissionId })
        }
        cancelled={props.cancelled}
        onReconcile={
          props.allowedActions.reconcile
            ? () => window.horae.reconcileUserTask({ taskId: props.view.task.id })
            : undefined
        }
      />
      <SessionGoalComposer
        key={props.view.task.id}
        task={props.task}
        awaitingApproval={props.awaitingApproval}
      >
        <ComposerForm {...props} modelTriggerRef={modelTrigger} />
      </SessionGoalComposer>
      <SubmissionFeedback {...props} />
      {draftChanged(props) &&
        !props.isPending('submit-user') &&
        !props.isPending('reasoning-start') && (
          <div className="composer-feedback" role="status">
            {t('重试只核对上一条，当前草稿会保留。')}
          </div>
        )}
      {props.task.paymentRequired &&
        !props.task.messages.some(
          (m) =>
            m.operationId === props.task.turns.at(-1)?.operationId && m.failure?.status === 402,
        ) && (
          <div className="composer-feedback" role="status">
            {t(
              '模型服务要求付款（HTTP 402）。请检查模型账户余额或计费设置。本次调用的费用仍待确认。',
            )}
          </div>
        )}
      {feedback ? (
        <div className="composer-feedback" role="status">
          {feedback}
        </div>
      ) : (
        <WorkspaceConnectionNotice {...props} modelTrigger={modelTrigger} />
      )}
    </div>
  );
}
export function ComposerDock(props: ComposerContentProps) {
  return (
    <div className="chat-composer-dock">
      <ComposerContent {...props} />
    </div>
  );
}
type WorkspaceConversationProps = ComposerContentProps & {
  forkConversation: ForkConversation;
  scroll: UserWorkspaceController['scroll'];
  followLatest: UserWorkspaceController['followLatest'];
  setAtBottom: UserWorkspaceController['setAtBottom'];
  page: UserWorkspaceController['page'];
  setSearchJump: UserWorkspaceController['setSearchJump'];
  setMessageRead: UserWorkspaceController['setMessageRead'];
  setCursor: UserWorkspaceController['setCursor'];
  searchJump: UserWorkspaceController['searchJump'];
  root: UserWorkspaceController['root'];
  revokeAttachment: UserWorkspaceController['revokeAttachment'];
  openPublic: UserWorkspaceController['openPublic'];
  messageActivities: UserWorkspaceController['messageActivities'];
  turnTiming: UserWorkspaceController['turnTiming'];
  lastAssistantId: UserWorkspaceController['lastAssistantId'];
  busy: UserWorkspaceController['busy'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
  openWorkbenchFile: UserWorkspaceController['openWorkbenchFile'];
  helpful: UserWorkspaceController['helpful'];
  toggleHelpful: UserWorkspaceController['toggleHelpful'];
  speakMessage: UserWorkspaceController['speakMessage'];
  pageError: UserWorkspaceController['pageError'];
  openCandidate: UserWorkspaceController['openCandidate'];
  candidate: UserWorkspaceController['candidate'];
  pendingApproval: UserWorkspaceController['pendingApproval'];
  approvals: UserWorkspaceController['approvals'];
  decideApproval: UserWorkspaceController['decideApproval'];
  reasoningOwnsWork: UserWorkspaceController['reasoningOwnsWork'];
  atBottom: UserWorkspaceController['atBottom'];
};
import { BrowserTaskControls } from './features/chat/browser-task-controls.js';
export function WorkspaceConversation(props: WorkspaceConversationProps) {
  const [forkBoundary, setForkBoundary] = useState<number | null>(null);
  const closeFork = useCallback(() => setForkBoundary(null), []);
  const drop = useAttachmentDrop(
    props.attachments,
    Boolean(props.cancelled || props.pendingSubmission),
  );
  return (
    <section className="chat-main" aria-label={t('工作对话')} {...drop.handlers}>
      {drop.over && <AttachmentDropHint />}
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
            {t('回到最新')}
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
