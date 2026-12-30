import { t } from './i18n.js';
import React from 'react';
import { RetainedChatRoute } from './app-chat-view.js';
import { AppHeader } from './app-header-view.js';
import { createAppShellCommands } from './app-main-commands.js';
import { AppRail } from './app-rail-view.js';
import { AppSettingsRoute } from './app-settings-view.js';
import { AppSidebar } from './app-sidebar-view.js';
import type { AppController } from './app.js';
import { DesktopTitlebar } from './desktop-titlebar.js';
import { DocumentReader } from './document-reader.js';
import { DockPanel } from './features/chat/chat-ui.js';
import { ProjectEditor } from './navigation.js';
import { ToastHost } from './ui/toast.js';
import { WorkspaceSearch } from './workspace-search.js';
type BranchRoutesProps = Pick<AppController, 'forkConversation' | 'openBranch'>;
type PrimaryRoutesProps = BranchRoutesProps & {
  screen: AppController['screen'];
  settingsSection: AppController['settingsSection'];
  resources: AppController['resources'];
  navigation: AppController['navigation'];
  connections: AppController['connections'];
  busy: AppController['busy'];
  snapshot: AppController['snapshot'];
  perform: AppController['perform'];
  openSettings: AppController['openSettings'];
  closeSettings: AppController['closeSettings'];
  setResources: AppController['setResources'];
  displayName: AppController['displayName'];
  setDisplayName: AppController['setDisplayName'];
  setScreen: AppController['setScreen'];
  librarySeeds: AppController['librarySeeds'];
  importLibrary: AppController['importLibrary'];
  libraryFilter: AppController['libraryFilter'];
  setLibraryFilter: AppController['setLibraryFilter'];
  libraryFocus: AppController['libraryFocus'];
  setLibraryFocus: AppController['setLibraryFocus'];
  setSelected: AppController['setSelected'];
  selected: AppController['selected'];
  attachments: AppController['attachments'];
  firstSend: AppController['firstSend'];
  welcomeDraft: AppController['welcomeDraft'];
  firstSendController: AppController['firstSendController'];
  setDraft: AppController['setDraft'];
  welcomeProject: AppController['welcomeProject'];
  welcomeProjectId: AppController['welcomeProjectId'];
  restoringFirstDraft: AppController['restoringFirstDraft'];
  setProjectId: AppController['setProjectId'];
  setProjectEditor: AppController['setProjectEditor'];
  pendingPreset: AppController['pendingPreset'];
  preset: AppController['preset'];
  setPresetId: AppController['setPresetId'];
  submitFirst: AppController['submitFirst'];
  firstSendBusy: AppController['firstSendBusy'];
  firstSendError: AppController['firstSendError'];
  draftError: AppController['draftError'];
  confirmedProjectRejected: AppController['confirmedProjectRejected'];
  confirmedAttachmentRejected: AppController['confirmedAttachmentRejected'];
  confirmedResourceRejected: AppController['confirmedResourceRejected'];
  restoreFirstDraft: AppController['restoreFirstDraft'];
  userTask: AppController['userTask'];
  taskResources: AppController['taskResources'];
  setTaskResources: AppController['setTaskResources'];
  conversation: AppController['conversation'];
  headerToolsHost: AppController['headerToolsHost'];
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
export function PrimaryRoutes(props: PrimaryRoutesProps) {
  return (
    <div className="main-surface">
      {<AppSettingsRoute {...props} />}
      {<RetainedChatRoute {...props} />}
    </div>
  );
}
type AppMainContentProps = BranchRoutesProps & {
  artifact: AppController['artifact'];
  screen: AppController['screen'];
  settingsSection: AppController['settingsSection'];
  resources: AppController['resources'];
  navigation: AppController['navigation'];
  connections: AppController['connections'];
  busy: AppController['busy'];
  snapshot: AppController['snapshot'];
  perform: AppController['perform'];
  openSettings: AppController['openSettings'];
  closeSettings: AppController['closeSettings'];
  setResources: AppController['setResources'];
  displayName: AppController['displayName'];
  setDisplayName: AppController['setDisplayName'];
  setScreen: AppController['setScreen'];
  librarySeeds: AppController['librarySeeds'];
  importLibrary: AppController['importLibrary'];
  libraryFilter: AppController['libraryFilter'];
  setLibraryFilter: AppController['setLibraryFilter'];
  libraryFocus: AppController['libraryFocus'];
  setLibraryFocus: AppController['setLibraryFocus'];
  setSelected: AppController['setSelected'];
  selected: AppController['selected'];
  attachments: AppController['attachments'];
  firstSend: AppController['firstSend'];
  welcomeDraft: AppController['welcomeDraft'];
  firstSendController: AppController['firstSendController'];
  setDraft: AppController['setDraft'];
  welcomeProject: AppController['welcomeProject'];
  welcomeProjectId: AppController['welcomeProjectId'];
  restoringFirstDraft: AppController['restoringFirstDraft'];
  setProjectId: AppController['setProjectId'];
  setProjectEditor: AppController['setProjectEditor'];
  pendingPreset: AppController['pendingPreset'];
  preset: AppController['preset'];
  setPresetId: AppController['setPresetId'];
  submitFirst: AppController['submitFirst'];
  firstSendBusy: AppController['firstSendBusy'];
  firstSendError: AppController['firstSendError'];
  draftError: AppController['draftError'];
  confirmedProjectRejected: AppController['confirmedProjectRejected'];
  confirmedAttachmentRejected: AppController['confirmedAttachmentRejected'];
  confirmedResourceRejected: AppController['confirmedResourceRejected'];
  restoreFirstDraft: AppController['restoreFirstDraft'];
  userTask: AppController['userTask'];
  taskResources: AppController['taskResources'];
  setTaskResources: AppController['setTaskResources'];
  conversation: AppController['conversation'];
  headerToolsHost: AppController['headerToolsHost'];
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
  setArtifact: AppController['setArtifact'];
  searchOpen: AppController['searchOpen'];
  setSearchOpen: AppController['setSearchOpen'];
  searchCommands: AppController['searchCommands'];
  setNavigation: AppController['setNavigation'];
  setError: AppController['setError'];
  newChat: AppController['newChat'];
  setMessageNavigation: AppController['setMessageNavigation'];
};
export function AppMainContent(props: AppMainContentProps) {
  const { project } = props;
  return (
    <main id="main-content" className={'main-pane' + (props.artifact ? ' with-artifact' : '')}>
      <PrimaryRoutes {...props} />
      {props.artifact && (
        <DockPanel title={t('原始产物')} onClose={() => props.setArtifact(null)}>
          <DocumentReader
            identity={props.artifact.hash}
            path={t('原始产物')}
            text={props.artifact.content}
            metadata={[
              { label: t('原件 SHA-256'), value: props.artifact.hash },
              { label: t('原件大小'), value: `${props.artifact.size.toLocaleString()} bytes` },
            ]}
          />
        </DockPanel>
      )}
      <WorkspaceSearch
        open={props.searchOpen}
        onClose={() => props.setSearchOpen(false)}
        commands={props.searchCommands}
        contextKey={JSON.stringify([props.screen, props.selected, props.welcomeProjectId])}
        task={
          props.selected && props.userTask?.view.task.id === props.selected ? props.userTask : null
        }
        selectedTaskId={props.selected}
        project={props.selected ? project : props.welcomeProject}
        {...(props.firstSend?.projectRevision !== undefined
          ? { pendingProjectRevision: props.firstSend.projectRevision }
          : {})}
        onNavigation={props.setNavigation}
        onConversation={(taskId, nextProjectId) => {
          props.setSelected(taskId);
          props.setProjectId(nextProjectId);
          props.setScreen('chat');
          props.setError('');
        }}
        onProject={(id) => props.newChat(id)}
        onError={props.setError}
        onMessageNavigation={(navigation) => {
          if (!props.selected || navigation.view.source.taskId !== props.selected) {
            props.setError(t('对话已经切换，请重新搜索。'));
            return;
          }
          props.setMessageNavigation(navigation);
          props.setScreen('chat');
        }}
      />
    </main>
  );
}
type AppWorkspaceProps = BranchRoutesProps & {
  screen: AppController['screen'];
  settingsSection: AppController['settingsSection'];
  selected: AppController['selected'];
  conversation: AppController['conversation'];
  view: AppController['view'];
  project: AppController['project'];
  isPending: AppController['isPending'];
  refresh: AppController['refresh'];
  userTask: AppController['userTask'];
  setHeaderToolsHost: AppController['setHeaderToolsHost'];
  setProjectEditor: AppController['setProjectEditor'];
  error: AppController['error'];
  setError: AppController['setError'];
  artifact: AppController['artifact'];
  resources: AppController['resources'];
  navigation: AppController['navigation'];
  connections: AppController['connections'];
  busy: AppController['busy'];
  snapshot: AppController['snapshot'];
  perform: AppController['perform'];
  openSettings: AppController['openSettings'];
  closeSettings: AppController['closeSettings'];
  setResources: AppController['setResources'];
  displayName: AppController['displayName'];
  setDisplayName: AppController['setDisplayName'];
  setScreen: AppController['setScreen'];
  librarySeeds: AppController['librarySeeds'];
  importLibrary: AppController['importLibrary'];
  libraryFilter: AppController['libraryFilter'];
  setLibraryFilter: AppController['setLibraryFilter'];
  libraryFocus: AppController['libraryFocus'];
  setLibraryFocus: AppController['setLibraryFocus'];
  setSelected: AppController['setSelected'];
  attachments: AppController['attachments'];
  firstSend: AppController['firstSend'];
  welcomeDraft: AppController['welcomeDraft'];
  firstSendController: AppController['firstSendController'];
  setDraft: AppController['setDraft'];
  welcomeProject: AppController['welcomeProject'];
  welcomeProjectId: AppController['welcomeProjectId'];
  restoringFirstDraft: AppController['restoringFirstDraft'];
  setProjectId: AppController['setProjectId'];
  pendingPreset: AppController['pendingPreset'];
  preset: AppController['preset'];
  setPresetId: AppController['setPresetId'];
  submitFirst: AppController['submitFirst'];
  firstSendBusy: AppController['firstSendBusy'];
  firstSendError: AppController['firstSendError'];
  draftError: AppController['draftError'];
  confirmedProjectRejected: AppController['confirmedProjectRejected'];
  confirmedAttachmentRejected: AppController['confirmedAttachmentRejected'];
  confirmedResourceRejected: AppController['confirmedResourceRejected'];
  restoreFirstDraft: AppController['restoreFirstDraft'];
  taskResources: AppController['taskResources'];
  setTaskResources: AppController['setTaskResources'];
  headerToolsHost: AppController['headerToolsHost'];
  openArtifact: AppController['openArtifact'];
  events: AppController['events'];
  frozenPreset: AppController['frozenPreset'];
  setTaskCommands: AppController['setTaskCommands'];
  messageNavigation: AppController['messageNavigation'];
  cluster: AppController['cluster'];
  modelPlan: AppController['modelPlan'];
  setArtifact: AppController['setArtifact'];
  searchOpen: AppController['searchOpen'];
  setSearchOpen: AppController['setSearchOpen'];
  searchCommands: AppController['searchCommands'];
  setNavigation: AppController['setNavigation'];
  newChat: AppController['newChat'];
  setMessageNavigation: AppController['setMessageNavigation'];
};
export function AppWorkspace(props: AppWorkspaceProps) {
  return (
    <div className="workspace" data-screen={props.screen}>
      <AppHeader {...props} />
      {props.error && (
        <div className="error-banner" role="alert">
          <p>{props.error}</p>
          <button
            className="icon-button"
            aria-label={t('关闭错误')}
            onClick={() => props.setError('')}
          >
            ×
          </button>
        </div>
      )}
      <AppMainContent {...props} />
    </div>
  );
}
type AppShellProps = BranchRoutesProps & {
  sidebarResize: AppController['sidebarResize'];
  screen: AppController['screen'];
  sidebar: AppController['sidebar'];
  windowMenus: AppController['windowMenus'];
  setSidebar: AppController['setSidebar'];
  history: AppController['history'];
  newChat: AppController['newChat'];
  setScreen: AppController['setScreen'];
  setSearchOpen: AppController['setSearchOpen'];
  openSettings: AppController['openSettings'];
  closeSettings: AppController['closeSettings'];
  displayName: AppController['displayName'];
  snapshot: AppController['snapshot'];
  isPending: AppController['isPending'];
  perform: AppController['perform'];
  sidebarRef: AppController['sidebarRef'];
  settingsSection: AppController['settingsSection'];
  setSettingsSection: AppController['setSettingsSection'];
  libraryFilter: AppController['libraryFilter'];
  setLibraryFilter: AppController['setLibraryFilter'];
  importLibrary: AppController['importLibrary'];
  setLibraryFocus: AppController['setLibraryFocus'];
  setActivityOpen: AppController['setActivityOpen'];
  librarySeeds: AppController['librarySeeds'];
  view: AppController['view'];
  draft: AppController['draft'];
  setDraft: AppController['setDraft'];
  activityOpen: AppController['activityOpen'];
  visibleConversations: AppController['visibleConversations'];
  navigation: AppController['navigation'];
  showArchived: AppController['showArchived'];
  selected: AppController['selected'];
  selectConversation: AppController['selectConversation'];
  conversationRow: AppController['conversationRow'];
  projectsOpen: AppController['projectsOpen'];
  setProjectsOpen: AppController['setProjectsOpen'];
  setProjectEditor: AppController['setProjectEditor'];
  expandedProjects: AppController['expandedProjects'];
  projectId: AppController['projectId'];
  setExpandedProjects: AppController['setExpandedProjects'];
  recentOpen: AppController['recentOpen'];
  setRecentOpen: AppController['setRecentOpen'];
  setShowArchived: AppController['setShowArchived'];
  pageCursor: AppController['pageCursor'];
  nextCursor: AppController['nextCursor'];
  setPageCursor: AppController['setPageCursor'];
  conversation: AppController['conversation'];
  project: AppController['project'];
  refresh: AppController['refresh'];
  userTask: AppController['userTask'];
  setHeaderToolsHost: AppController['setHeaderToolsHost'];
  error: AppController['error'];
  setError: AppController['setError'];
  artifact: AppController['artifact'];
  resources: AppController['resources'];
  connections: AppController['connections'];
  busy: AppController['busy'];
  setResources: AppController['setResources'];
  setDisplayName: AppController['setDisplayName'];
  libraryFocus: AppController['libraryFocus'];
  setSelected: AppController['setSelected'];
  attachments: AppController['attachments'];
  firstSend: AppController['firstSend'];
  welcomeDraft: AppController['welcomeDraft'];
  firstSendController: AppController['firstSendController'];
  welcomeProject: AppController['welcomeProject'];
  welcomeProjectId: AppController['welcomeProjectId'];
  restoringFirstDraft: AppController['restoringFirstDraft'];
  setProjectId: AppController['setProjectId'];
  pendingPreset: AppController['pendingPreset'];
  preset: AppController['preset'];
  setPresetId: AppController['setPresetId'];
  submitFirst: AppController['submitFirst'];
  firstSendBusy: AppController['firstSendBusy'];
  firstSendError: AppController['firstSendError'];
  draftError: AppController['draftError'];
  confirmedProjectRejected: AppController['confirmedProjectRejected'];
  confirmedAttachmentRejected: AppController['confirmedAttachmentRejected'];
  confirmedResourceRejected: AppController['confirmedResourceRejected'];
  restoreFirstDraft: AppController['restoreFirstDraft'];
  taskResources: AppController['taskResources'];
  setTaskResources: AppController['setTaskResources'];
  headerToolsHost: AppController['headerToolsHost'];
  openArtifact: AppController['openArtifact'];
  events: AppController['events'];
  frozenPreset: AppController['frozenPreset'];
  setTaskCommands: AppController['setTaskCommands'];
  messageNavigation: AppController['messageNavigation'];
  cluster: AppController['cluster'];
  modelPlan: AppController['modelPlan'];
  setArtifact: AppController['setArtifact'];
  searchOpen: AppController['searchOpen'];
  searchCommands: AppController['searchCommands'];
  setNavigation: AppController['setNavigation'];
  setMessageNavigation: AppController['setMessageNavigation'];
  projectEditor: AppController['projectEditor'];
  beginProjectSave: AppController['beginProjectSave'];
};
export function AppShell(props: AppShellProps) {
  const commands = createAppShellCommands(props);

  return (
    <div
      style={{ '--sidebar-width': `${props.sidebarResize.width}px` } as React.CSSProperties}
      className={
        'app-shell' +
        (props.screen === 'settings' ? ' is-settings' : '') +
        (!props.sidebar ? ' sidebar-hidden' : '')
      }
    >
      <ToastHost />
      <a className="skip-link" href="#main-content">
        {t('跳至工作区')}{' '}
      </a>
      <DesktopTitlebar
        menus={props.windowMenus}
        onNewChat={props.screen === 'chat' ? () => props.newChat(null) : undefined}
        sidebar={props.sidebar}
        onSidebar={() => props.setSidebar((value) => !value)}
        navigation={props.history}
      />
      <AppRail {...props} />
      <AppSidebar {...props} />
      <AppWorkspace {...props} />
      {props.projectEditor !== undefined && (
        <ProjectEditor
          project={props.projectEditor}
          busy={!!props.busy}
          onClose={() => props.setProjectEditor(undefined)}
          onPickRoot={commands.pickProjectRoot}
          onSave={commands.saveProject}
        />
      )}
    </div>
  );
}
