import { t } from '../../i18n.js';
import { guardChatPaste } from '../../composer-paste.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { Icon, type IconName } from '../../icons.js';
import { usePanelResize, PanelResizeHandle } from '../../panel-resize.js';
import { toast } from '../../ui/toast.js';
import { menuIndex, menuOwnsKey } from '../../ui/menu-navigation.js';
import { visibleElement } from '../../ui/focus-surface.js';
import { panelOwnsEscape } from '../../reader-layer.js';
import './dock-panel.css';
import { WorkspaceTabPicker, blankTabNumber } from './workspace-tab-picker.js';

/** Chromium sizes the editor from its value and available inline space. */
export function ChatInput(props: Omit<ComponentProps<'textarea'>, 'rows'>) {
  return (
    <textarea
      {...props}
      onPaste={(e) => {
        props.onPaste?.(e);
        guardChatPaste(e);
      }}
      rows={1}
      className={'chat-input ' + (props.className ?? '')}
    />
  );
}

export function ChatDictationButton({
  inputId,
  disabled,
}: {
  inputId: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="composer-mic"
      aria-label={t('语音输入')}
      title={t('语音输入')}
      disabled={disabled}
      onClick={(event) => {
        event.currentTarget.ownerDocument.getElementById(inputId)?.focus();
        toast({
          title: t('使用系统听写'),
          description: t('按 Win+H 开始语音输入，转写结果会进入输入框。'),
        });
      }}
    >
      <Icon name="mic" size={17} />
    </button>
  );
}

function navigateDockTabs(event: React.KeyboardEvent<HTMLDivElement>) {
  if (!menuOwnsKey(event) || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key))
    return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  if (!items.length) return;
  event.preventDefault();
  event.stopPropagation();
  const source = event.target instanceof Element ? event.target.closest('.dock-tab') : null;
  const current = items.findIndex((item) => source?.contains(item));
  const key =
    event.key === 'ArrowLeft' ? 'ArrowUp' : event.key === 'ArrowRight' ? 'ArrowDown' : event.key;
  const index = menuIndex(key, current, items.length);
  items[index]?.click();
  items[index]?.focus();
}

function focusDockOpener(element: HTMLElement | null, panel: HTMLElement | null) {
  const focused = document.activeElement;
  if (focused !== document.body && !panel?.contains(focused) && visibleElement(focused)) return;
  if (element !== document.body && visibleElement(element) && !element.matches(':disabled')) {
    element.focus();
  } else {
    [...document.querySelectorAll<HTMLTextAreaElement>('.chat-main textarea:enabled')]
      .find(visibleElement)
      ?.focus();
  }
}

function backFromDockLayer(panel: HTMLElement, target: EventTarget | null) {
  if (!(target instanceof Node) || (target !== document.body && !panel.contains(target)))
    return false;
  const back = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-dock-back]')).find(
    (button) => button.getClientRects().length > 0 && !button.closest('[inert]'),
  );
  if (!back) return false;
  back.focus({ preventScroll: true });
  back.click();
  return true;
}

export function DockPanel({
  title,
  onClose,
  children,
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onNewTab,
  conversation,
  onConversation,
  visible = true,
  alignWithTitlebar = false,
  flush = false,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  tabs?: Array<{ id: string; title: string; tooltip?: string; icon?: IconName }>;
  activeTabId?: string | null;
  onSelectTab?: (id: string) => void;
  onCloseTab?: (id: string) => void;
  onNewTab?: () => void;
  conversation?: { title: string; status: string };
  onConversation?: () => void;
  visible?: boolean;
  alignWithTitlebar?: boolean;
  /** File workbenches own their scroll container and need an edge-to-edge body. */
  flush?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const dockFocus = useRef<HTMLElement | null>(null);
  const id = useId();
  const resize = usePanelResize({
    panelRef: panel,
    getContainer: (element) => element.parentElement,
    storageKey: 'horae.dock-width.v5',
    edge: 'start',
    min: 520,
    max: 1200,
    defaultSize: 720,
    defaultFraction: 0.45,
    minRemaining: 400,
    overlaySize: 520,
    disabled: expanded || !visible,
    collapseAt: 480,
    onCollapse: () => onClose(),
  });
  const expansion = useRef(expanded);
  expansion.current = expanded;
  const sideFillsWorkspace = resize.overlay && activeTabId === 'sidechat' && !expanded;
  useEffect(() => {
    const toggle = () => {
      if (visible && !sideFillsWorkspace) setExpanded((value) => !value);
    };
    window.addEventListener('horae:toggle-side-expand', toggle);
    return () => window.removeEventListener('horae:toggle-side-expand', toggle);
  }, [visible, sideFillsWorkspace]);
  const close = useRef(onClose);
  close.current = onClose;
  const previous = useRef(document.activeElement as HTMLElement | null);
  const wasVisible = useRef(false);
  const returnFocus = () => focusDockOpener(previous.current, panel.current);
  useLayoutEffect(() => {
    if (visible && !wasVisible.current) {
      const active = document.activeElement as HTMLElement | null;
      if (active && !panel.current?.contains(active)) previous.current = active;
    }
    if (!visible && wasVisible.current) returnFocus();
    wasVisible.current = visible;
  }, [visible]);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!visible || !(resize.overlay || expanded) || !element) return;
    const focused = document.activeElement;
    if (
      focused &&
      !element.contains(focused) &&
      focused.closest('.chat-main, .topbar, .main-surface') &&
      !focused.checkVisibility({ visibilityProperty: true })
    ) {
      const next =
        element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
        element.querySelector<HTMLElement>('.dock-panel-actions button');
      next?.focus({ preventScroll: true });
    }
  }, [resize.overlay, expanded, visible]);
  const scrollPositions = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const element = panel.current;
    const workspace = element?.closest<HTMLElement>('.workspace');
    if (!element || !workspace || !alignWithTitlebar || !visible) return;
    const update = () => {
      workspace.style.setProperty('--workbench-width', `${element.offsetWidth}px`);
      workspace.dataset.workbench = expanded || resize.overlay ? 'full' : 'split';
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    update();
    return () => {
      observer.disconnect();
      delete workspace.dataset.workbench;
      workspace.style.removeProperty('--workbench-width');
    };
  }, [alignWithTitlebar, visible, expanded, resize.overlay]);
  useActiveTab(panel, dockFocus, visible, activeTabId, tabs?.length);
  useLayoutEffect(() => {
    const body = panel.current?.querySelector<HTMLElement>('.dock-panel-body');
    if (!body || !activeTabId) return;
    body.scrollTop = scrollPositions.current.get(activeTabId) ?? 0;
    const record = () => scrollPositions.current.set(activeTabId, body.scrollTop);
    body.addEventListener('scroll', record);
    return () => {
      record();
      body.removeEventListener('scroll', record);
    };
  }, [activeTabId]);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!expanded || !visible || !element) return;
    const composer = element.parentElement?.querySelector<HTMLElement>('.chat-composer-dock');
    if (!composer) return;
    const resize = () =>
      element.style.setProperty('--dock-composer-height', `${composer.offsetHeight}px`);
    const observer = new ResizeObserver(resize);
    observer.observe(composer);
    resize();
    return () => observer.disconnect();
  }, [expanded, visible]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (!panelOwnsEscape(event) || !panel.current?.getClientRects().length) return;
      event.preventDefault();
      event.stopPropagation();
      if (backFromDockLayer(panel.current, event.target)) return;
      if (expansion.current) setExpanded(false);
      else close.current();
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', escape);
      returnFocus();
    };
  }, []);
  return (
    <aside
      ref={panel}
      onFocusCapture={(event) => {
        dockFocus.current = event.target;
      }}
      className={
        'dock-panel' +
        (alignWithTitlebar ? ' dock-titlebar-aligned' : '') +
        (flush ? ' dock-panel-flush' : '') +
        (expanded && visible ? ' dock-panel-expanded' : resize.overlay ? ' dock-panel-overlay' : '')
      }
      aria-label={title}
      data-active-tab={activeTabId ?? undefined}
      style={{ ...resize.style, ...(!visible ? { display: 'none' } : {}) }}
      inert={!visible}
    >
      <PanelResizeHandle resize={resize} label={t('调整工作面板宽度')} />
      <header className="dock-panel-header">
        <div className="dock-tab-strip">
          {expanded && conversation && (
            <button
              type="button"
              className="dock-conversation-tab"
              aria-label={t('返回工作对话')}
              title={`${conversation.title} · ${conversation.status}`}
              onClick={() => {
                setExpanded(false);
                onConversation?.();
              }}
            >
              <Icon name="message" size={15} />
              <span>{conversation.title}</span>
            </button>
          )}
          <div
            className="dock-tabs"
            role="tablist"
            aria-label={t('工作区标签')}
            style={{ width: `min(100%, ${(tabs ?? [{ id: 'content', title }]).length * 250}px)` }}
            onKeyDown={navigateDockTabs}
          >
            {(tabs ?? [{ id: 'content', title }]).map((tab, index) => {
              const current = !tabs || activeTabId === tab.id;
              const ordinal = blankTabNumber(tab, index, tabs?.length ?? 1);
              const hint = ordinal
                ? t('第 {index} 个标签，共 {count} 个', {
                    index: ordinal,
                    count: tabs?.length ?? 1,
                  })
                : undefined;
              return (
                <div className={'dock-tab' + (current ? ' is-active' : '')} key={tab.id}>
                  <button
                    type="button"
                    role="tab"
                    aria-label={tab.title}
                    aria-description={hint}
                    id={`${id}-tab-${tab.id}`}
                    aria-controls={`${id}-content`}
                    aria-selected={current}
                    tabIndex={current ? 0 : -1}
                    title={hint ? tab.title + ' · ' + hint : (tab.tooltip ?? tab.title)}
                    onClick={() => onSelectTab?.(tab.id)}
                  >
                    {ordinal ? (
                      <small className="dock-tab-number" aria-hidden="true">
                        {ordinal}
                      </small>
                    ) : (
                      <Icon
                        name={tab.icon ?? (tab.id === 'launcher' ? 'plus' : 'file')}
                        size={15}
                      />
                    )}
                    <span>{tab.title}</span>
                  </button>
                  <button
                    type="button"
                    className="dock-tab-close"
                    tabIndex={current ? 0 : -1}
                    aria-label={t('关闭标签 {name}', { name: tab.title })}
                    aria-description={hint}
                    title={t('关闭标签 {name}', {
                      name: hint ? tab.title + ' · ' + hint : tab.title,
                    })}
                    onClick={() => {
                      if (onCloseTab) onCloseTab(tab.id);
                      else onClose();
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
          {onNewTab && (
            <button
              type="button"
              className="icon-button dock-new-tab"
              aria-label={t('新建工作区标签')}
              title={t('新建标签页 · Ctrl+Shift+B')}
              onClick={onNewTab}
            >
              <Icon name="plus" size={18} />
            </button>
          )}
        </div>
        <div className="dock-panel-actions">
          {visible && tabs && tabs.length >= 3 && onSelectTab && (
            <WorkspaceTabPicker
              label={t('切换工作区标签')}
              tabs={tabs}
              activeId={activeTabId ?? null}
              onSelect={onSelectTab}
            />
          )}
          {!sideFillsWorkspace && (
            <button
              type="button"
              className="icon-button dock-expand-button"
              aria-label={expanded ? t('还原工作面板') : t('展开工作面板')}
              title={(expanded ? t('还原工作面板') : t('展开工作面板')) + ' · Ctrl+Shift+F'}
              aria-pressed={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              <Icon name={expanded ? 'restore' : 'maximize'} size={16} />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label={t('关闭工作面板')}
            title={t('关闭工作面板 · Esc')}
            onClick={onClose}
          >
            <Icon name="panel-right" size={16} />
          </button>
        </div>
      </header>
      <div
        className="dock-panel-body"
        id={`${id}-content`}
        role="tabpanel"
        aria-labelledby={`${id}-tab-${activeTabId ?? 'content'}`}
        tabIndex={-1}
      >
        {children}
      </div>
    </aside>
  );
}
function useActiveTab(
  panel: React.RefObject<HTMLElement | null>,
  dockFocus: React.RefObject<HTMLElement | null>,
  visible: boolean,
  activeTabId: string | null | undefined,
  tabCount: number | undefined,
) {
  useLayoutEffect(() => {
    const active = panel.current?.querySelector<HTMLElement>('.dock-tab.is-active');
    const strip = active?.closest<HTMLElement>('.dock-tabs');
    if (!visible || !active || !strip) return;
    const previousFocus = dockFocus.current;
    if (
      previousFocus &&
      !previousFocus.getClientRects().length &&
      (document.activeElement === document.body || document.activeElement === previousFocus)
    ) {
      active.querySelector<HTMLElement>('[role="tab"]')?.focus({ preventScroll: true });
    }
    const align = () => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      // Let Chromium convert CSS zoom once. Keep the transcript and page scroll untouched.
      const nearest = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
      active.scrollIntoView(nearest);
    };
    const observer = new ResizeObserver(align);
    observer.observe(strip);
    observer.observe(active);
    align();
    return () => observer.disconnect();
  }, [activeTabId, tabCount, visible]);
}
