import { t } from './i18n.js';
import { createAppRailCommands } from './app-rail-commands.js';
import type { AppController } from './app.js';
import { Icon } from './icons.js';
import { useCollapsedNavigationFocus } from './navigation-sidebar-visibility.js';
import { ProfileMenu } from './profile.js';
import { detailsMenuEvents, dismissDetailsMenu } from './ui/menu-navigation.js';

type RailMoreMenuProps = {
  setScreen: AppController['setScreen'];
  setSearchOpen: AppController['setSearchOpen'];
  openSettings: AppController['openSettings'];
};
export function RailMoreMenu(props: RailMoreMenuProps) {
  const actions = [
    { icon: 'model', label: t('API 与模型'), run: () => props.openSettings('models') },
    { icon: 'search', label: t('搜索与命令'), run: () => props.setSearchOpen(true) },
    { icon: 'bell', label: t('通知设置'), run: () => props.openSettings('notifications') },
    { icon: 'keyboard', label: t('键盘快捷键'), run: () => props.openSettings('shortcuts') },
    { icon: 'info', label: t('关于 Horae'), run: () => props.openSettings('about') },
  ] as const;
  return (
    <div role="menu" aria-label={t('更多导航')}>
      {actions.map(({ icon, label, run }) => (
        <button
          key={icon}
          type="button"
          role="menuitem"
          tabIndex={-1}
          onClick={(event) => {
            const details = event.currentTarget.closest('details');
            if (details) dismissDetailsMenu(details);
            run();
          }}
        >
          <Icon name={icon} size={16} />
          {label}
          {icon === 'search' && <kbd aria-hidden="true">Ctrl+K</kbd>}
          {icon === 'keyboard' && <kbd aria-hidden="true">Ctrl+/</kbd>}
        </button>
      ))}
    </div>
  );
}
export function RailMore(props: RailMoreMenuProps) {
  return (
    <details className="rail-more" {...detailsMenuEvents}>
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
  sidebar: AppController['sidebar'];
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
  const inTitlebar =
    !props.sidebar &&
    (props.screen === 'library' || props.screen === 'scheduled' || props.screen === 'settings');
  useCollapsedNavigationFocus(props.sidebar, inTitlebar);

  return (
    <nav
      className="app-rail"
      aria-label={t('主要导航')}
      data-in-titlebar={inTitlebar || undefined}
      inert={!props.sidebar && !inTitlebar}
      aria-hidden={(!props.sidebar && !inTitlebar) || undefined}
    >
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
