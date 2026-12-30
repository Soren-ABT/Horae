import { showTaskHandoff } from './task-mode.js';
import { locale, t } from './i18n.js';
import { Activity, useMemo, useState } from 'react';
import { DocumentReader } from './document-reader.js';
import { DocumentWorkbench } from './document-preview.js';
import { LatexWorkbench } from './latex-workbench.js';
import { RevisionLatex } from './revision-latex.js';
import { PaperDock, PaperResultsProvider } from './paper-results.js';
import { ChangeReview } from './features/chat/change-card.js';
import { DockPanel } from './features/chat/chat-ui.js';
import { ChatContent } from './features/chat/chat-content.js';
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
import { RevisionChanges } from './features/workbench/changes-workbench.js';
import { ChangesPanel } from './features/workbench/changes-panel.js';
import { WorkbenchProvider } from './features/workbench/project-directory-view.js';
import { messageSearchTarget } from './message-navigation.js';
import { statusLabels } from './presentation.js';
import { ProjectToolHistory, UserProject } from './project.js';
import { RuntimeLearning } from './runtime-learning.js';
import { TaskAgents } from './task-agents.js';
import { TaskOverview, type TaskPanel } from './task-overview.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { EditQuestionSettings } from './workspace-access.js';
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
  permission: UserWorkspaceController['permission'];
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
  'latex',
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
  const language = locale();
  const tabs = useMemo(() => describeWorkspaceTabs(props.openedTabs), [props.openedTabs, language]);
  const active = tabs.find((item) => item.tab === props.panel);
  return (
    <DockPanel
      alignWithTitlebar
      flush={
        props.panel !== null && (typeof props.panel === 'object' || fullWidthTools.has(props.panel))
      }
      title={active?.title ?? t('工作面板')}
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
        status: t(
          run ? runStates[run.state] : (statusLabels[view.task.status] ?? view.task.status),
        ),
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
            path={publicArtifact.sourceText === undefined ? t('保存的原件') : t('候选结果')}
            text={publicArtifact.content}
            {...(publicArtifact.sourceText === undefined
              ? {}
              : { sourceText: publicArtifact.sourceText })}
            format={publicArtifact.format ?? 'text'}
            metadata={[
              { label: t('原件 SHA-256'), value: publicArtifact.hash },
              { label: t('原件大小'), value: `${publicArtifact.size.toLocaleString()} bytes` },
              ...(publicArtifact.sourceText === undefined
                ? []
                : [{ label: t('阅读内容'), value: t('候选内容的阅读展示；原文保留完整任务协议') }]),
              ...(publicArtifact.reviewHash
                ? [{ label: t('对应定向审阅 SHA-256'), value: publicArtifact.reviewHash }]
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
            <EditQuestionSettings {...props} />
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
  permission: UserWorkspaceController['permission'];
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
              ? t('根目标')
              : t('消息 #{number}', { number: messageRead.view.source.sequence })
          }
          title={
            messageRead.view.source.kind === 'ROOT_GOAL'
              ? t('根目标')
              : t('消息 #{number}', { number: messageRead.view.source.sequence })
          }
          hashLabel={
            messageRead.view.source.kind === 'ROOT_GOAL' ? t('目标文本 SHA-256') : t('原件 SHA-256')
          }
          sizeLabel={messageRead.view.source.kind === 'ROOT_GOAL' ? t('文本大小') : t('原件大小')}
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
              label: t('来源'),
              value:
                messageRead.view.source.kind === 'ROOT_GOAL'
                  ? t('根目标只读投影；未创建消息或原件。')
                  : t('当前任务已登记公开正文'),
            },
            { label: t('任务 ID'), value: view.task.id },
            ...(messageRead.view.source.kind === 'MESSAGE'
              ? [
                  { label: t('消息 ID'), value: messageRead.view.source.messageId },
                  { label: t('消息序号'), value: String(messageRead.view.source.sequence) },
                ]
              : []),
            {
              label: t('搜索开始时版本'),
              value: messageRead.hit.historicalAtStart ? t('历史正文') : t('当时有效正文'),
            },
            {
              label: t('当前版本'),
              value: messageRead.view.historical ? t('历史正文') : t('当前正文'),
            },
            { label: t('阅读用途'), value: t('搜索原文不会取得候选审阅或任务验收资格。') },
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
  currentCandidate: UserWorkspaceController['currentCandidate'];
  openCandidate: UserWorkspaceController['openCandidate'];
  candidate: UserWorkspaceController['candidate'];
  pendingApproval: UserWorkspaceController['pendingApproval'];
  awaitingApproval: UserWorkspaceController['awaitingApproval'];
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
  clusterStrategy: UserWorkspaceController['clusterStrategy'];
  ultra: UserWorkspaceController['ultra'];
  permission: UserWorkspaceController['permission'];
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
  connectionNotice: UserWorkspaceController['connectionNotice'];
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
    <PaperResultsProvider
      key={props.view.task.id}
      taskId={props.view.task.id}
      turnIds={props.page.paperSearchTurnIds ?? []}
      selected={
        typeof props.panel === 'object' && props.panel && 'searchId' in props.panel
          ? props.panel.searchId
          : null
      }
      open={(card) =>
        props.showWorkspaceTab({ searchId: card.id, title: card.source + ' · ' + card.query })
      }
    >
      <div
        data-work-mode={props.view.task.mode}
        className={
          'chat-workspace' +
          (props.panel ? ' has-dock' : '') +
          (!props.panel && props.summaryVisible ? ' has-summary' : '')
        }
      >
        <TaskOverview
          task={props.task}
          onMode={() => showTaskHandoff(props)}
          awaitingApproval={props.awaitingApproval}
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
    </PaperResultsProvider>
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
function WorkspaceLatex({
  task,
  active,
}: {
  task: WorkspaceToolPanelsProps['view']['task'];
  active: boolean;
}) {
  return <LatexWorkbench identity={task.id} workMode={task.mode} active={active} />;
}

function WorkspaceToolPanels(props: WorkspaceToolPanelsProps) {
  const { view } = props;
  const readScope = workspaceTaskReadKey(view.task);
  return (
    <WorkbenchProvider workspace={props.task.workspace} authority={readScope}>
      {props.openedTabs.map((tab) =>
        typeof tab === 'string' ? null : 'changes' in tab ? (
          <div key={workspaceTabId(tab)} hidden={props.panel !== tab} style={{ height: '100%' }}>
            <RevisionChanges
              revision={tab.changes}
              leading={
                <button
                  type="button"
                  className="bench-scope bench-pill"
                  title={t('打开工作区版本历史')}
                  onClick={() => props.showWorkspaceTab('changes')}
                >
                  {t('本轮修改 · 版本 {version}', { version: tab.changes.sequence })}
                </button>
              }
              onOpenFile={props.openWorkbenchFile}
            />
          </div>
        ) : 'searchId' in tab ? (
          <div key={workspaceTabId(tab)} hidden={props.panel !== tab} style={{ height: '100%' }}>
            <PaperDock id={tab.searchId} />
          </div>
        ) : 'pageId' in tab ? (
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
        ) : /\.tex$/i.test(tab.path) ? (
          <RevisionLatex
            key={readScope + workspaceTabId(tab)}
            file={tab}
            taskId={view.task.id}
            workMode={view.task.mode}
            hidden={props.panel !== tab}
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
      {props.openedTabs.includes('documents') && (
        <div hidden={props.panel !== 'documents'} style={{ height: '100%' }}>
          <DocumentWorkbench active={props.panel === 'documents'} />
        </div>
      )}
      {props.openedTabs.includes('latex') && (
        <div hidden={props.panel !== 'latex'} style={{ height: '100%' }}>
          <WorkspaceLatex key={view.task.id} task={view.task} active={props.panel === 'latex'} />
        </div>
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
