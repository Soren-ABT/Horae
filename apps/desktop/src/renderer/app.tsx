import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { UserClusterView } from '../../../../packages/contracts/src/cluster.js';
import type {
  DesktopReadCursor,
  DesktopReadInput,
  DesktopReadPage,
} from '../../../../packages/contracts/src/desktop-read.js';
import type { KnowledgeLibraryPage } from '../../../../packages/contracts/src/knowledge-library.js';
import type { KnowledgeSummary } from '../../../../packages/contracts/src/knowledge.js';
import type {
  ModelResourceCatalog,
  TaskResourceSnapshot,
} from '../../../../packages/contracts/src/model-resources.js';
import type { ModelTaskPlan } from '../../../../packages/contracts/src/model-task-plan.js';
import type {
  ConversationRecord,
  NavigationProject,
  NavigationSnapshot,
  RunPresetVersion,
} from '../../../../packages/contracts/src/navigation.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { ConnectionSummary, DesktopSnapshot, StoredEvent } from '../shared/types.js';
import { createAppArtifactRead } from './app-artifact-read.js';
import { createAppConversationRows } from './app-conversation-rows.js';
import { createAppLibraryImport } from './app-library-import.js';
import { AppShell } from './app-main-view.js';
import { createAppScopedAction } from './app-scoped-action.js';
import { useAppScreen, restoreSettingsFocus } from './app-screen.js';
import { useAppConversationNavigation } from './app-conversation-navigation.js';
import { createAppSearchCommands } from './app-search-commands.js';
import { useAppShortcuts } from './app-shortcuts.js';
import { createAppWindowMenus } from './app-window-menus.js';
import { readAttachmentDraft, saveAttachmentDraft } from './attachment-draft.js';
import { useAttachmentDraft } from './attachments-ui.js';
import { type SearchCommand } from './command-registry.js';
import { useDesktopCatalogReads } from './desktop-catalog-reads.js';
import { DesktopReadClient } from './desktop-read-client.js';
import {
  clearFirstSend,
  readFirstSend,
  readGoalDraft,
  saveFirstSend,
  saveGoalDraft,
} from './draft-storage.js';
import type { LibraryFilter } from './features/library/knowledge-library.js';
import { FirstSendController, completeFirstSendDraft } from './first-send-controller.js';
import type { MessageSearchNavigation } from './message-navigation.js';
import { useNavigationHistory } from './navigation-history.js';
import { usePanelResize } from './panel-resize.js';
import { useNavigationSidebar } from './navigation-sidebar-visibility.js';
import { applyDefaultPermission } from './permission-preset.js';
import { loadDisplayName, type SettingsSection } from './profile.js';
import { type ReadHandle } from './read-coordinator.js';
import { resourceReady } from './resource-composer.js';
import { ScopedPendingActions } from './scoped-pending.js';
import { useSelectedTaskReads } from './selected-task-reads.js';
/*
 * Tokens first: every other stylesheet references these custom properties, and
 * until this import existed `design/tokens.css` was dead weight — 40 variables
 * in `design/primitives.css` resolved to nothing at runtime, so the shared
 * Button/Field primitives rendered without any colour or border.
 */
import './design/tokens.css';
import './features/chat/composer-controls.css';
import { applyAppearance, hydrateAppearance } from './features/settings/appearance-store.js';
import { getPreferences } from './features/settings/preferences.js';
import './settings-shell.css';
import './shell-ui.css';
import './styles.css';
import './task-input.css';
import './design/appearance.css';
import './design/dark.css';
import './design/typography.css';
import './design/prism.css';
import './design/keyboard.css';
import './design/conversation.css';
import './design/library-pages.css';
import './design/secondary.css';
import './design/surfaces.css';
import './design/reading-room.css';
import './design/narrative.css';
import './design/writing.css';
import './features/chat/composer-picker.css';
import './design/inspector.css';
import './design/icon-motion.css';
import './design/status-motion.css';
import { useInterfaceLanguage } from './i18n.js';

// Device-local appearance must land before the first paint: zoom and motion are CSS driven.
applyAppearance();
void hydrateAppearance();

const blankNavigation: NavigationSnapshot = {
  projects: [],
  conversations: [],
  presets: [],
  preferences: { revision: 1, defaultPresetId: null },
};
const viewKey = 'horae.navigation-view.v1';
function savedView(): { taskId: string | null; projectId: string | null } {
  if (!getPreferences().restoreLastView) return { taskId: null, projectId: null };
  try {
    const value = JSON.parse(localStorage.getItem(viewKey) ?? 'null') as Record<
      string,
      unknown
    > | null;
    return {
      taskId: typeof value?.taskId === 'string' ? value.taskId : null,
      projectId: typeof value?.projectId === 'string' ? value.projectId : null,
    };
  } catch {
    return { taskId: null, projectId: null };
  }
}
/** A project shows this many chats before offering 展开显示, like the reference. */

function useAppController() {
  const [initialView] = useState(savedView);
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [navigation, setNavigation] = useState<NavigationSnapshot>(blankNavigation);
  const [selectedConversation, setSelectedConversation] = useState<ConversationRecord | null>(null);
  const [taskStatuses, setTaskStatuses] = useState<DesktopReadPage['taskStatuses']>({});
  const [pageCursor, setPageCursor] = useState<DesktopReadCursor | null>(null);
  const [nextCursor, setNextCursor] = useState<DesktopReadCursor | null>(null);
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(initialView.taskId);
  const [projectId, setProjectId] = useState<string | null>(initialView.projectId);
  const { screen, setScreen, settingsOrigin, navigationIntent } = useAppScreen();
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('presets');
  const settingsReturnFocus = useRef<HTMLElement | null>(null);
  const settingsOpen = useRef(false);
  const [headerToolsHost, setHeaderToolsHost] = useState<HTMLElement | null>(null);
  const {
    visible: sidebar,
    setVisible: setSidebar,
    setSettingsVisible,
  } = useNavigationSidebar(screen === 'settings');
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarResize = usePanelResize({
    panelRef: sidebarRef,
    getContainer: (panel) => panel.closest('.app-shell'),
    storageKey: 'horae.sidebar-width.v4',
    edge: 'end',
    min: 240,
    max: 560,
    defaultSize: 312,
    defaultFraction: 0.23,
    minRemaining: 360,
    reservedSize: 0,
    disabled: screen === 'settings' || !sidebar,
    collapseAt: 204,
    onCollapse: () => setSidebar(false),
  });
  const [searchOpen, setSearchOpen] = useState(false);
  const [taskCommands, setTaskCommands] = useState<SearchCommand[]>([]);
  const [messageNavigation, setMessageNavigation] = useState<MessageSearchNavigation | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
  const [recentOpen, setRecentOpen] = useState(true);
  const [projectsOpen, setProjectsOpen] = useState(true);
  const [projectEditor, setProjectEditor] = useState<NavigationProject | null | undefined>(
    undefined,
  );
  const [displayName, setDisplayName] = useState(loadDisplayName);
  const [storedDraft] = useState(readGoalDraft);
  const [draft, setDraft] = useState(storedDraft.value);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const [draftError, setDraftError] = useState(storedDraft.error);
  const [storedFirstSend] = useState(readFirstSend);
  const attachments = useAttachmentDraft('welcome');
  const [presetId, setPresetId] = useState<string | null>(null);
  const [userTask, setUserTask] = useState<UserTaskView | null>(null);
  const [modelPlan, setModelPlan] = useState<ModelTaskPlan | null>(null);
  const [cluster, setCluster] = useState<UserClusterView | null>(null);
  const [taskResources, setTaskResources] = useState<TaskResourceSnapshot | null>(null);
  const [resources, setResources] = useState<ModelResourceCatalog | null>(null);
  const [frozenPreset, setFrozenPreset] = useState<RunPresetVersion | null>(null);
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [error, setError] = useState('');
  const [artifact, setArtifact] = useState<{ hash: string; size: number; content: string } | null>(
    null,
  );
  const [librarySeeds, setLibrarySeeds] = useState<KnowledgeSummary[]>([]);
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>('all');
  const [libraryFocus, setLibraryFocus] = useState<KnowledgeLibraryPage['items'][number] | null>(
    null,
  );
  const [actions] = useState(() => new ScopedPendingActions());
  const [desktopRead] = useState(() => new DesktopReadClient(window.horae));
  const pending = useSyncExternalStore(actions.subscribe, actions.getSnapshot);
  const scope = selected && screen === 'chat' ? `task:${selected}` : `screen:${screen}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const busy = pending.find((item) => item.scope === scope)?.label ?? '';
  const isPending = (label: string) =>
    actions.getSnapshot().some((item) => item.scope === scope && item.label === label);
  const readers = useRef<ReadHandle[]>([]);
  const selectedReader = useRef<ReadHandle | null>(null);
  const readSelection = useRef<DesktopReadInput>({});
  const eventCursor = useRef<number | undefined>(undefined);
  readSelection.current = {
    taskId: selected,
    archived: showArchived,
    ...(pageCursor ? { cursor: pageCursor } : {}),
  };
  const artifactGeneration = useRef(0);
  const shutdown = useRef(false);
  const resourceInitialization = useRef<Promise<unknown> | null>(null);
  const refresh = useCallback(async () => {
    if (shutdown.current) return;
    await Promise.all(readers.current.map((reader) => reader.refresh()));
  }, []);
  const [firstSendController] = useState(
    () =>
      new FirstSendController(
        {
          uuid: () => crypto.randomUUID(),
          save: saveFirstSend,
          clear: clearFirstSend,
          attemptPreset: (input) => window.horae.attemptCreateAndStartUserTask(input),
          attemptResource: (input) => window.horae.attemptCreateAndStartResourceTask(input),
          getPreset: (input) => window.horae.getRunPreset(input),
          consumeAttachments: attachments.consume,
          restoreAttachments: attachments.restore,
          saveDraft: saveGoalDraft,
          completeDraft: (input) =>
            completeFirstSendDraft(latestDraft.current, input, saveGoalDraft, setDraft),
          applyDefaultPermission,
          navigationIntent: () => navigationIntent.current,
          opened: (task, input) => {
            setError('');
            setSelected(task.task.id);
            setProjectId(input.projectId ?? null);
            setScreen('chat');
          },
          openedIssue: setError,
          restored: (recovered, preset, project) => {
            setDraft(recovered);
            setPresetId(preset);
            setProjectId(project);
          },
          refresh,
        },
        storedFirstSend,
      ),
  );
  const {
    pending: firstSend,
    error: firstSendError,
    rejection: projectRejection,
    preset: pendingPreset,
    restoring: restoringFirstDraft,
    busy: firstSendBusy,
  } = useSyncExternalStore(firstSendController.subscribe, firstSendController.getSnapshot);
  useEffect(() => {
    firstSendController.activate();
    return () => firstSendController.dispose();
  }, [firstSendController]);
  const perform = createAppScopedAction({
    scope,
    setError,
    shutdown,
    actions,
    refresh,
    currentScope,
  });
  useDesktopCatalogReads({
    readSelection,
    eventCursor,
    desktopRead,
    shutdown,
    setSnapshot,
    setSelectedConversation,
    setSelected,
    setNavigation,
    setTaskStatuses,
    setNextCursor,
    setPageCursor,
    setProjectId,
    setConnections,
    resourceInitialization,
    setResources,
    readers,
    refresh,
    setError,
    selected,
    showArchived,
    pageCursor,
  });

  useEffect(() => {
    setDraftError(saveGoalDraft(draft));
  }, [draft]);
  useEffect(() => {
    try {
      localStorage.setItem(viewKey, JSON.stringify({ taskId: selected, projectId }));
    } catch {
      /* Navigation preferences do not alter task authority. */
    }
  }, [selected, projectId]);
  const view = snapshot?.tasks.find((item) => item.task.id === selected);
  const latestView = useRef(view);
  latestView.current = view;
  const conversation =
    selectedConversation?.taskId === selected
      ? selectedConversation
      : navigation.conversations.find((item) => item.taskId === selected);
  const project = navigation.projects.find((item) => item.id === projectId) ?? null;
  const welcomeProjectId = firstSend ? (firstSend.projectId ?? null) : projectId;
  const welcomeProject = navigation.projects.find((item) => item.id === welcomeProjectId) ?? null;
  const confirmedFirstSendRejected =
    !!firstSend &&
    projectRejection?.proof === 'DURABLE_REFUSAL' &&
    projectRejection?.requestId === firstSend.requestId &&
    projectRejection.taskId === firstSend.taskId;
  const confirmedProjectRejected =
    confirmedFirstSendRejected && projectRejection?.outcome === 'PROJECT_REJECTED';
  const confirmedAttachmentRejected =
    confirmedFirstSendRejected && projectRejection?.outcome === 'ATTACHMENT_REJECTED';
  const confirmedResourceRejected =
    confirmedFirstSendRejected && projectRejection?.outcome === 'RESOURCE_REJECTED';
  const welcomeDraft = firstSend
    ? {
        ...draft,
        mode: firstSend.mode ?? pendingPreset?.mode ?? draft.mode,
        rootGoal: firstSend.goal,
        initialReasoning: 'initialReasoning' in firstSend ? firstSend.initialReasoning : undefined,
        pauseGlobalMemory: !('desktopMemory' in firstSend) || firstSend.desktopMemory !== 'ALLOW',
        hardConstraints: firstSend.hardConstraints?.map((item) => item.text) ?? [],
      }
    : draft;
  const selectedPreset =
    navigation.presets.find(
      (item) =>
        item.purpose !== 'REASONING' &&
        item.id === (presetId ?? navigation.preferences.defaultPresetId),
    ) ?? null;
  const legacyPreset = !firstSend && selectedPreset?.mode === 'reasoning';
  const preset = firstSend ? pendingPreset : legacyPreset ? null : selectedPreset;
  useSelectedTaskReads({
    resources,
    connections,
    setUserTask,
    setSelectedConversation,
    setTaskResources,
    setMessageNavigation,
    setModelPlan,
    setCluster,
    setEvents,
    setFrozenPreset,
    setArtifact,
    artifactGeneration,
    selected,
    view,
    latestView,
    shutdown,
    selectedReader,
    setError,
    conversation,
  });

  const openSettings = useCallback(
    (section: SettingsSection) => {
      if (!settingsOpen.current) {
        settingsReturnFocus.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      settingsOpen.current = true;
      artifactGeneration.current++;
      setSettingsSection(section);
      setSettingsVisible(true);
      setScreen('settings');
      setArtifact(null);
      setError('');
      requestAnimationFrame(() => {
        const page = document.querySelector<HTMLElement>('.settings-page');
        if (page) page.scrollTop = 0;
      });
    },
    [setSettingsVisible, setScreen],
  );
  const closeSettings = useCallback(() => {
    settingsOpen.current = false;
    setScreen(settingsOrigin.current);
    setError('');
    requestAnimationFrame(() =>
      restoreSettingsFocus(settingsReturnFocus.current, settingsOrigin.current),
    );
  }, [settingsOrigin, setScreen]);
  useEffect(() => {
    if (screen !== 'settings') settingsOpen.current = false;
  }, [screen]);
  const { newChat, visibleConversations, selectConversation, openBranch, forkConversation } =
    useAppConversationNavigation({
      navigation,
      showArchived,
      setSelected,
      setProjectId,
      setShowArchived,
      setScreen,
      setError,
      currentScope,
      shutdown,
      navigationIntent,
    });
  const history = useNavigationHistory(
    { screen, selected, projectId, settingsSection, showArchived },
    (location) => {
      artifactGeneration.current++;
      setArtifact(null);
      setScreen(location.screen);
      setSelected(location.selected);
      setProjectId(location.projectId);
      setSettingsSection(location.settingsSection);
      setShowArchived(location.showArchived);
      setError('');
    },
  );
  useAppShortcuts({
    history,
    setSearchOpen,
    setArtifact,
    setProjectEditor,
    screen,
    closeSettings,
    setSidebar,
    openSettings,
    newChat,
  });

  const openArtifact = createAppArtifactRead({ artifactGeneration, perform, setArtifact });
  const submitFirst = () =>
    void firstSendController.send({
      draft,
      resources,
      resourcesReady: !!resources && resourceReady(resources),
      project,
      attachmentsReady: attachments.ready,
      selections: attachments.selections,
    });
  const restoreFirstDraft = () => void firstSendController.restore(draft);
  const importLibrary = createAppLibraryImport({ setScreen, perform, setLibrarySeeds });
  const searchCommands = createAppSearchCommands({
    newChat,
    setScreen,
    importLibrary,
    firstSend,
    restoringFirstDraft,
    setProjectEditor,
    project,
    sidebar,
    setSidebar,
    openSettings,
    screen,
    selected,
    userTask,
    taskCommands,
  });
  const conversationRow = createAppConversationRows({
    navigation,
    selected,
    screen,
    taskStatuses,
    selectConversation,
    perform,
  });
  const windowMenus = createAppWindowMenus({
    setError,
    newChat,
    firstSend,
    restoringFirstDraft,
    setProjectEditor,
    setScreen,
    showArchived,
    setShowArchived,
    setRecentOpen,
    openSettings,
    perform,
    refresh,
    isPending,
    sidebar,
    setSidebar,
    setSearchOpen,
    screen,
    selected,
    userTask,
    taskCommands,
  });

  return {
    actions,
    activityOpen,
    artifact,
    artifactGeneration,
    attachments,
    busy,
    closeSettings,
    cluster,
    confirmedAttachmentRejected,
    confirmedProjectRejected,
    confirmedResourceRejected,
    connections,
    conversation,
    conversationRow,
    currentScope,
    desktopRead,
    displayName,
    draft,
    draftError,
    error,
    eventCursor,
    events,
    expandedProjects,
    firstSend,
    firstSendBusy,
    firstSendController,
    firstSendError,
    frozenPreset,
    forkConversation,
    headerToolsHost,
    history,
    importLibrary,
    isPending,
    latestView,
    libraryFilter,
    libraryFocus,
    librarySeeds,
    messageNavigation,
    modelPlan,
    navigation,
    newChat,
    nextCursor,
    openArtifact,
    openBranch,
    openSettings,
    pageCursor,
    pendingPreset,
    perform,
    preset,
    project,
    projectEditor,
    projectId,
    projectsOpen,
    readSelection,
    readers,
    recentOpen,
    refresh,
    resourceInitialization,
    resources,
    restoreFirstDraft,
    restoringFirstDraft,
    scope,
    screen,
    searchCommands,
    searchOpen,
    selectConversation,
    selected,
    selectedReader,
    setActivityOpen,
    setArtifact,
    setCluster,
    setConnections,
    setDisplayName,
    setDraft,
    setError,
    setEvents,
    setExpandedProjects,
    setFrozenPreset,
    setHeaderToolsHost,
    setLibraryFilter,
    setLibraryFocus,
    setLibrarySeeds,
    setMessageNavigation,
    setModelPlan,
    setNavigation,
    setNextCursor,
    setPageCursor,
    setPresetId,
    setProjectEditor,
    setProjectId,
    setProjectsOpen,
    setRecentOpen,
    setResources,
    setScreen,
    setSearchOpen,
    setSelected,
    setSelectedConversation,
    setSettingsSection,
    setShowArchived,
    setSidebar,
    setSnapshot,
    setTaskCommands,
    setTaskResources,
    setTaskStatuses,
    setUserTask,
    settingsSection,
    showArchived,
    shutdown,
    sidebar,
    sidebarRef,
    sidebarResize,
    snapshot,
    submitFirst,
    taskCommands,
    taskResources,
    taskStatuses,
    userTask,
    view,
    visibleConversations,
    welcomeDraft,
    welcomeProject,
    welcomeProjectId,
    windowMenus,
  };
}
export type AppController = ReturnType<typeof useAppController>;
export function App() {
  useInterfaceLanguage();
  useEffect(
    () =>
      window.horae.onEvent((e) => {
        if (e.type !== 'browser.attachment') return;
        const scope = 'task:' + e.payload.taskId,
          draft = readAttachmentDraft(scope);
        if (
          !draft.error &&
          !draft.entries.some((v) => v.requestId === e.payload.requestId) &&
          draft.entries.length < 16
        ) {
          saveAttachmentDraft(scope, [
            ...draft.entries,
            { requestId: e.payload.requestId, selectedItemIds: null, manifestHash: null },
          ]);
          window.dispatchEvent(new CustomEvent('horae-browser-attachment', { detail: scope }));
        }
      }),
    [],
  );
  const model = useAppController();
  return <AppShell {...model} />;
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
