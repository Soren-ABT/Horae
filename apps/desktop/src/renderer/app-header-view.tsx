import { createAppHeaderCommands } from './app-header-commands.js';
import type { AppController } from './app.js';
import { ConversationTitleMenu } from './conversation-title-menu.js';
import { ConversationLabel } from './conversation-label.js';
import { Icon } from './icons.js';
import { settingsLabels } from './profile.js';
type AppHeaderProps = {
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
};
export function AppHeader(props: AppHeaderProps) {
  const commands = createAppHeaderCommands(props);

  const { view, project } = props;
  const title = props.conversation?.title ?? view?.task.title ?? '聊天';
  return (
    <header className="topbar">
      <div className="breadcrumb">
        {props.screen === 'settings' ? (
          settingsLabels[props.settingsSection]
        ) : props.screen === 'library' ? (
          '全部资料'
        ) : props.screen === 'scheduled' ? (
          '定时任务'
        ) : props.screen === 'samples' ? (
          '验证样例'
        ) : props.screen === 'model-test' ? (
          '模型验证'
        ) : props.selected ? (
          <>
            <Icon name="folder" size={18} />
            <ConversationLabel title={title} />
          </>
        ) : (
          <>
            <Icon name="folder" size={17} />
            <span title={project?.name}>{project?.name}</span>
          </>
        )}
      </div>
      <div className="topbar-actions">
        {props.screen === 'chat' && props.conversation && (
          <ConversationTitleMenu
            key={props.conversation.taskId}
            conversation={props.conversation}
            busy={props.isPending('organize-chat')}
            onUpdate={commands.updateConversation}
          />
        )}
        {props.screen === 'chat' && props.selected && props.userTask && (
          <div id="task-header-tools" ref={props.setHeaderToolsHost} />
        )}
        {project && !props.selected && props.screen === 'chat' && (
          <button
            className="icon-button"
            aria-label="编辑当前项目"
            onClick={() => props.setProjectEditor(project)}
          >
            <Icon name="settings" size={17} />
          </button>
        )}
      </div>
    </header>
  );
}
