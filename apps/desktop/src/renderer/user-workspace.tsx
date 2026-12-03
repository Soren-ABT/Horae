import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type {
  ModelResourceCatalog,
  TaskResourceSnapshot,
} from '../../../../packages/contracts/src/model-resources.js';
import type {
  UserInboxPage,
  UserSubmissionReceipt,
  UserTaskView,
} from '../../../../packages/contracts/src/user-task.js';
import type { ConnectionSummary, StoredEvent } from '../shared/types.js';
import { useActivityGroups } from './features/chat/activity-inline.js';
import type { SettingsSection } from './features/settings/registry.js';
import { toast } from './ui/toast.js';
import { createWorkspaceApprovalAction } from './workspace-approval-action.js';
import { createWorkspaceArtifactActions } from './workspace-artifact-actions.js';
import { workspaceDockKey, workspaceTaskReadKey } from './workspace-read-scope.js';
import { createWorkspaceAttachmentAction } from './workspace-attachment-action.js';
import { workspaceCandidateState } from './workspace-candidate-state.js';
import { useWorkspaceCommands } from './workspace-commands.js';
import { workspaceConnectionState } from './workspace-connection-state.js';
import { useWorkspaceDockState } from './workspace-dock-state.js';
import { WorkspaceView } from './workspace-dock-view.js';
import { useWorkspaceHistoryRead } from './workspace-history-read.js';
import { useWorkspaceMessageNavigation } from './workspace-message-navigation.js';
import { useWorkspacePermissionRead } from './workspace-permission-read.js';
import { workspacePanelNames } from './workspace-presentation.js';
import { createWorkspaceReasoningAction } from './workspace-reasoning-action.js';
import { workspaceReasoningState } from './workspace-reasoning-state.js';
import {
  createWorkspaceResearchIdentity,
  useWorkspaceResearchRead,
} from './workspace-research-read.js';
import { createWorkspaceReviewActions } from './workspace-review-actions.js';
import { createWorkspaceRunAction } from './workspace-run-action.js';
import { useWorkspaceShortcuts } from './workspace-shortcuts.js';
import { useWorkspaceActivityInspection } from './workspace-activity-inspection.js';
import { createWorkspaceSubmissionActions } from './workspace-submission-actions.js';
import { useWorkspaceSubmissionReads } from './workspace-submission-reads.js';
import { pendingInboxMessages } from './queued-input.js';
import { workspaceTranscriptState } from './workspace-transcript-state.js';

import type {
  NavigationProject,
  RunPresetVersion,
} from '../../../../packages/contracts/src/navigation.js';
import type {
  ResearchDeliveryAcknowledgment,
  UserResearchView,
} from '../../../../packages/contracts/src/research.js';
import { type PermissionStateView } from '../../../../packages/contracts/src/sandbox.js';
import { useTaskApprovals } from './approval-ui.js';
import { useAttachmentDraft } from './attachments-ui.js';
import type { SearchCommand } from './command-registry.js';
import { readMessageDraft, readPendingSubmission, saveMessageDraft } from './draft-storage.js';
import type {
  MessageSearchNavigation,
  ReportAnswerOrigin,
  TranscriptLocation,
} from './message-navigation.js';
import {
  messagePageSize,
  useMessagePage,
  type MessagePageCursor,
} from './message-page-controller.js';
import type { BranchWorkspaceNavigation } from './workspace-branch.js';
import './message-search-navigation.css';
import { useReasoningPolicy } from './reasoning-policy-ui.js';
import { useTaskReasoning } from './reasoning-ui.js';
import { taskReadIdentity } from './task-read-identity.js';
import { SubmissionGesture, type SubmissionActionIdentity } from './submission-gesture.js';

export type { WorkspaceTab } from './workspace-presentation.js';

export function useUserWorkspaceController({
  task,
  connections,
  modelExecution,
  busy,
  isPending,
  perform,
  onArtifact: _onArtifact,
  events,
  draftMessage,
  onDraftChange,
  presets = [],
  ultra = false,
  presetSteps = 40,
  clusterStrategy,
  project,
  openSettings,
  headerToolsHost,
  onCommandsChange,
  messageNavigation,
  conversationTitle,
  resources,
  taskResources,
  onTaskResources,
}: {
  task: UserTaskView;
  connections: ConnectionSummary[];
  modelExecution: boolean;
  background: boolean;
  busy: string;
  isPending: (label: string) => boolean;
  perform: (label: string, job: () => Promise<unknown>) => Promise<void>;
  onArtifact: (hash: string) => void;
  events: StoredEvent[];
  draftMessage?: string;
  onDraftChange?: (message: string) => void;
  presets?: RunPresetVersion[];
  ultra?: boolean;
  presetSteps?: number;
  clusterStrategy?: 'DELEGATED' | 'ULTRA';
  project?: NavigationProject;
  openSettings: (section: SettingsSection) => void;
  headerToolsHost?: HTMLElement | null;
  onCommandsChange?: (commands: SearchCommand[]) => void;
  messageNavigation?: MessageSearchNavigation | null;
  conversationTitle?: string;
  resources?: ModelResourceCatalog | null;
  taskResources?: TaskResourceSnapshot | null;
  onTaskResources?: (snapshot: TaskResourceSnapshot) => void;
}) {
  const [storedDraft] = useState(() => readMessageDraft(task.view.task.id));
  const [message, setMessage] = useState(draftMessage ?? storedDraft.value);
  const [draftSaveError, setDraftSaveError] = useState(
    storedDraft.error ||
      (draftMessage !== undefined && draftMessage !== storedDraft.value
        ? '当前草稿尚未写入本机；请保留窗口并重试保存。'
        : ''),
  );
  const [storedSubmission] = useState(() => readPendingSubmission(task.view.task.id));
  const [pendingSubmission, setPendingSubmission] = useState(storedSubmission.value);
  const attachments = useAttachmentDraft('task:' + task.view.task.id);
  const pendingSubmissionRef = useRef(pendingSubmission);
  pendingSubmissionRef.current = pendingSubmission;
  const [submissionGesture] = useState(() => new SubmissionGesture());

  const [submissionError, setSubmissionError] = useState(storedSubmission.error);
  const [submissionReceipt, setSubmissionReceipt] = useState<UserSubmissionReceipt | null>(null);
  const [delivery, setDelivery] = useState<'advance' | 'save' | 'interrupt'>('advance');
  const [inbox, setInbox] = useState<UserInboxPage | null>(null);
  const [inboxAfter, setInboxAfter] = useState(0);
  const [inboxError, setInboxError] = useState('');
  const messageRef = useRef(message);
  messageRef.current = message;
  const [automatic, setAutomatic] = useState(true);
  const [steps, setSteps] = useState(
    String(storedSubmission.value?.runPolicy?.maxSteps ?? task.run?.maxSteps ?? presetSteps),
  );
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [collaborationOpen, setCollaborationOpen] = useState(false);
  const [cursor, setCursor] = useState<MessagePageCursor>('latest');
  const [atBottom, setAtBottom] = useState(true);

  const [helpful, setHelpful] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem('horae.helpful-messages.v1') ?? '{}') as Record<
        string,
        boolean
      >;
    } catch {
      return {};
    }
  });
  const [searchJump, setSearchJump] = useState<TranscriptLocation | null>(null);
  const [messageRead, setMessageRead] = useState<MessageSearchNavigation | null>(null);
  const {
    page,
    error: pageError,
    resolvedSearchJump,
    reset: resetMessagePage,
  } = useMessagePage(task, cursor, searchJump);
  const activityGroups = useActivityGroups(page);
  const lastSearchJump = useRef<string | null>(null);
  const locatedSearchJump = useRef<string | null>(null);
  const [runEvents, setRunEvents] = useState(events);
  const [runEventsError, setRunEventsError] = useState('');
  const [reviewedCandidateHash, setReviewedCandidateHash] = useState<string | null>(null);
  const [researchView, setResearchView] = useState<UserResearchView | null>(null);
  const [researchLoading, setResearchLoading] = useState(true);
  const [researchError, setResearchError] = useState('');
  const [researchAck, setResearchAck] = useState<{
    candidate: string;
    identity: string;
    ack: ResearchDeliveryAcknowledgment;
  } | null>(null);
  const researchIdentity = createWorkspaceResearchIdentity(task);
  const researchRevision = task.view.task.revision;
  useWorkspaceResearchRead({
    setResearchLoading,
    task,
    setResearchView,
    setResearchError,
    researchIdentity,
    setResearchAck,
    researchRevision,
  });
  const researchAcknowledgment =
    researchView &&
    researchAck &&
    researchAck.identity === researchIdentity(researchView) &&
    researchAck.candidate === task.state.candidate?.artifactHash
      ? researchAck.ack
      : null;
  const scroll = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const [publicArtifact, setPublicArtifact] = useState<{
    content: string;
    hash: string;
    size: number;
    sourceText?: string;
    format?: 'markdown' | 'text';
    reviewHash?: string;
  } | null>(null);

  const {
    panel,
    openedTabs,
    recentFiles,
    summaryVisible,
    setSummaryVisible,
    lastWorkspaceTab,
    workspaceReadGeneration,
    workspaceAlive,
    currentArtifactScope,
    artifactScopeKey,
    showWorkspaceTab,
    hideWorkspace,
    openWorkbenchFile,
    updateWorkspacePage,
    openPanel,
    closeWorkspaceTab,
  } = useWorkspaceDockState({
    clearMessageRead: () => setMessageRead(null),
    clearPublicArtifact: () => setPublicArtifact(null),
    identity: workspaceDockKey(task),
    fileScope: workspaceTaskReadKey(task.view.task),
  });

  useWorkspaceActivityInspection(task.view.task.id, panel, showWorkspaceTab, hideWorkspace);
  useWorkspaceShortcuts({
    summaryVisible,
    panel,
    setSummaryVisible,
    submissionGesture,
    showWorkspaceTab,
    closeWorkspaceTab,
    openedTabs,
  });
  const { view, root, run, allowedActions } = task;
  const openDeliveredAnswer = (report: ReportAnswerOrigin) => {
    const { source } = report;
    if (source.taskId !== view.task.id) return;
    if (scroll.current?.checkVisibility({ visibilityProperty: true }))
      workspaceReadGeneration.current++;
    else hideWorkspace();
    followLatest.current = false;
    resetMessagePage();
    setMessageRead(null);
    setSearchJump({ id: crypto.randomUUID(), ...report });
    // Keep the current context when possible. Older answers get room for the surrounding exchange.
    setCursor(
      page.messages.some((message) => message.id === source.messageId)
        ? page.messagePage.afterSequence
        : Math.max(0, source.sequence - messagePageSize / 2),
    );
  };
  useWorkspaceHistoryRead({ panel, view, setRunEvents, setRunEventsError });
  const approvals = useTaskApprovals(view.task.id, view.task.revision);
  /*
   * The task's frozen permission preset. Loaded here rather than in the composer
   * so the chip in the task header and the menu in the composer read one value.
   */
  const [permission, setPermission] = useState<{
    view: PermissionStateView | null;
    refresh: () => Promise<void>;
  }>({ view: null, refresh: async () => {} });
  useWorkspacePermissionRead({ view, setPermission });
  const decideApproval = createWorkspaceApprovalAction({ approvals, perform, view });
  // The actor selects the real public tail after filtering local reasoning.
  // Sequence gaps are never interpreted as a public-message count.
  const ref = { taskId: view.task.id, expectedRevision: view.task.revision };
  const openResources = () => openPanel('context');
  const openCollaboration = () => {
    openPanel('models');
    setCollaborationOpen(true);
  };
  const collaborationModel =
    task.collaboration?.state.phase === 'REVIEW'
      ? task.collaboration.reviewer.modelBinding.model
      : root.modelBinding.model;
  useWorkspaceMessageNavigation({
    messageNavigation,
    lastSearchJump,
    view,
    workspaceReadGeneration,
    followLatest,
    setSearchJump,
    resetMessagePage,
    setMessageRead,
    setCursor,
    searchJump,
    resolvedSearchJump,
    locatedSearchJump,
    scroll,
    page,
  });

  const { connectionIssue, primaryConnectionIssue } = workspaceConnectionState({
    modelExecution,
    task,
    connections,
    taskResources,
    resources,
  });
  const { approved, candidate, currentCandidate } = workspaceCandidateState(task);

  const maximum = automatic ? Number(steps) : 1;
  const validSteps = Number.isInteger(maximum) && maximum >= 1 && maximum <= 200;
  const messageTooLarge = new TextEncoder().encode(message.trim()).byteLength > 65536;
  const cancelled = view.task.status === 'CANCELLED';
  const active = run?.state === 'ACTIVE' || run?.state === 'PAUSING';
  const queuedMessages = pendingInboxMessages(inbox, submissionReceipt);
  const requiresQueue =
    active ||
    queuedMessages.length > 0 ||
    view.operations.some((operation) =>
      ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(operation.status),
    ) ||
    task.toolRequests.some((request) =>
      ['QUEUED', 'DISPATCHED', 'RECOVERY_REQUIRED'].includes(request.state),
    );
  const submissionLabel = isPending('submit-user')
    ? '正在发送消息'
    : pendingSubmission
      ? '核对并重试上次提交'
      : delivery === 'interrupt'
        ? '中断并修改后推进'
        : delivery === 'save'
          ? requiresQueue
            ? '下个边界仅保存消息'
            : '保存为任务消息'
          : requiresQueue
            ? '下个边界应用并推进'
            : '提交并推进';
  const updateMessage = (value: string) => {
    messageRef.current = value;
    setMessage(value);
    onDraftChange?.(value);
    setDraftSaveError(saveMessageDraft(view.task.id, value));
  };
  const reasoning = useTaskReasoning({
    authorityIdentity: taskReadIdentity(task.view.task),
    taskId: view.task.id,
    revision: view.task.revision,
    defaultMaxCalls: Math.min(4, Math.max(1, Number(steps) || 1)),
    defaultRunMaxSteps: maximum,
    perform,
    onStarted: (input) => {
      if (messageRef.current.trim() !== input.question) return false;
      updateMessage('');
      return true;
    },
  });
  const reasoningPolicy = useReasoningPolicy(view.task.id, view.task.revision);
  const {
    reasoningDraft,
    reasoningOwnsWork,
    reasoningQuestionInvalid,
    reasoningMaximumRounds,
    reasoningRunStepLimit,
    reasoningTotalSteps,
    reasoningExecutionInvalid,
    reasoningRunTooShort,
    reasoningTargetStale,
    reasoningBlocked,
  } = workspaceReasoningState({
    taskResources,
    primaryConnectionIssue,
    reasoning,
    message,
    run,
    currentCandidate,
    candidate,
    pendingSubmission,
    reasoningPolicy,
    draftSaveError,
    cancelled,
    view,
  });
  const startReasoning = createWorkspaceReasoningAction({
    attachments,
    reasoningBlocked,
    reasoning,
    isPending,
    openPanel,
    view,
    run,
    message,
    reasoningMaximumRounds,
    reasoningRunStepLimit,
    reasoningTotalSteps,
  });

  const renderedSubmissionAction: SubmissionActionIdentity = {
    taskId: view.task.id,
    pendingSubmissionId: pendingSubmission?.submissionId ?? null,
  };
  const currentSubmissionAction = (): SubmissionActionIdentity => ({
    taskId: pendingSubmissionRef.current?.taskId ?? view.task.id,
    pendingSubmissionId: pendingSubmissionRef.current?.submissionId ?? null,
  });

  const { receiveSubmission, requestComposerSubmit, submitMessage, applyQueued } =
    createWorkspaceSubmissionActions({
      setSubmissionReceipt,
      pendingSubmissionRef,
      attachments,
      view,
      setPendingSubmission,
      setSubmissionError,
      messageRef,
      updateMessage,
      submissionGesture,
      currentSubmissionAction,
      isPending,
      message,
      messageTooLarge,
      allowedActions,
      delivery,
      validSteps,
      connectionIssue,
      requiresQueue,
      run,
      maximum,
      perform,
    });
  useWorkspaceSubmissionReads({
    pendingSubmission,
    submissionReceipt,
    view,
    receiveSubmission,
    setSubmissionError,
    attachments,
    inboxAfter,
    setInbox,
    setInboxError,
  });
  const { openPublic, onArtifact, openCandidate } = createWorkspaceArtifactActions({
    setMessageRead,
    workspaceReadGeneration,
    workspaceAlive,
    currentArtifactScope,
    artifactScopeKey,
    perform,
    setPublicArtifact,
    showWorkspaceTab,
    candidate,
    isPending,
    setReviewedCandidateHash,
  });

  const sendDisabled =
    isPending('submit-user') ||
    isPending('start-user') ||
    isPending('resume-user') ||
    cancelled ||
    (!pendingSubmission &&
      (message.trim() || attachments.hasItems
        ? !allowedActions.append ||
          !attachments.ready ||
          messageTooLarge ||
          (delivery !== 'save' && (!validSteps || !!connectionIssue))
        : (!allowedActions.start && !allowedActions.resume) || !!connectionIssue || !validSteps));
  const continueTask = createWorkspaceRunAction({
    currentSubmissionAction,
    submitMessage,
    reasoningDraft,
    startReasoning,
    reasoning,
    sendDisabled,
    message,
    attachments,
    pendingSubmission,
    allowedActions,
    run,
    perform,
    ref,
    maximum,
  });
  const panelNames = workspacePanelNames;
  const revokeAttachment = createWorkspaceAttachmentAction({ cancelled, view, isPending, perform });
  const manifest = task.instructionManifest;
  const pendingApproval = approvals.view?.requests.find((request) => request.status === 'PENDING');
  const commandActions = useRef({ openPanel, openCandidate, openSide: showWorkspaceTab });
  commandActions.current = { openPanel, openCandidate, openSide: showWorkspaceTab };
  useWorkspaceCommands({ onCommandsChange, panelNames, commandActions, view, candidate });
  // The reference folds a turn's tool calls under its "用时 …" row. The calls are
  // therefore rendered by the assistant reply, and the proposal messages for the
  // same turn are skipped; a turn with no reply keeps its cards.
  const { messageActivities, turnTiming, lastAssistantId } = workspaceTranscriptState(
    page,
    activityGroups,
  );
  const review = createWorkspaceReviewActions({
    task,
    currentCandidate,
    approved,
    cancelled,
    busy,
    allowedActions,
    message,
    reviewedCandidateHash,
    candidate,
    researchLoading,
    researchError,
    researchView,
    researchAcknowledgment,
    perform,
    ref,
  });
  const toggleHelpful = (hash: string) => {
    setHelpful((old) => {
      const next = { ...old };
      if (next[hash]) delete next[hash];
      else next[hash] = true;
      localStorage.setItem('horae.helpful-messages.v1', JSON.stringify(next));
      return next;
    });
  };
  const speakMessage = (text: string) => {
    const synth = window.speechSynthesis;
    if (!synth) {
      toast({ title: '无法朗读', description: '当前环境不支持语音合成。', tone: 'error' });
      return;
    }
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'zh-CN';
    synth.speak(utterance);
  };
  return {
    active,
    messageActivities,
    allowedActions,
    applyQueued,
    approvals,
    approved,
    atBottom,
    attachments,
    busy,
    cancelled,
    candidate,
    closeWorkspaceTab,
    clusterStrategy,
    collaborationModel,
    collaborationOpen,
    commandActions,
    connectionIssue,
    connections,
    continueTask,
    conversationTitle,
    currentCandidate,
    currentSubmissionAction,
    cursor,
    decideApproval,
    delivery,
    draftSaveError,
    followLatest,
    handoffOpen,
    headerToolsHost,
    helpful,
    hideWorkspace,
    inbox,
    inboxAfter,
    inboxError,
    isPending,
    lastAssistantId,
    lastSearchJump,
    lastWorkspaceTab,
    locatedSearchJump,
    manifest,
    maximum,
    message,
    messageNavigation,
    messageRead,
    messageRef,
    messageTooLarge,
    onArtifact,
    onCommandsChange,
    openSettings,
    onTaskResources,
    openCandidate,
    openCollaboration,
    openDeliveredAnswer,
    openPanel,
    openPublic,
    openResources,
    openWorkbenchFile,
    updateWorkspacePage,
    openedTabs,
    recentFiles,
    page,
    pageError,
    panel,
    panelNames,
    pendingApproval,
    pendingSubmission,
    pendingSubmissionRef,
    perform,
    permission,
    presets,
    project,
    publicArtifact,
    reasoning,
    reasoningBlocked,
    reasoningDraft,
    reasoningExecutionInvalid,
    reasoningMaximumRounds,
    reasoningRunStepLimit,
    reasoningTotalSteps,
    reasoningOwnsWork,
    reasoningPolicy,
    reasoningQuestionInvalid,
    reasoningRunTooShort,
    reasoningTargetStale,
    receiveSubmission,
    ref,
    renderedSubmissionAction,
    requestComposerSubmit,
    requiresQueue,
    researchAcknowledgment,
    researchError,
    researchIdentity,
    researchLoading,
    researchRevision,
    researchView,
    resetMessagePage,
    resolvedSearchJump,
    resources,
    review,
    reviewedCandidateHash,
    revokeAttachment,
    root,
    run,
    runEvents,
    runEventsError,
    scroll,
    searchJump,
    sendDisabled,
    setAtBottom,
    setAutomatic,
    setCollaborationOpen,
    setCursor,
    setDelivery,
    setHandoffOpen,
    setInbox,
    setInboxAfter,
    setInboxError,
    setMessageRead,
    setPendingSubmission,
    setPermission,
    setPublicArtifact,
    setResearchAck,
    setResearchError,
    setResearchLoading,
    setResearchView,
    setReviewedCandidateHash,
    setRunEvents,
    setRunEventsError,
    setSearchJump,
    setSteps,
    setSubmissionError,
    setSubmissionReceipt,
    setSummaryVisible,
    showWorkspaceTab,
    speakMessage,
    startReasoning,
    steps,
    submissionError,
    submissionGesture,
    submissionLabel,
    submissionReceipt,
    queuedMessages,
    submitMessage,
    summaryVisible,
    task,
    taskResources,
    toggleHelpful,
    turnTiming,
    ultra,
    updateMessage,
    validSteps,
    view,
    workspaceAlive,
    workspaceReadGeneration,
    currentArtifactScope,
    artifactScopeKey,
  };
}
export type UserWorkspaceController = ReturnType<typeof useUserWorkspaceController>;
type UserTaskWorkspaceProps = Parameters<typeof useUserWorkspaceController>[0] &
  BranchWorkspaceNavigation;

function UserTaskWorkspaceInstance(props: UserTaskWorkspaceProps) {
  const model = useUserWorkspaceController(props);
  const appendNote = useEffectEvent((event: Event) => {
    const { taskId, text } = (event as CustomEvent<{ taskId: string; text: string }>).detail;
    if (taskId === model.view.task.id)
      model.updateMessage([model.message, text].filter(Boolean).join('\n\n'));
  });
  useEffect(() => {
    const append = (event: Event) => appendNote(event);
    window.addEventListener('horae-browser-note', append);
    return () => window.removeEventListener('horae-browser-note', append);
  }, []);
  return (
    <WorkspaceView
      {...model}
      forkConversation={props.forkConversation}
      openBranch={props.openBranch}
    />
  );
}

export function UserTaskWorkspace(props: UserTaskWorkspaceProps) {
  return <UserTaskWorkspaceInstance key={props.task.view.task.id} {...props} />;
}
