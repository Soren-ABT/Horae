import { createAppRailCommands } from './app-rail-commands.js';
import type { AppController } from './app.js';
import { Icon } from './icons.js';
import { ProfileMenu } from './profile.js';
type RailMoreMenuProps = {
  setScreen: AppController['setScreen'];
  setSearchOpen: AppController['setSearchOpen'];
  openSettings: AppController['openSettings'];
};
export function RailMoreMenu(props: RailMoreMenuProps) {
  return (
    <div role="menu" aria-label="更多导航">
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.setScreen('library');
        }}
      >
        资料空间
      </button>
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.setSearchOpen(true);
        }}
      >
        搜索与命令{' '}
      </button>
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.openSettings('notifications');
        }}
      >
        通知设置
      </button>
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.openSettings('shortcuts');
        }}
      >
        键盘快捷键{' '}
      </button>
      <button
        role="menuitem"
        onClick={(event) => {
          event.currentTarget.closest('details')?.removeAttribute('open');
          props.openSettings('about');
        }}
      >
        关于 Horae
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
    <details className="rail-more">
      <summary aria-label="更多" title="更多">
        ···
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
  snapshot: AppController['snapshot'];
  isPending: AppController['isPending'];
  perform: AppController['perform'];
};
export function AppRail(props: AppRailProps) {
  const commands = createAppRailCommands(props);

  return (
    <nav className="app-rail" aria-label="主要导航">
      <button
        className={props.screen === 'chat' ? 'active' : ''}
        aria-current={props.screen === 'chat' ? 'page' : undefined}
        aria-label="新任务首页"
        title="首页"
        onClick={() => props.newChat(null)}
      >
        <Icon name={props.screen === 'chat' ? 'home-filled' : 'home'} />
      </button>
      <button
        className={props.screen === 'library' ? 'active' : ''}
        aria-current={props.screen === 'library' ? 'page' : undefined}
        aria-label="打开资料空间"
        title="资料空间"
        onClick={() => props.setScreen('library')}
      >
        <Icon name="copy" />
      </button>
      <button
        className={props.screen === 'scheduled' ? 'active' : ''}
        aria-current={props.screen === 'scheduled' ? 'page' : undefined}
        aria-label="定时任务"
        title="定时任务"
        onClick={() => {
          props.setScreen('scheduled');
          props.setSidebar(true);
        }}
      >
        <Icon name="clock" />
      </button>
      <RailMore {...props} />
      <div className="rail-spacer" />
      <ProfileMenu
        name={props.displayName}
        onOpen={props.openSettings}
        disabled={!props.snapshot || props.isPending('shutdown')}
        onExit={commands.stopAndExit}
      />
    </nav>
  );
}
