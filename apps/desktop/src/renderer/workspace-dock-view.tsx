import { Activity, useMemo, useState } from 'react';
import { DocumentReader } from './document-reader.js';
import { ChangeReview } from './features/chat/change-card.js';
import { ChatContent, DockPanel } from './features/chat/chat-ui.js';
import { shouldSubmitOnEnter } from './features/settings/preferences.js';
import {
  PlanPanel,
  SideChatPanel,
  SideLauncher,
  SideSummaryCard,
  SourcesPanel,
  type SourceRequest,
  SubagentsPanel,
  TerminalPanel,
} from './features/chat/side-panel.js';
import { FileWorkbench } from './features/workbench/file-workbench.js';
import { ChangesPanel } from './features/workbench/changes-panel.js';
import { WorkbenchProvider } from './features/workbench/project-directory-view.js';
import { messageSearchTarget } from './message-navigation.js';
import { statusLabels } from './presentation.js';
import { ProjectToolHistory, UserProject } from './project.js';
import { RuntimeLearning } from './runtime-learning.js';
import { TaskAgents } from './task-agents.js';
import { TaskOverview, type TaskPanel } from './task-overview.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { UserWorkingCopy } from './working-copy.js';
import type { BranchWorkspaceNavigation } from './workspace-branch.js';
import { WorkspaceConversation } from './workspace-composer-view.js';
import { ContextPanel } from './workspace-context-view.js';
import {
  WorkspaceAgentsPanel,
  WorkspaceDetailsPanel,
  WorkspaceFilesPanel,
} from './workspace-details-view.js';
import {
  describeWorkspaceTabs,
  runStates,
  workspaceTabId,
  type WorkspaceToolTab,
} from './workspace-presentation.js';
import { workspaceTaskReadKey } from './workspace-read-scope.js';
import { RecentFiles } from './workspace-recent-files-view.js';
import { RunHistoryPanel } from './workspace-run-history-view.js';
import { ArtifactDialog } from './workspace.js';
type WorkspaceDockProps = {
  openDeliveredAnswer: UserWorkspaceController['openDeliveredAnswer'];
  sourceRequest: SourceRequest | null;
  recentFiles: UserWorkspaceController['recentFiles'];
  openBranch: BranchWorkspaceNavigation['openBranch'];
  panel: UserWorkspaceController['panel'];
  openWorkbenchFile: UserWorkspaceController['openWorkbenchFile'];
  updateWorkspacePage: UserWorkspaceController['updateWorkspacePage'];
  openedTabs: UserWorkspaceController['openedTabs'];
  hideWorkspace: UserWorkspaceController['hideWorkspace'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
  closeWorkspaceTab: UserWorkspaceController['closeWorkspaceTab'];
  conversationTitle: UserWorkspaceController['conversationTitle'];
  view: UserWorkspaceController['view'];
  run: UserWorkspaceController['run'];
  task: UserWorkspaceController['task'];
  openPanel: UserWorkspaceController['openPanel'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  openPublic: UserWorkspaceController['openPublic'];
  openResources: UserWorkspaceController['openResources'];
  publicArtifact: UserWorkspaceController['publicArtifact'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  taskResources: UserWorkspaceController['taskResources'];
  isPending: UserWorkspaceController['isPending'];
  reasoning: UserWorkspaceController['reasoning'];
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  candidate: UserWorkspaceController['candidate'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  reasoningTargetStale: UserWorkspaceController['reasoningTargetStale'];
  root: UserWorkspaceController['root'];
  connections: UserWorkspaceController['connections'];
  presets: UserWorkspaceController['presets'];
  project: UserWorkspaceController['project'];
  manifest: UserWorkspaceController['manifest'];
  approvals: UserWorkspaceController['approvals'];
  decideApproval: UserWorkspaceController['decideApproval'];
  researchView: UserWorkspaceController['researchView'];
  onArtifact: UserWorkspaceController['onArtifact'];
  setResearchView: UserWorkspaceController['setResearchView'];
  setResearchError: UserWorkspaceController['setResearchError'];
  researchIdentity: UserWorkspaceController['researchIdentity'];
  setResearchAck: UserWorkspaceController['setResearchAck'];
  researchAcknowledgment: UserWorkspaceController['researchAcknowledgment'];
  openCandidate: UserWorkspaceController['openCandidate'];
  handoffOpen: UserWorkspaceController['handoffOpen'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  collaborationOpen: UserWorkspaceController['collaborationOpen'];
  setCollaborationOpen: UserWorkspaceController['setCollaborationOpen'];
  resources: UserWorkspaceController['resources'];
  onTaskResources: UserWorkspaceController['onTaskResources'];
  ultra: UserWorkspaceController['ultra'];
  steps: UserWorkspaceController['steps'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  setSteps: UserWorkspaceController['setSteps'];
  setAutomatic: UserWorkspaceController['setAutomatic'];
  delivery: UserWorkspaceController['delivery'];
  setDelivery: UserWorkspaceController['setDelivery'];
  requiresQueue: UserWorkspaceController['requiresQueue'];
  inbox: UserWorkspaceController['inbox'];
  inboxError: UserWorkspaceController['inboxError'];
  active: UserWorkspaceController['active'];
  cancelled: UserWorkspaceController['cancelled'];
  applyQueued: UserWorkspaceController['applyQueued'];
  inboxAfter: UserWorkspaceController['inboxAfter'];
  setInboxAfter: UserWorkspaceController['setInboxAfter'];
  runEventsError: UserWorkspaceController['runEventsError'];
  runEvents: UserWorkspaceController['runEvents'];
};
const fullWidthTools = new Set<WorkspaceToolTab>([
  'launcher',
  'changes',
  'explorer',
  'subagents',
  'plan',
  'sources',
  'terminal',
  'sidechat',
]);

export function WorkspaceDock(props: WorkspaceDockProps) {
  const { view, run, publicArtifact, resources } = props;
  const tabs = useMemo(() => describeWorkspaceTabs(props.openedTabs), [props.openedTabs]);
  const active = tabs.find((item) => item.tab === props.panel);
  return (
    <DockPanel
      alignWithTitlebar
      flush={
        props.panel !== null && (typeof props.panel === 'object' || fullWidthTools.has(props.panel))
      }
      title={active?.title ?? '工作面板'}
      visible={props.panel !== null}
      onClose={props.hideWorkspace}
      tabs={tabs}
      activeTabId={active?.id ?? null}
      onSelectTab={(id) => {
        const item = tabs.find((entry) => entry.id === id);
        if (item) props.showWorkspaceTab(item.tab);
      }}
      onCloseTab={props.closeWorkspaceTab}
      onNewTab={() => props.showWorkspaceTab('launcher')}
      conversation={{
        title: props.conversationTitle ?? view.task.title,
        status: run ? runStates[run.state] : (statusLabels[view.task.status] ?? view.task.status),
      }}
      onConversation={props.hideWorkspace}
    >
      <WorkspaceToolPanels {...props} />
      {publicArtifact && props.openedTabs.includes('public') && (
        <Activity mode={props.panel === 'public' ? 'visible' : 'hidden'}>
          <DocumentReader
            identity={publicArtifact.hash}
            exportTarget={{
              taskId: view.task.id,
              artifactHash: publicArtifact.hash,
              fileName: `artifact-${publicArtifact.hash.slice(0, 8)}${publicArtifact.format === 'markdown' ? '.md' : '.txt'}`,
            }}
            path={publicArtifact.sourceText === undefined ? '保存的原件' : '候选结果'}
            text={publicArtifact.content}
            {...(publicArtifact.sourceText === undefined
              ? {}
              : { sourceText: publicArtifact.sourceText })}
            format={publicArtifact.format ?? 'text'}
            metadata={[
              { label: '原件 SHA-256', value: publicArtifact.hash },
              { label: '原件大小', value: `${publicArtifact.size.toLocaleString()} bytes` },
              ...(publicArtifact.sourceText === undefined
                ? []
                : [{ label: '阅读内容', value: '候选内容的阅读展示；原文保留完整任务协议' }]),
              ...(publicArtifact.reviewHash
                ? [{ label: '对应定向审阅 SHA-256', value: publicArtifact.reviewHash }]
                : []),
            ]}
          />
        </Activity>
      )}
      {<ContextPanel {...props} />}
      {<WorkspaceFilesPanel {...props} />}
      {props.openedTabs.includes('files') && (
        <Activity mode={props.panel === 'files' ? 'visible' : 'hidden'}>
          <>
            <UserProject task={props.task} busy={props.busy} perform={props.perform} />
            <UserWorkingCopy task={props.task} busy={props.busy} perform={props.perform} />
            <ChangeReview task={props.task} busy={props.busy} perform={props.perform} />
            <ProjectToolHistory task={props.task} busy={props.busy} perform={props.perform} />
          </>
        </Activity>
      )}
      {<WorkspaceAgentsPanel {...props} />}
      {props.openedTabs.includes('learning') && (
        <Activity mode={props.panel === 'learning' ? 'visible' : 'hidden'}>
          <RuntimeLearning taskId={view.task.id} revision={view.task.revision} />
        </Activity>
      )}
      {<WorkspaceDetailsPanel {...props} />}
      {props.openedTabs.includes('agents') && (
        <Activity mode={props.panel === 'agents' ? 'visible' : 'hidden'}>
          <TaskAgents
            task={props.task}
            taskResources={props.taskResources ?? null}
            resources={resources ?? null}
            {...(props.onTaskResources ? { onTaskResources: props.onTaskResources } : {})}
            presets={props.presets}
            enabled={props.ultra}
            busy={props.busy}
            perform={props.perform}
            onArtifact={props.onArtifact}
            onReasoning={(consumer, label) => {
              if (props.reasoning.pending) return;
              props.reasoning.setSelection({
                ...props.reasoning.selection,
                enabled: true,
                consumer,
                consumerLabel: label,
                target: { kind: 'ROOT' },
              });
              props.openPanel('reasoning');
            }}
          />
        </Activity>
      )}
      {<RunHistoryPanel {...props} />}
    </DockPanel>
  );
}
type WorkspaceDockSlotProps = {
  openDeliveredAnswer: UserWorkspaceController['openDeliveredAnswer'];
  sourceRequest: SourceRequest | null;
  recentFiles: UserWorkspaceController['recentFiles'];
  openBranch: BranchWorkspaceNavigation['openBranch'];
  openedTabs: UserWorkspaceController['openedTabs'];
  panel: UserWorkspaceController['panel'];
  openWorkbenchFile: UserWorkspaceController['openWorkbenchFile'];
  updateWorkspacePage: UserWorkspaceController['updateWorkspacePage'];
  hideWorkspace: UserWorkspaceController['hideWorkspace'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
  closeWorkspaceTab: UserWorkspaceController['closeWorkspaceTab'];
  conversationTitle: UserWorkspaceController['conversationTitle'];
  view: UserWorkspaceController['view'];
  run: UserWorkspaceController['run'];
  task: UserWorkspaceController['task'];
  openPanel: UserWorkspaceController['openPanel'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  openPublic: UserWorkspaceController['openPublic'];
  openResources: UserWorkspaceController['openResources'];
  publicArtifact: UserWorkspaceController['publicArtifact'];
  reasoningPolicy: UserWorkspaceController['reasoningPolicy'];
  taskResources: UserWorkspaceController['taskResources'];
  isPending: UserWorkspaceController['isPending'];
  reasoning: UserWorkspaceController['reasoning'];
  reasoningDraft: UserWorkspaceController['reasoningDraft'];
  candidate: UserWorkspaceController['candidate'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  reasoningTargetStale: UserWorkspaceController['reasoningTargetStale'];
  root: UserWorkspaceController['root'];
  connections: UserWorkspaceController['connections'];
  presets: UserWorkspaceController['presets'];
  project: UserWorkspaceController['project'];
  manifest: UserWorkspaceController['manifest'];
  approvals: UserWorkspaceController['approvals'];
  decideApproval: UserWorkspaceController['decideApproval'];
  researchView: UserWorkspaceController['researchView'];
  onArtifact: UserWorkspaceController['onArtifact'];
  setResearchView: UserWorkspaceController['setResearchView'];
  setResearchError: UserWorkspaceController['setResearchError'];
  researchIdentity: UserWorkspaceController['researchIdentity'];
  setResearchAck: UserWorkspaceController['setResearchAck'];
  researchAcknowledgment: UserWorkspaceController['researchAcknowledgment'];
  openCandidate: UserWorkspaceController['openCandidate'];
  handoffOpen: UserWorkspaceController['handoffOpen'];
  setHandoffOpen: UserWorkspaceController['setHandoffOpen'];
  collaborationOpen: UserWorkspaceController['collaborationOpen'];
  setCollaborationOpen: UserWorkspaceController['setCollaborationOpen'];
  resources: UserWorkspaceController['resources'];
  onTaskResources: UserWorkspaceController['onTaskResources'];
  ultra: UserWorkspaceController['ultra'];
  steps: UserWorkspaceController['steps'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  setSteps: UserWorkspaceController['setSteps'];
  setAutomatic: UserWorkspaceController['setAutomatic'];
  delivery: UserWorkspaceController['delivery'];
  setDelivery: UserWorkspaceController['setDelivery'];
  requiresQueue: UserWorkspaceController['requiresQueue'];
  inbox: UserWorkspaceController['inbox'];
  inboxError: UserWorkspaceController['inboxError'];
  active: UserWorkspaceController['active'];
  cancelled: UserWorkspaceController['cancelled'];
  applyQueued: UserWorkspaceController['applyQueued'];
  inboxAfter: UserWorkspaceController['inboxAfter'];
  setInboxAfter: UserWorkspaceController['setInboxAfter'];
  runEventsError: UserWorkspaceController['runEventsError'];
  runEvents: UserWorkspaceController['runEvents'];
};
export function WorkspaceDockSlot(props: WorkspaceDockSlotProps) {
  return <>{props.openedTabs.length > 0 && <WorkspaceDock {...props} />}</>;
}
type MessageSourceDialogProps = {
  messageRead: UserWorkspaceController['messageRead'];
  scroll: UserWorkspaceController['scroll'];
  view: UserWorkspaceController['view'];
  setMessageRead: UserWorkspaceController['setMessageRead'];
};
export function MessageSourceDialog(props: MessageSourceDialogProps) {
  const { messageRead, view } = props;
  if (!messageRead) return null;
  return (
    <>
      {messageRead && (
        <ArtifactDialog
          key={messageRead.id}
          artifact={{
            content: messageRead.view.text,
            hash: messageRead.view.contentHash,
            size: messageRead.view.size,
          }}
          path={
            messageRead.view.source.kind === 'ROOT_GOAL'
              ? '根目标'
              : `消息 #${messageRead.view.source.sequence}`
          }
          title={
            messageRead.view.source.kind === 'ROOT_GOAL'
              ? '根目标'
              : `消息 #${messageRead.view.source.sequence}`
          }
          hashLabel={
            messageRead.view.source.kind === 'ROOT_GOAL' ? '目标文本 SHA-256' : '原件 SHA-256'
          }
          sizeLabel={messageRead.view.source.kind === 'ROOT_GOAL' ? '文本大小' : '原件大小'}
          selection={{
            start: messageRead.hit.matchStart,
            end: messageRead.hit.matchEnd,
          }}
          returnFocus={messageRead.returnFocus}
          returnFocusResolver={() =>
            messageSearchTarget(props.scroll.current, messageRead.view.source)
          }
          metadata={[
            {
              label: '来源',
              value:
                messageRead.view.source.kind === 'ROOT_GOAL'
                  ? '根目标只读投影；未创建消息或原件。'
                  : '当前任务已登记公开正文',
            },
            { label: '任务 ID', value: view.task.id },
            ...(messageRead.view.source.kind === 'MESSAGE'
              ? [
                  { label: '消息 ID', value: messageRead.view.source.messageId },
                  { label: '消息序号', value: String(messageRead.view.source.sequence) },
                ]
              : []),
            {
              label: '搜索开始时版本',
              value: messageRead.hit.historicalAtStart ? '历史正文' : '当时有效正文',
            },
            {
              label: '当前版本',
              value: messageRead.view.historical ? '历史正文' : '当前正文',
            },
            { label: '阅读用途', value: '搜索原文不会取得候选审阅或任务验收资格。' },
          ]}
          onClose={() => props.setMessageRead(null)}
        />
      )}
    </>
  );
}
type WorkspaceViewProps = {
  openSettings: UserWorkspaceController['openSettings'];
  openDeliveredAnswer: UserWorkspaceController['openDeliveredAnswer'];
  recentFiles: UserWorkspaceController['recentFiles'];
  openBranch: BranchWorkspaceNavigation['openBranch'];
  forkConversation: BranchWorkspaceNavigation['forkConversation'];
  panel: UserWorkspaceController['panel'];
  summaryVisible: UserWorkspaceController['summaryVisible'];
  headerToolsHost: UserWorkspaceController['headerToolsHost'];
  hideWorkspace: UserWorkspaceController['hideWorkspace'];
  setSummaryVisible: UserWorkspaceController['setSummaryVisible'];
  showWorkspaceTab: UserWorkspaceController['showWorkspaceTab'];
  lastWorkspaceTab: UserWorkspaceController['lastWorkspaceTab'];
  task: UserWorkspaceController['task'];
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
  cancelled: UserWorkspaceController['cancelled'];
  isPending: UserWorkspaceController['isPending'];
  revokeAttachment: UserWorkspaceController['revokeAttachment'];
  openPublic: UserWorkspaceController['openPublic'];
  messageActivities: UserWorkspaceController['messageActivities'];
  turnTiming: UserWorkspaceController['turnTiming'];
  lastAssistantId: UserWorkspaceController['lastAssistantId'];
  busy: UserWorkspaceController['busy'];
  perform: UserWorkspaceController['perform'];
  openWorkbenchFile: UserWorkspaceController['openWorkbenchFile'];
  updateWorkspacePage: UserWorkspaceController['updateWorkspacePage'];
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
  openedTabs: UserWorkspaceController['openedTabs'];
  closeWorkspaceTab: UserWorkspaceController['closeWorkspaceTab'];
  conversationTitle: UserWorkspaceController['conversationTitle'];
  publicArtifact: UserWorkspaceController['publicArtifact'];
  presets: UserWorkspaceController['presets'];
  project: UserWorkspaceController['project'];
  manifest: UserWorkspaceController['manifest'];
  researchView: UserWorkspaceController['researchView'];
  onArtifact: UserWorkspaceController['onArtifact'];
  setResearchView: UserWorkspaceController['setResearchView'];
  setResearchError: UserWorkspaceController['setResearchError'];
  researchIdentity: UserWorkspaceController['researchIdentity'];
  setResearchAck: UserWorkspaceController['setResearchAck'];
  researchAcknowledgment: UserWorkspaceController['researchAcknowledgment'];
  handoffOpen: UserWorkspaceController['handoffOpen'];
  collaborationOpen: UserWorkspaceController['collaborationOpen'];
  setCollaborationOpen: UserWorkspaceController['setCollaborationOpen'];
  resources: UserWorkspaceController['resources'];
  onTaskResources: UserWorkspaceController['onTaskResources'];
  steps: UserWorkspaceController['steps'];
  setSteps: UserWorkspaceController['setSteps'];
  setAutomatic: UserWorkspaceController['setAutomatic'];
  delivery: UserWorkspaceController['delivery'];
  setDelivery: UserWorkspaceController['setDelivery'];
  requiresQueue: UserWorkspaceController['requiresQueue'];
  inbox: UserWorkspaceController['inbox'];
  inboxError: UserWorkspaceController['inboxError'];
  applyQueued: UserWorkspaceController['applyQueued'];
  inboxAfter: UserWorkspaceController['inboxAfter'];
  setInboxAfter: UserWorkspaceController['setInboxAfter'];
  runEventsError: UserWorkspaceController['runEventsError'];
  runEvents: UserWorkspaceController['runEvents'];
  messageRead: UserWorkspaceController['messageRead'];
};
export function WorkspaceView(props: WorkspaceViewProps) {
  const [sourceRequest, setSourceRequest] = useState<SourceRequest | null>(null);
  return (
    <div
      className={
        'chat-workspace' +
        (props.panel ? ' has-dock' : '') +
        (!props.panel && props.summaryVisible ? ' has-summary' : '')
      }
    >
      <TaskOverview
        host={props.headerToolsHost}
        workspaceOpen={props.panel !== null}
        openedTabs={props.openedTabs}
        selected={props.lastWorkspaceTab}
        onSelect={props.showWorkspaceTab}
        summaryOpen={!props.panel && props.summaryVisible}
        onSummary={() => {
          if (props.panel) {
            props.hideWorkspace();
            props.setSummaryVisible(true);
          } else props.setSummaryVisible((value) => !value);
        }}
        onWorkspace={() =>
          props.panel
            ? props.hideWorkspace()
            : props.showWorkspaceTab(props.lastWorkspaceTab ?? 'launcher')
        }
      />
      {!props.panel && (
        <SideSummaryCard
          task={props.task}
          onAddSource={props.openResources}
          onSource={(id) => {
            setSourceRequest({ id, consume: () => setSourceRequest(null) });
            props.showWorkspaceTab('sources');
          }}
          expanded={props.summaryVisible}
          onHide={() => props.setSummaryVisible(false)}
          onOpen={(tab) => props.showWorkspaceTab(tab)}
        />
      )}
      <WorkspaceConversation {...props} />
      {<WorkspaceDockSlot {...props} sourceRequest={sourceRequest} />}
      {<MessageSourceDialog {...props} />}
    </div>
  );
}

type WorkspaceToolPanelsProps = Pick<
  WorkspaceDockProps,
  | 'openWorkbenchFile'
  | 'conversationTitle'
  | 'updateWorkspacePage'
  | 'recentFiles'
  | 'sourceRequest'
  | 'openedTabs'
  | 'panel'
  | 'task'
  | 'showWorkspaceTab'
  | 'openPanel'
  | 'busy'
  | 'perform'
  | 'openPublic'
  | 'openResources'
  | 'openBranch'
  | 'isPending'
  | 'steps'
  | 'view'
>;
function WorkspaceToolPanels(props: WorkspaceToolPanelsProps) {
  const { view } = props;
  const readScope = workspaceTaskReadKey(view.task);
  return (
    <WorkbenchProvider workspace={props.task.workspace} authority={readScope}>
      {props.openedTabs.map((tab) =>
        typeof tab === 'string' ? null : 'pageId' in tab ? (
          <SideLauncher
            recent={<RecentFiles files={props.recentFiles} onOpen={props.openWorkbenchFile} />}
            key={tab.pageId}
            pageId={tab.pageId}
            active={props.panel === tab}
            task={props.task}
            onPageChange={props.updateWorkspacePage}
            onNewPage={() => props.showWorkspaceTab('launcher')}
            onTool={(tool) => props.showWorkspaceTab(tool)}
            onLegacy={(tool) => props.openPanel(tool as TaskPanel)}
          />
        ) : (
          <FileWorkbench
            Markdown={ChatContent}
            key={readScope + workspaceTabId(tab)}
            hidden={props.panel !== tab}
            diagnosticsAvailable={
              props.task.workspace?.state === 'ACTIVE' &&
              props.task.workspace.revisionHash === tab.revisionHash
            }
            taskId={view.task.id}
            file={tab}
            onOpenFile={props.openWorkbenchFile}
            {...(props.task.projectSnapshot?.label
              ? { rootLabel: props.task.projectSnapshot.label }
              : {})}
          />
        ),
      )}
      {props.openedTabs.includes('changes') && (
        <ChangesPanel
          active={props.panel === 'changes'}
          task={props.task}
          busy={props.busy}
          perform={props.perform}
          onOpenFile={props.openWorkbenchFile}
          onFiles={() => props.openPanel('files')}
        />
      )}
      {props.openedTabs.includes('explorer') && (
        <ChangesPanel
          variant="files"
          active={props.panel === 'explorer'}
          task={props.task}
          busy={props.busy}
          perform={props.perform}
          onOpenFile={props.openWorkbenchFile}
          onFiles={() => props.openPanel('files')}
        />
      )}
      {props.openedTabs.includes('subagents') && (
        <Activity mode={props.panel === 'subagents' ? 'visible' : 'hidden'}>
          <SubagentsPanel
            task={props.task}
            onArtifact={props.openPublic}
            onAgents={() => props.openPanel('agents')}
          />
        </Activity>
      )}
      {props.openedTabs.includes('plan') && (
        <Activity mode={props.panel === 'plan' ? 'visible' : 'hidden'}>
          <PlanPanel
            task={props.task}
            steps={props.steps}
            onAgents={() => props.openPanel('agents')}
            onSubagents={() => props.showWorkspaceTab('subagents')}
          />
        </Activity>
      )}
      {props.openedTabs.includes('sources') && (
        <Activity mode={props.panel === 'sources' ? 'visible' : 'hidden'}>
          <SourcesPanel
            request={props.sourceRequest}
            key={readScope}
            task={props.task}
            onAdd={props.openResources}
            onFiles={() => props.showWorkspaceTab('explorer')}
          />
        </Activity>
      )}
      {props.openedTabs.includes('terminal') && (
        <TerminalPanel
          key={view.task.id}
          taskId={view.task.id}
          active={props.panel === 'terminal'}
        />
      )}
      {props.openedTabs.includes('sidechat') && (
        <Activity mode={props.panel === 'sidechat' ? 'visible' : 'hidden'}>
          <SideChatPanel
            task={props.task}
            shouldSubmitOnEnter={shouldSubmitOnEnter}
            conversationTitle={props.conversationTitle ?? view.task.title}
            openBranch={props.openBranch}
            isPending={props.isPending}
            perform={props.perform}
          />
        </Activity>
      )}
    </WorkbenchProvider>
  );
}
