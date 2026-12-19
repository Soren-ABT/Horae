import { t } from './i18n.js';
import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from './icons.js';
import './desktop-titlebar.css';

export interface WindowMenuItem {
  id: string;
  label: string;
  shortcut?: string;
  enabled?: boolean;
  divider?: boolean;
  checked?: boolean;
  invoke: () => void;
}
interface TitlebarProps {
  menus: Array<{ label: string; items: WindowMenuItem[] }>;
  sidebar: boolean;
  onNewChat?: (() => void) | undefined;
  onSidebar: () => void;
  navigation: { canBack: boolean; canForward: boolean; back: () => void; forward: () => void };
}

function WindowNavigation({
  navigation,
  sidebar,
  onSidebar,
  onNewChat,
}: Pick<TitlebarProps, 'navigation' | 'sidebar' | 'onSidebar' | 'onNewChat'>) {
  return (
    <div className="window-navigation">
      <button
        title={t('后退 · Alt+←')}
        aria-label={t('后退')}
        disabled={!navigation.canBack}
        onClick={navigation.back}
      >
        <Icon name="arrow-left" size={20} />
      </button>
      <button
        title={t('前进 · Alt+→')}
        aria-label={t('前进')}
        disabled={!navigation.canForward}
        onClick={navigation.forward}
      >
        <Icon name="arrow-right" size={20} />
      </button>
      <button
        title={t('切换左侧栏 · Ctrl+Shift+S')}
        aria-label={sidebar ? t('收起任务侧栏') : t('展开任务侧栏')}
        aria-pressed={sidebar}
        aria-controls="task-sidebar"
        onClick={onSidebar}
      >
        <Icon name="panel-left" size={20} />
      </button>
      {onNewChat && !sidebar && (
        <button type="button" aria-label={t('新任务首页')} title={t('新聊天')} onClick={onNewChat}>
          <Icon name="new-chat" size={18} />
        </button>
      )}
    </div>
  );
}

export function DesktopTitlebar({
  menus,
  sidebar,
  onSidebar,
  navigation,
  onNewChat,
}: TitlebarProps) {
  const [open, setOpen] = useState<number | null>(null);
  const root = useRef<HTMLElement>(null);
  const prior = useRef<HTMLElement | null>(null);
  const id = useId();
  const show = (index: number) => {
    if (open === null && !root.current?.contains(document.activeElement))
      prior.current = document.activeElement as HTMLElement | null;
    setOpen(index);
  };
  const dismiss = (focus: boolean) => {
    if (focus && open !== null)
      root.current?.querySelector<HTMLButtonElement>(`[data-menu-index="${open}"]`)?.focus();
    setOpen(null);
  };
  useEffect(() => {
    if (open === null) return;
    const frame = requestAnimationFrame(() =>
      root.current
        ?.querySelector<HTMLButtonElement>(
          '[data-window-menu-open] [role="menuitem"]:not(:disabled)',
        )
        ?.focus(),
    );
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);
  return (
    <header className="desktop-titlebar" ref={root} aria-label={t('窗口工具栏')}>
      <WindowNavigation
        navigation={navigation}
        sidebar={sidebar}
        onSidebar={onSidebar}
        onNewChat={onNewChat}
      />
      <nav
        role="menubar"
        aria-label={t('应用菜单栏')}
        className="desktop-menubar"
        onKeyDown={(event) => {
          if (event.key === 'Tab' && open !== null) {
            setOpen(null);
            return;
          }
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            const focused = (event.target as HTMLElement).closest<HTMLElement>('[data-menu-index]');
            const index = open ?? Number(focused?.dataset.menuIndex ?? 0);
            show((index + (event.key === 'ArrowRight' ? 1 : -1) + menus.length) % menus.length);
          }
          if (
            open !== null &&
            ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) &&
            !(event.target as HTMLElement).matches('.desktop-menu-trigger')
          ) {
            event.preventDefault();
            const items = Array.from(
              root.current?.querySelectorAll<HTMLButtonElement>(
                '[data-window-menu-open] [role="menuitem"]:not(:disabled)',
              ) ?? [],
            );
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? items.length - 1
                  : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
            items[next]?.focus();
          }
        }}
      >
        {menus.map((menu, index) => (
          <div key={menu.label} className="desktop-menu-host">
            <button
              type="button"
              role="menuitem"
              aria-label={index === 0 ? t('应用菜单') : t('{label}菜单', { label: menu.label })}
              className="desktop-menu-trigger"
              data-menu-index={index}
              aria-haspopup="menu"
              aria-expanded={open === index}
              aria-controls={open === index ? id : undefined}
              onPointerDown={() => {
                if (open === null) prior.current = document.activeElement as HTMLElement | null;
              }}
              onPointerEnter={() => {
                if (open !== null && open !== index) show(index);
              }}
              onClick={() => (open === index ? dismiss(false) : show(index))}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  show(index);
                }
              }}
            >
              {menu.label}
            </button>
            {open === index && (
              <div
                className="desktop-menu-popup"
                role="menu"
                id={id}
                aria-label={menu.label}
                data-window-menu-open
              >
                {menu.items.map((item) => (
                  <button
                    type="button"
                    role="menuitem"
                    key={item.id}
                    disabled={item.enabled === false}
                    className={item.divider ? 'menu-group-start' : undefined}
                    onClick={() => {
                      setOpen(null);
                      if (prior.current?.isConnected && !prior.current.closest('[inert]'))
                        prior.current.focus();
                      item.invoke();
                    }}
                  >
                    <span className="menu-check" aria-hidden="true">
                      {item.checked ? '✓' : ''}
                    </span>
                    <span>{item.label}</span>
                    <kbd>{item.shortcut}</kbd>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </nav>
      <div className="desktop-drag-region" aria-hidden="true" />
    </header>
  );
}
