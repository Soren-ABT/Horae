import { t } from './i18n.js';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './icons.js';
import { visibleElement } from './ui/focus-surface.js';
import { focusMenuItem, menuOwnsKey, navigateMenu, type MenuStart } from './ui/menu-navigation.js';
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

/** Measure translated labels at the selected font size, including when the menu is folded. */
function useMenuDensity(close: (next: null) => void) {
  const space = useRef<HTMLDivElement>(null);
  const [density, setDensity] = useState<'normal' | 'tight' | 'folded'>('normal');
  useLayoutEffect(() => {
    const slot = space.current!;
    const labels = slot.querySelector<HTMLElement>('.desktop-menu-measure')!;
    let folded = false;
    const measure = () => {
      const excess = labels.offsetWidth - slot.clientWidth;
      // Tight spacing saves 5px per side of each label.
      const next =
        excess <= 0 ? 'normal' : excess <= 10 * labels.childElementCount ? 'tight' : 'folded';
      if (folded !== (next === 'folded')) {
        folded = next === 'folded';
        if (slot.contains(document.activeElement))
          slot.querySelector<HTMLElement>('[data-menu-index="0"]')?.focus({ preventScroll: true });
        close(null);
      }
      setDensity(next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    observer.observe(labels);
    measure();
    return () => observer.disconnect();
  }, [close]);
  return { space, density };
}

function MenuCommands({
  sections,
  invoke,
}: {
  sections: TitlebarProps['menus'];
  invoke: (item: WindowMenuItem) => void;
}) {
  return sections.map(({ label, items }) => (
    <div key={label} role="group" aria-label={label}>
      {sections.length > 1 && (
        <div className="desktop-menu-section" aria-hidden="true">
          {label}
        </div>
      )}
      {items.map((item) => (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          key={item.id}
          disabled={item.enabled === false}
          className={item.divider ? 'menu-group-start' : undefined}
          onClick={() => invoke(item)}
        >
          <span className="menu-check" aria-hidden="true">
            {item.checked ? '✓' : ''}
          </span>
          <span>{item.label}</span>
          <kbd>{item.shortcut}</kbd>
        </button>
      ))}
    </div>
  ));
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
  const { space, density } = useMenuDensity(setOpen);
  const folded = density === 'folded';
  const triggers = folded ? menus.slice(0, 1) : menus;
  const root = useRef<HTMLElement>(null);
  const prior = useRef<HTMLElement | null>(null);
  const start = useRef<MenuStart>('first');
  const id = useId();
  const show = (index: number, position: MenuStart = 'first') => {
    if (open === null && !root.current?.contains(document.activeElement))
      prior.current = document.activeElement as HTMLElement | null;
    start.current = position;
    setOpen(index);
  };
  const dismiss = (focus: boolean) => {
    if (focus && open !== null)
      root.current?.querySelector<HTMLButtonElement>(`[data-menu-index="${open}"]`)?.focus();
    setOpen(null);
  };
  const invoke = (item: WindowMenuItem) => {
    const origin = prior.current;
    if (origin !== document.body && visibleElement(origin) && !origin.matches(':disabled')) {
      dismiss(false);
      origin.focus({ preventScroll: true });
    } else dismiss(true);
    item.invoke();
  };
  useLayoutEffect(() => {
    if (open === null) {
      prior.current = null;
      return;
    }
    const panel = root.current?.querySelector('[data-window-menu-open]');
    if (panel) focusMenuItem(panel, start.current);
    const outside = (event: PointerEvent) => {
      if (!root.current?.querySelector('[role="menubar"]')?.contains(event.target as Node))
        dismiss(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return (
    <header className="desktop-titlebar" ref={root} aria-label={t('窗口工具栏')}>
      <WindowNavigation
        navigation={navigation}
        sidebar={sidebar}
        onSidebar={onSidebar}
        onNewChat={onNewChat}
      />
      <div className="desktop-menu-space" ref={space} data-density={density}>
        <div className="desktop-menu-measure" aria-hidden="true">
          {menus.map((menu) => (
            <span key={menu.label} className="desktop-menu-trigger">
              {menu.label}
            </span>
          ))}
        </div>
        <nav
          role="menubar"
          aria-label={t('应用菜单栏')}
          className="desktop-menubar"
          onBlur={(event) => {
            if (
              open !== null &&
              event.relatedTarget &&
              !event.currentTarget.contains(event.relatedTarget)
            )
              dismiss(false);
          }}
          onKeyDown={(event) => {
            if (!menuOwnsKey(event)) return;
            if (event.key === 'Escape' && open !== null) {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) dismiss(true);
              return;
            }
            if (event.key === 'Tab' && open !== null) {
              dismiss(true);
              return;
            }
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              if (folded) return;
              event.preventDefault();
              const focused = (event.target as HTMLElement).closest<HTMLElement>(
                '[data-menu-index]',
              );
              const index = open ?? Number(focused?.dataset.menuIndex ?? 0);
              show((index + (event.key === 'ArrowRight' ? 1 : -1) + menus.length) % menus.length);
            } else if (open !== null && (event.target as HTMLElement).closest('[role="menu"]')) {
              navigateMenu(event);
            }
          }}
        >
          {triggers.map((menu, index) => (
            <div key={menu.label} className="desktop-menu-host">
              <button
                type="button"
                role="menuitem"
                aria-label={index === 0 ? t('应用菜单') : t('{label}菜单', { label: menu.label })}
                className="desktop-menu-trigger"
                title={folded ? t('应用菜单') : undefined}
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
                  if (
                    menuOwnsKey(event) &&
                    (event.key === 'ArrowDown' || event.key === 'ArrowUp')
                  ) {
                    event.preventDefault();
                    show(index, event.key === 'ArrowUp' ? 'last' : 'first');
                  }
                }}
              >
                {folded ? <Icon name="more" size={19} /> : menu.label}
              </button>
              {open === index && (
                <div
                  className="desktop-menu-popup"
                  role="menu"
                  id={id}
                  aria-label={folded ? t('应用菜单') : menu.label}
                  data-window-menu-open
                >
                  <MenuCommands sections={folded ? menus : [menu]} invoke={invoke} />
                </div>
              )}
            </div>
          ))}
        </nav>
      </div>
    </header>
  );
}
