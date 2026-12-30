import { t } from './i18n.js';
import { Activity, useEffect } from 'react';
import {
  createChatRouteContentCommands,
  createLegacyTaskViewCommands,
} from './app-chat-commands.js';
import type { AppController } from './app.js';
import { ModelPlan } from './model-task.js';
import { canReconcileModel } from './presentation.js';
import { EventLog } from './views.js';
import { ChatWelcome } from './welcome.js';
import { TaskTimeline } from './workspace.js';
import { WorkspaceBrowserPages } from './workspace-browser-pages.js';

import { prepareWorkspace, UserTaskWorkspace } from './workspace-loader.js';
type LegacyTaskViewProps = {
  modelPlan: AppController['modelPlan'];
  view: AppController['view'];
  openArtifact: AppController['openArtifact'];
  connections: AppController['connections'];
  events: AppController['events'];
  busy: AppController['busy'];
  perform: AppController['perform'];
};
export function LegacyTaskView(props: LegacyTaskViewProps) {
  const commands = createLegacyTaskViewCommands(props);

  const { modelPlan, view } = props;
  if (!view) return null;
  return (
    <div className="sample-page">
      {modelPlan && (
        <ModelPlan
          plan={modelPlan}
          view={view}
          onArtifact={props.openArtifact}
          connectionIssue={
            props.connections.some(
              (connection) =>
                connection.id === modelPlan.modelBinding.connectionId &&
                connection.revision === modelPlan.modelBinding.connectionRevision &&
                connection.hasCredential,
            )
              ? null
              : t('冻结连接或凭证不可用。')
          }
        />
      )}
      <TaskTimeline view={view} events={props.events} onArtifact={props.openArtifact} />
      <button
        className="primary-button"
        disabled={
          !!props.busy ||
          (!!modelPlan &&
            !canReconcileModel(view) &&
            !props.connections.some(
              (connection) =>
                connection.id === modelPlan.modelBinding.connectionId &&
                connection.revision === modelPlan.modelBinding.connectionRevision &&
                connection.hasCredential,
            ))
        }
        onClick={commands.runLegacyTask}
      >
        {modelPlan
          ? canReconcileModel(view)
            ? t('恢复本地对账')
            : t('开始模型调用')
          : t('推进验证样例')}
      </button>
      <button
        className="text-button"
        disabled={!!props.busy || ['ACCEPTED', 'CANCELLED'].includes(view.task.status)}
        onClick={commands.cancelLegacyTask}
      >
        {t('取消任务')}
      </button>
      {view.task.modelBinding.provider === 'mock' && (
        <button
          className="text-button"
          disabled={!!props.busy || view.task.status === 'CANCELLED'}
          onClick={commands.reviseLegacyTask}
        >
          {t('更新输入版本')}
        </button>
      )}
      <details>
        <summary>{t('运行记录')}</summary>
        <EventLog events={props.events} />
      </details>
    </div>
  );
}
type ChatRouteContentProps = {
  forkConversation: AppController['forkConversation'];
  openBranch: AppController['openBranch'];
  selected: AppController['selected'];
  attachments: AppController['attachments'];
  firstSend: AppController['firstSend'];
  welcomeDraft: AppController['welcomeDraft'];
  firstSendController: AppController['firstSendController'];
  setDraft: AppController['setDraft'];
  welcomeProject: AppController['welcomeProject'];
  navigation: AppController['navigation'];
  welcomeProjectId: AppController['welcomeProjectId'];
  restoringFirstDraft: AppController['restoringFirstDraft'];
  setProjectId: AppController['setProjectId'];
  setProjectEditor: AppController['setProjectEditor'];
  pendingPreset: AppController['pendingPreset'];
  preset: AppController['preset'];
  resources: AppController['resources'];
  perform: AppController['perform'];
  setResources: AppController['setResources'];
  setPresetId: AppController['setPresetId'];
  submitFirst: AppController['submitFirst'];
  openSettings: AppController['openSettings'];
  setScreen: AppController['setScreen'];
  firstSendBusy: AppController['firstSendBusy'];
  firstSendError: AppController['firstSendError'];
  draftError: AppController['draftError'];
  snapshot: AppController['snapshot'];
  confirmedProjectRejected: AppController['confirmedProjectRejected'];
  confirmedAttachmentRejected: AppController['confirmedAttachmentRejected'];
  confirmedResourceRejected: AppController['confirmedResourceRejected'];
  restoreFirstDraft: AppController['restoreFirstDraft'];
  userTask: AppController['userTask'];
  taskResources: AppController['taskResources'];
  setTaskResources: AppController['setTaskResources'];
  conversation: AppController['conversation'];
  headerToolsHost: AppController['headerToolsHost'];
  connections: AppController['connections'];
  busy: AppController['busy'];
  isPending: AppController['isPending'];
  openArtifact: AppController['openArtifact'];
  events: AppController['events'];
  frozenPreset: AppController['frozenPreset'];
  setTaskCommands: AppController['setTaskCommands'];
  messageNavigation: AppController['messageNavigation'];
  project: AppController['project'];
  cluster: AppController['cluster'];
  view: AppController['view'];
  modelPlan: AppController['modelPlan'];
};
export function ChatRouteContent(props: ChatRouteContentProps) {
  useEffect(() => {
    if (props.selected) prepareWorkspace();
  }, [props.selected]);
  const commands = createChatRouteContentCommands(props);

  const { resources, project, view, modelPlan } = props;
  return (
    <>
      {!props.selected ? (
        <ChatWelcome
          attachments={props.attachments}
          frozenAttachments={props.firstSend?.attachments}
          draft={props.welcomeDraft}
          onDraft={(value) => {
            if (!props.firstSendController.getSnapshot().pending) props.setDraft(value);
          }}
          project={props.welcomeProject}
          projects={props.navigation.projects}
          projectId={props.welcomeProjectId}
          {...(props.firstSend?.projectRevision !== undefined
            ? { projectRevision: props.firstSend.projectRevision }
            : {})}
          onSelectProject={(id) => {
            if (!props.firstSendController.getSnapshot().pending && !props.restoringFirstDraft)
              props.setProjectId(id);
          }}
          onCreateProject={() => {
            if (!props.firstSendController.getSnapshot().pending && !props.restoringFirstDraft)
              props.setProjectEditor(null);
          }}
          onManageProject={(value) => {
            if (!props.firstSendController.getSnapshot().pending && !props.restoringFirstDraft)
              props.setProjectEditor(value);
          }}
          presets={
            props.firstSend
              ? props.pendingPreset
                ? [props.pendingPreset]
                : []
              : props.navigation.presets.filter(
                  (item) => item.mode !== 'reasoning' && item.purpose !== 'REASONING',
                )
          }
          preset={props.firstSend && 'presetId' in props.firstSend ? props.preset : null}
          {...(!props.firstSend || !('presetId' in props.firstSend)
            ? { resources: resources }
            : {})}
          onResourcePreferences={commands.saveWelcomePreferences}
          onPreset={(value) => {
            if (props.firstSend) return;
            props.setPresetId(value.id);
            props.setDraft((old) => ({ ...old, mode: value.mode }));
          }}
          onSend={props.submitFirst}
          openSettings={props.openSettings}
          onProject={() => {
            if (!props.firstSendController.getSnapshot().pending && !props.restoringFirstDraft)
              props.setProjectEditor(props.welcomeProject);
          }}
          onLibrary={() => props.setScreen('library')}
          busy={props.firstSendBusy}
          savingModel={props.isPending('resource-preferences')}
          restoringDraft={props.restoringFirstDraft}
          pendingResourcesRevision={
            props.firstSend && 'expectedResourcesRevision' in props.firstSend
              ? props.firstSend.expectedResourcesRevision
              : undefined
          }
          error={props.firstSendError || props.draftError}
          ultra={props.snapshot?.capabilities.ultra ?? false}
          pending={!!props.firstSend}
          projectRejected={props.confirmedProjectRejected}
          attachmentRejected={props.confirmedAttachmentRejected}
          resourceRejected={props.confirmedResourceRejected}
          onReturnToDraft={props.restoreFirstDraft}
        />
      ) : props.userTask && props.userTask.view.task.id === props.selected ? (
        <UserTaskWorkspace
          key={props.selected}
          task={props.userTask}
          resources={resources}
          taskResources={props.taskResources}
          onTaskResources={props.setTaskResources}
          {...(props.conversation ? { conversationTitle: props.conversation.title } : {})}
          headerToolsHost={props.headerToolsHost}
          connections={props.connections}
          modelExecution={props.snapshot?.capabilities.modelExecution}
          background={props.snapshot?.capabilities.background ?? false}
          busy={props.busy}
          isPending={props.isPending}
          perform={props.perform}
          onArtifact={props.openArtifact}
          forkConversation={props.forkConversation}
          openBranch={props.openBranch}
          events={props.events}
          presets={props.navigation.presets}
          ultra={props.snapshot?.capabilities.ultra ?? false}
          presetSteps={props.frozenPreset?.maxSteps ?? 40}
          openSettings={props.openSettings}
          onCommandsChange={props.setTaskCommands}
          messageNavigation={props.messageNavigation}
          {...(project ? { project: project } : {})}
          {...(props.cluster?.plan ? { clusterStrategy: props.cluster.plan.strategy } : {})}
        />
      ) : view && (view.task.modelBinding.provider === 'mock' || modelPlan) ? (
        <LegacyTaskView {...props} />
      ) : (
        <div className="loading-state" role="status">
          {t('正在读取聊天…')}{' '}
        </div>
      )}
    </>
  );
}
type RetainedChatRouteProps = ChatRouteContentProps & Pick<AppController, 'screen'>;

export function RetainedChatRoute(props: RetainedChatRouteProps) {
  const visible = props.screen === 'chat';
  const taskId = props.userTask?.view.task.id === props.selected ? props.selected : null;
  return (
    <div className="retained-chat-view" hidden={!visible} inert={!visible}>
      <WorkspaceBrowserPages taskId={taskId}>
        <Activity mode={visible ? 'visible' : 'hidden'}>
          <ChatRouteContent {...props} />
        </Activity>
      </WorkspaceBrowserPages>
    </div>
  );
}
