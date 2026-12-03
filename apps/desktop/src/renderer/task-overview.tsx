import { createPortal } from 'react-dom';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './icons.js';
import { navigateMenu } from './ui/menu-navigation.js';
import {
  describeWorkspaceTabs,
  workspaceTabId,
  type WorkspaceTab,
} from './workspace-presentation.js';
import './task-overview.css';

export type TaskPanel =
  'context' | 'files' | 'run' | 'evidence' | 'models' | 'agents' | 'reasoning' | 'learning';

export function TaskOverview({
  host,
  summaryOpen,
  onSummary,
  onWorkspace,
  workspaceOpen,
  openedTabs,
  selected,
  onSelect,
}: {
  host?: HTMLElement | null | undefined;
  summaryOpen: boolean;
  onSummary: () => void;
  onWorkspace: () => void;
  workspaceOpen: boolean;
  openedTabs: WorkspaceTab[];
  selected: WorkspaceTab | null;
  onSelect: (tab: WorkspaceTab) => void;
}) {
  const [open, setOpen] = useState(false);
  const origin = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const canPick = !workspaceOpen && openedTabs.length > 1;
  const showing = open && canPick;
  const label = workspaceOpen ? '收起工作面板' : '打开工作面板';
  useLayoutEffect(() => {
    if (showing) menu.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [showing]);
  useEffect(() => {
    if (!canPick) setOpen(false);
    if (!showing) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !origin.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [showing, canPick]);
  const dismiss = () => {
    setOpen(false);
    origin.current?.focus();
  };
  const tools = (
    <div
      className={'task-header-controls' + (!host ? ' task-header-local' : '')}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        className="icon-button"
        aria-label="切换摘要面板"
        title="切换摘要面板固定状态"
        aria-pressed={summaryOpen}
        onClick={onSummary}
      >
        <Icon name="sliders" size={18} />
      </button>
      <button
        type="button"
        className="icon-button"
        ref={origin}
        aria-label={label}
        title={canPick ? '已打开的标签页' : label}
        aria-haspopup={canPick ? 'menu' : undefined}
        aria-expanded={canPick ? showing : workspaceOpen}
        aria-controls={showing ? id : undefined}
        onClick={() => (canPick ? setOpen(!open) : onWorkspace())}
        onKeyDown={(event) => {
          if (canPick && event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Icon name="panel" size={18} />
      </button>
      {showing && (
        <div
          ref={menu}
          id={id}
          role="menu"
          aria-label="已打开的标签页"
          data-task-overview-open
          className="task-overview-popover workspace-tab-picker"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              dismiss();
            } else if (event.key === 'Tab') {
              dismiss();
            } else navigateMenu(event);
          }}
        >
          <h2>已打开的标签页</h2>
          {describeWorkspaceTabs(openedTabs).map((item, index) => (
            <button
              key={item.id}
              type="button"
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={!!selected && item.id === workspaceTabId(selected)}
              className="task-overview-row"
              title={item.tooltip ?? item.title}
              onClick={() => {
                dismiss();
                onSelect(item.tab);
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLElement>(
                      '.dock-panel:not([inert]) [role="tab"][aria-selected="true"]',
                    )
                    ?.focus({ preventScroll: true }),
                );
              }}
            >
              <Icon name={item.icon} size={16} />
              <span>{item.title}</span>
              {typeof item.tab === 'object' && 'pageId' in item.tab && !item.tab.url && (
                <small>{index + 1}</small>
              )}
              <span className="workspace-tab-check" aria-hidden="true">
                {item.tab === selected ? '✓' : ''}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
  return host === null ? null : host ? createPortal(tools, host) : tools;
}
