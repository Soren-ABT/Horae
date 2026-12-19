import { t } from './i18n.js';
import { createAppRailCommands } from './app-rail-commands.js';
import type { AppController } from './app.js';
import { Icon } from './icons.js';
import { ProfileMenu } from './profile.js';
import { navigateMenu } from './ui/menu-navigation.js';
type RailMoreMenuProps = {
  setScreen: AppController['setScreen'];
  setSearchOpen: AppController['setSearchOpen'];
  openSettings: AppController['openSettings'];
};
export function RailMoreMenu(props: RailMoreMenuProps) {
  return (
    <div role="menu" aria-label={t('更多导航')}>
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.openSettings('models');
        }}
      >
        <Icon name="model" size={16} />
        {t('API 与模型')}
      </button>
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.setSearchOpen(true);
        }}
      >
        <Icon name="search" size={16} />
        {t('搜索与命令')} <kbd aria-hidden="true">Ctrl+K</kbd>
      </button>
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.openSettings('notifications');
        }}
      >
        <Icon name="bell" size={16} />
        {t('通知设置')}
      </button>
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.openSettings('shortcuts');
        }}
      >
        <Icon name="keyboard" size={16} />
        {t('键盘快捷键')}
      </button>
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.openSettings('about');
        }}
      >
        <Icon name="info" size={16} />
        {t('关于 Horae')}
      </button>
    </div>
  );
}
type RailMoreProps = {
  setScreen: AppController['setScreen'];
  setSearchOpen: AppController['setSearchOpen'];
  openSettings: AppController['openSettings'];
};
export function RailMore(props: RailMoreProps) {
  return (
    <details
      className="rail-more"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onToggle={({ currentTarget }) => {
        if (currentTarget.open) currentTarget.querySelector('button')?.focus();
      }}
      onKeyDown={(event) => {
        if (!event.currentTarget.open) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        } else navigateMenu(event);
      }}
    >
      <summary
        className="sidebar-action"
        aria-label={t('更多')}
        title={t('更多')}
        aria-haspopup="menu"
      >
        <Icon name="more" size={16} />
        {t('更多')}
      </summary>
      <RailMoreMenu {...props} />
    </details>
  );
}
type AppRailProps = {
  screen: AppController['screen'];
  newChat: AppController['newChat'];
  setScreen: AppController['setScreen'];
  setSidebar: AppController['setSidebar'];
  setSearchOpen: AppController['setSearchOpen'];
  openSettings: AppController['openSettings'];
  displayName: AppController['displayName'];
  closeSettings: AppController['closeSettings'];
  snapshot: AppController['snapshot'];
  isPending: AppController['isPending'];
  perform: AppController['perform'];
};
export function AppRail(props: AppRailProps) {
  const commands = createAppRailCommands(props);

  return (
    <nav className="app-rail" aria-label={t('主要导航')}>
      <ProfileMenu
        compact={props.screen === 'chat'}
        name={props.displayName}
        onOpen={props.openSettings}
        disabled={!props.snapshot || props.isPending('shutdown')}
        onExit={commands.stopAndExit}
      />
      <div className="rail-spacer" />
      <button
        className="rail-home"
        aria-label={t('新任务首页')}
        title={t('首页')}
        onClick={() => props.newChat(null)}
      >
        <Icon name="home" />
      </button>
      {props.screen !== 'chat' && (
        <>
          <button
            className={props.screen === 'library' ? 'active' : ''}
            aria-current={props.screen === 'library' ? 'page' : undefined}
            aria-label={t('打开资料空间')}
            title={t('资料空间')}
            onClick={() => props.setScreen('library')}
          >
            <Icon name="library" />
          </button>
          <button
            className={props.screen === 'scheduled' ? 'active' : ''}
            aria-current={props.screen === 'scheduled' ? 'page' : undefined}
            aria-label={t('定时任务')}
            title={t('定时任务')}
            onClick={() => {
              props.setScreen('scheduled');
              props.setSidebar(true);
            }}
          >
            <Icon name="schedule" />
          </button>
        </>
      )}
      <button
        type="button"
        className={props.screen === 'settings' ? 'active rail-settings' : 'rail-settings'}
        aria-current={props.screen === 'settings' ? 'page' : undefined}
        aria-label={props.screen === 'settings' ? t('退出设置') : t('打开设置')}
        title={props.screen === 'settings' ? t('退出设置 · Esc') : t('设置 · Ctrl+,')}
        onClick={() =>
          props.screen === 'settings' ? props.closeSettings() : props.openSettings('presets')
        }
      >
        <Icon name="gear" size={18} />
      </button>
    </nav>
  );
}
