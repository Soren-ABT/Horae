import { t } from './i18n.js';
import { useState } from 'react';
import type {
  ConversationRecord,
  NavigationProject,
} from '../../../../packages/contracts/src/navigation.js';
import { projectPreviewCount } from './app-navigation-presentation.js';
import { createProjectNavigationItemCommands } from './app-sidebar-commands.js';
import type { AppController } from './app.js';
import { LibrarySidebar } from './features/library/library-sidebar.js';
import { ScheduledSidebar } from './features/scheduled/scheduled-tasks.js';
import { Icon } from './icons.js';
import { ModeMenu } from './mode-menu.js';
import { RailMore } from './app-rail-view.js';
import { PanelResizeHandle } from './panel-resize.js';
import { newWorkMode } from './presentation.js';
import { SettingsNavigation } from './profile.js';
import { ProjectNavigationTools, type ProjectNavigationSort } from './project-navigation-tools.js';
import { SHORTCUTS } from './shortcuts.js';
import { SidebarActivity } from './sidebar-activity.js';
import { useSidebarChatOrder } from './sidebar-chat-order.js';
import { VisitedSurface } from './ui/visited-surface.js';
import { SidebarMenu } from './ui/sidebar-menu.js';
type ProjectNavigationItemProps = {
  item: NavigationProject;
  projectId: AppController['projectId'];
  selected: AppController['selected'];
  newChat: AppController['newChat'];
  setProjectEditor: AppController['setProjectEditor'];
  perform: AppController['perform'];
  shown: ConversationRecord[];
  conversationRow: AppController['conversationRow'];
  chats: ConversationRecord[];
  expanded: boolean;
  setExpandedProjects: AppController['setExpandedProjects'];
};
export function ProjectNavigationItem(props: ProjectNavigationItemProps) {
  const commands = createProjectNavigationItemCommands(props);

  return (
    <section className="nav-project" key={props.item.id}>
      <div
        className={
          'project-row' + (props.projectId === props.item.id && !props.selected ? ' selected' : '')
        }
      >
        <button className="project-name" onClick={() => props.newChat(props.item.id)}>
          <Icon name="folder" size={16} />
          <span>{props.item.name}</span>
        </button>
        <SidebarMenu
          label={t('项目菜单 {name}', { name: props.item.name })}
          menuLabel={t('项目操作')}
          actions={[
            { label: t('编辑项目'), run: () => props.setProjectEditor(props.item) },
            { label: t('新聊天'), run: () => props.newChat(props.item.id) },
            {
              label: t('移除项目'),
              description: t('保留聊天、文件和运行记录。'),
              run: commands.deleteProject,
            },
          ]}
        />
      </div>
      <div className="project-conversations">
        {props.shown.map((chat) => props.conversationRow(chat))}
        {props.chats.length > projectPreviewCount && (
          <button
            className="project-more"
            aria-expanded={props.expanded}
            onClick={() =>
              props.setExpandedProjects((old) => {
                const next = new Set(old);
                if (next.has(props.item.id)) next.delete(props.item.id);
                else next.add(props.item.id);
                return next;
              })
            }
          >
            {props.expanded ? t('收起') : t('展开显示')}
          </button>
        )}
      </div>
    </section>
  );
}
type ProjectNavigationItemsProps = {
  projectsOpen: AppController['projectsOpen'];
  navigation: AppController['navigation'];
  visibleConversations: AppController['visibleConversations'];
  expandedProjects: AppController['expandedProjects'];
  projectId: AppController['projectId'];
  selected: AppController['selected'];
  newChat: AppController['newChat'];
  setProjectEditor: AppController['setProjectEditor'];
  perform: AppController['perform'];
  conversationRow: AppController['conversationRow'];
  setExpandedProjects: AppController['setExpandedProjects'];
};
export function ProjectNavigationItems(props: ProjectNavigationItemsProps) {
  return (
    <>
      {props.projectsOpen &&
        props.navigation.projects.map((item) => {
          const chats = props.visibleConversations.filter(
            (chat) => chat.projectId === item.id && !chat.pinned,
          );
          const expanded = props.expandedProjects.has(item.id);
          const shown = expanded ? chats : chats.slice(0, projectPreviewCount);
          return (
            <ProjectNavigationItem
              key={item.id}
              {...props}
              {...{
                item,
                shown,
                chats,
                expanded,
              }}
            />
          );
        })}
    </>
  );
}
type ProjectNavigationSectionProps = {
  sort: ProjectNavigationSort;
  onSelectSort(sort: ProjectNavigationSort): void;
  onSetGroupsExpanded(expanded: boolean): void;
  projectsOpen: AppController['projectsOpen'];
  setProjectsOpen: AppController['setProjectsOpen'];
  setProjectEditor: AppController['setProjectEditor'];
  navigation: AppController['navigation'];
  visibleConversations: AppController['visibleConversations'];
  expandedProjects: AppController['expandedProjects'];
  projectId: AppController['projectId'];
  selected: AppController['selected'];
  newChat: AppController['newChat'];
  perform: AppController['perform'];
  conversationRow: AppController['conversationRow'];
  setExpandedProjects: AppController['setExpandedProjects'];
};
export function ProjectNavigationSection(props: ProjectNavigationSectionProps) {
  if (!props.navigation.projects.length) return null;
  return (
    <section className="nav-group">
      <div className="nav-group-heading">
        <button
          className="nav-group-toggle"
          aria-expanded={props.projectsOpen}
          onClick={() => props.setProjectsOpen((value) => !value)}
        >
          {t('项目')}
          <Icon
            name="chevron"
            size={13}
            style={{ transform: props.projectsOpen ? 'rotate(90deg)' : 'none' }}
          />
        </button>
        <ProjectNavigationTools
          sort={props.sort}
          onSelectSort={props.onSelectSort}
          onSetGroupsExpanded={props.onSetGroupsExpanded}
          onCreate={() => props.setProjectEditor(null)}
        />
      </div>
      <ProjectNavigationItems {...props} />
    </section>
  );
}
type ConversationNavigationProps = {
  visibleConversations: AppController['visibleConversations'];
  conversationRow: AppController['conversationRow'];
  projectsOpen: AppController['projectsOpen'];
  setProjectsOpen: AppController['setProjectsOpen'];
  setProjectEditor: AppController['setProjectEditor'];
  navigation: AppController['navigation'];
  expandedProjects: AppController['expandedProjects'];
  projectId: AppController['projectId'];
  selected: AppController['selected'];
  newChat: AppController['newChat'];
  perform: AppController['perform'];
  setExpandedProjects: AppController['setExpandedProjects'];
  recentOpen: AppController['recentOpen'];
  setRecentOpen: AppController['setRecentOpen'];
  showArchived: AppController['showArchived'];
  setShowArchived: AppController['setShowArchived'];
  pageCursor: AppController['pageCursor'];
  nextCursor: AppController['nextCursor'];
  setPageCursor: AppController['setPageCursor'];
};
export function ConversationNavigation(props: ConversationNavigationProps) {
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const order = useSidebarChatOrder(props.visibleConversations);
  const pinned = order.orderedConversations.filter((item) => item.pinned);
  const recent = order.orderedConversations.filter((item) => !item.pinned && !item.projectId);
  function conversationRow(item: ConversationRecord) {
    if (order.sort === 'updated') return props.conversationRow(item);
    const id = item.taskId;
    return props.conversationRow(item, {
      dropBefore: (source) => order.moveBefore(source, id),
      ...(order.canMoveConversation(id, 'up') && { up: () => order.moveConversation(id, 'up') }),
      ...(order.canMoveConversation(id, 'down') && {
        down: () => order.moveConversation(id, 'down'),
      }),
    });
  }
  return (
    <>
      {pinned.length > 0 && (
        <section className="nav-group">
          <div className="nav-group-heading">
            <button
              className="nav-group-toggle"
              aria-expanded={pinnedOpen}
              onClick={() => setPinnedOpen((open) => !open)}
            >
              {t('置顶')}
              <Icon
                name="chevron"
                size={13}
                style={{ transform: pinnedOpen ? 'rotate(90deg)' : 'none' }}
              />
            </button>
          </div>
          {pinnedOpen && pinned.map(conversationRow)}
        </section>
      )}
      <ProjectNavigationSection
        {...props}
        visibleConversations={order.orderedConversations}
        conversationRow={conversationRow}
        sort={order.sort}
        onSelectSort={order.selectSort}
        onSetGroupsExpanded={(open) => {
          setPinnedOpen(open);
          props.setProjectsOpen(open);
          props.setRecentOpen(open);
        }}
      />
      <section className="nav-group">
        <div className="nav-group-heading">
          <button
            className="nav-group-toggle"
            aria-expanded={props.recentOpen}
            onClick={() => props.setRecentOpen((old) => !old)}
          >
            {props.showArchived ? t('已归档') : t('最近')}
          </button>
          <div className="nav-group-actions">
            <SidebarMenu
              label={t('最近列表菜单')}
              menuLabel={t('最近列表操作')}
              actions={[
                {
                  label: props.showArchived ? t('查看最近聊天') : t('查看归档聊天'),
                  run: () => {
                    props.setShowArchived((value) => !value);
                    props.setRecentOpen(true);
                  },
                },
              ]}
            />
          </div>
        </div>
        {props.recentOpen && recent.map(conversationRow)}
        {props.recentOpen && props.showArchived && !props.visibleConversations.length && (
          <p className="sidebar-empty">{t('暂无归档聊天')}</p>
        )}
      </section>
      {(props.pageCursor || props.nextCursor) && (
        <div className="nav-group-heading">
          {props.pageCursor && (
            <button onClick={() => props.setPageCursor(null)}>{t('返回首页')}</button>
          )}
          {props.nextCursor && (
            <button onClick={() => props.setPageCursor(props.nextCursor)}>{t('下一页聊天')}</button>
          )}
        </div>
      )}
    </>
  );
}
type TaskSidebarContentProps = {
  activityOpen: AppController['activityOpen'];
  visibleConversations: AppController['visibleConversations'];
  navigation: AppController['navigation'];
  showArchived: AppController['showArchived'];
  screen: AppController['screen'];
  selected: AppController['selected'];
  selectConversation: AppController['selectConversation'];
  conversationRow: AppController['conversationRow'];
  projectsOpen: AppController['projectsOpen'];
  setProjectsOpen: AppController['setProjectsOpen'];
  setProjectEditor: AppController['setProjectEditor'];
  expandedProjects: AppController['expandedProjects'];
  projectId: AppController['projectId'];
  newChat: AppController['newChat'];
  perform: AppController['perform'];
  setExpandedProjects: AppController['setExpandedProjects'];
  recentOpen: AppController['recentOpen'];
  setRecentOpen: AppController['setRecentOpen'];
  setShowArchived: AppController['setShowArchived'];
  pageCursor: AppController['pageCursor'];
  nextCursor: AppController['nextCursor'];
  setPageCursor: AppController['setPageCursor'];
};
export function TaskSidebarContent(props: TaskSidebarContentProps) {
  return (
    <>
      {props.activityOpen ? (
        <SidebarActivity
          conversations={props.visibleConversations}
          projects={props.navigation.projects}
          archived={props.showArchived}
          selected={props.screen === 'chat' ? props.selected : null}
          onSelect={(item) => props.selectConversation(item.taskId)}
        />
      ) : (
        <ConversationNavigation {...props} />
      )}
    </>
  );
}
type SidebarScrollProps = {
  activityOpen: AppController['activityOpen'];
  visibleConversations: AppController['visibleConversations'];
  navigation: AppController['navigation'];
  showArchived: AppController['showArchived'];
  screen: AppController['screen'];
  selected: AppController['selected'];
  selectConversation: AppController['selectConversation'];
  conversationRow: AppController['conversationRow'];
  projectsOpen: AppController['projectsOpen'];
  setProjectsOpen: AppController['setProjectsOpen'];
  setProjectEditor: AppController['setProjectEditor'];
  expandedProjects: AppController['expandedProjects'];
  projectId: AppController['projectId'];
  newChat: AppController['newChat'];
  perform: AppController['perform'];
  setExpandedProjects: AppController['setExpandedProjects'];
  recentOpen: AppController['recentOpen'];
  setRecentOpen: AppController['setRecentOpen'];
  setShowArchived: AppController['setShowArchived'];
  pageCursor: AppController['pageCursor'];
  nextCursor: AppController['nextCursor'];
  setPageCursor: AppController['setPageCursor'];
};
export function SidebarScroll(props: SidebarScrollProps) {
  return <div className="sidebar-scroll">{<TaskSidebarContent {...props} />}</div>;
}
type TaskSidebarProps = {
  openSettings: AppController['openSettings'];
  view: AppController['view'];
  draft: AppController['draft'];
  setDraft: AppController['setDraft'];
  newChat: AppController['newChat'];
  activityOpen: AppController['activityOpen'];
  setActivityOpen: AppController['setActivityOpen'];
  setSearchOpen: AppController['setSearchOpen'];
  setScreen: AppController['setScreen'];
  visibleConversations: AppController['visibleConversations'];
  navigation: AppController['navigation'];
  showArchived: AppController['showArchived'];
  screen: AppController['screen'];
  selected: AppController['selected'];
  selectConversation: AppController['selectConversation'];
  conversationRow: AppController['conversationRow'];
  projectsOpen: AppController['projectsOpen'];
  setProjectsOpen: AppController['setProjectsOpen'];
  setProjectEditor: AppController['setProjectEditor'];
  expandedProjects: AppController['expandedProjects'];
  projectId: AppController['projectId'];
  perform: AppController['perform'];
  setExpandedProjects: AppController['setExpandedProjects'];
  recentOpen: AppController['recentOpen'];
  setRecentOpen: AppController['setRecentOpen'];
  setShowArchived: AppController['setShowArchived'];
  pageCursor: AppController['pageCursor'];
  nextCursor: AppController['nextCursor'];
  setPageCursor: AppController['setPageCursor'];
};
export function TaskSidebar(props: TaskSidebarProps) {
  const { view } = props;
  return (
    <>
      <div className="sidebar-brand">
        <ModeMenu
          mode={view?.task.mode ?? newWorkMode(props.draft.mode)}
          className="sidebar-mode-menu"
          onChange={(mode) => {
            if (view?.task.mode === mode) return;
            props.setDraft((old) => ({ ...old, mode }));
            props.newChat();
          }}
        />
        <div className="brand-actions">
          <button
            className={'icon-button brand-icon' + (props.activityOpen ? ' is-active' : '')}
            aria-label={t('活动')}
            aria-pressed={props.activityOpen}
            title={t('活动 · 优先事项与最近更新')}
            onClick={() => props.setActivityOpen((value) => !value)}
          >
            <Icon name="bell" size={17} />
          </button>
          <button
            className="icon-button brand-icon"
            aria-label={t('搜索')}
            title={t('搜索与命令 · {key}', { key: SHORTCUTS.search })}
            onClick={() => props.setSearchOpen(true)}
          >
            <Icon name="search" size={17} />
          </button>
        </div>
      </div>
      <div className="sidebar-nav">
        <button
          className="sidebar-action"
          title={t('新聊天 · {key}', { key: SHORTCUTS.newChat })}
          onClick={() => props.newChat()}
        >
          <Icon name="new-chat" size={18} />
          {t('新聊天')}{' '}
        </button>
        <button
          className="sidebar-action"
          aria-label={t('打开资料空间')}
          onClick={() => props.setScreen('library')}
        >
          <Icon name="library" size={18} />
          {t('资料空间')}
        </button>
        <button className="sidebar-action" onClick={() => props.setScreen('scheduled')}>
          <Icon name="schedule" size={18} />
          {t('定时任务')}
        </button>
        <RailMore {...props} />
      </div>
      <SidebarScroll {...props} />
    </>
  );
}
type SidebarContentProps = {
  openSettings: AppController['openSettings'];
  screen: AppController['screen'];
  settingsSection: AppController['settingsSection'];
  setSettingsSection: AppController['setSettingsSection'];
  libraryFilter: AppController['libraryFilter'];
  setLibraryFilter: AppController['setLibraryFilter'];
  importLibrary: AppController['importLibrary'];
  setLibraryFocus: AppController['setLibraryFocus'];
  setSearchOpen: AppController['setSearchOpen'];
  setScreen: AppController['setScreen'];
  setActivityOpen: AppController['setActivityOpen'];
  librarySeeds: AppController['librarySeeds'];
  view: AppController['view'];
  draft: AppController['draft'];
  setDraft: AppController['setDraft'];
  newChat: AppController['newChat'];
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
  perform: AppController['perform'];
  setExpandedProjects: AppController['setExpandedProjects'];
  recentOpen: AppController['recentOpen'];
  setRecentOpen: AppController['setRecentOpen'];
  setShowArchived: AppController['setShowArchived'];
  pageCursor: AppController['pageCursor'];
  nextCursor: AppController['nextCursor'];
  setPageCursor: AppController['setPageCursor'];
};
export function SidebarContent(props: SidebarContentProps) {
  return (
    <>
      {props.screen === 'settings' ? (
        <SettingsNavigation section={props.settingsSection} onSelect={props.setSettingsSection} />
      ) : null}
      <VisitedSurface active={props.screen === 'scheduled'}>
        <ScheduledSidebar onOpenTask={props.selectConversation} />
      </VisitedSurface>
      <VisitedSurface active={props.screen === 'library'}>
        <LibrarySidebar
          filter={props.libraryFilter}
          onFilter={props.setLibraryFilter}
          onImport={props.importLibrary}
          onOpenDocument={props.setLibraryFocus}
          onSearch={() => props.setSearchOpen(true)}
          onActivity={() => {
            props.setScreen('chat');
            props.setActivityOpen(true);
          }}
          refreshKey={props.librarySeeds.length}
        />
      </VisitedSurface>
      <VisitedSurface active={!['settings', 'scheduled', 'library'].includes(props.screen)}>
        <TaskSidebar {...props} />
      </VisitedSurface>
    </>
  );
}
type AppSidebarProps = {
  openSettings: AppController['openSettings'];
  sidebarRef: AppController['sidebarRef'];
  screen: AppController['screen'];
  sidebar: AppController['sidebar'];
  sidebarResize: AppController['sidebarResize'];
  settingsSection: AppController['settingsSection'];
  setSettingsSection: AppController['setSettingsSection'];
  libraryFilter: AppController['libraryFilter'];
  setLibraryFilter: AppController['setLibraryFilter'];
  importLibrary: AppController['importLibrary'];
  setLibraryFocus: AppController['setLibraryFocus'];
  setSearchOpen: AppController['setSearchOpen'];
  setScreen: AppController['setScreen'];
  setActivityOpen: AppController['setActivityOpen'];
  librarySeeds: AppController['librarySeeds'];
  view: AppController['view'];
  draft: AppController['draft'];
  setDraft: AppController['setDraft'];
  newChat: AppController['newChat'];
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
  perform: AppController['perform'];
  setExpandedProjects: AppController['setExpandedProjects'];
  recentOpen: AppController['recentOpen'];
  setRecentOpen: AppController['setRecentOpen'];
  setShowArchived: AppController['setShowArchived'];
  pageCursor: AppController['pageCursor'];
  nextCursor: AppController['nextCursor'];
  setPageCursor: AppController['setPageCursor'];
};
export function AppSidebar(props: AppSidebarProps) {
  return (
    <aside
      ref={props.sidebarRef}
      id="task-sidebar"
      className={'sidebar' + (props.screen === 'settings' ? ' settings-sidebar' : '')}
      aria-label={
        props.screen === 'settings'
          ? t('设置导航')
          : props.screen === 'library'
            ? t('资料空间导航')
            : props.screen === 'scheduled'
              ? t('定时任务导航')
              : t('任务导航')
      }
      inert={!props.sidebar}
    >
      <PanelResizeHandle resize={props.sidebarResize} label={t('调整会话侧栏宽度')} />
      {<SidebarContent {...props} />}
    </aside>
  );
}
