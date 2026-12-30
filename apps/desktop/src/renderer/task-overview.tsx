import { createPortal } from 'react-dom';
import { WorkspaceTabPicker } from './features/chat/workspace-tab-picker.js';
import { Icon } from './icons.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import { RunIndicator } from './workspace-run-indicator.js';
import { TaskModeButton } from './task-mode.js';
import {
  describeWorkspaceTabs,
  workspaceTabId,
  type WorkspaceTab,
} from './workspace-presentation.js';
import { t } from './i18n.js';
import './task-overview.css';

export type TaskPanel =
  'context' | 'files' | 'run' | 'evidence' | 'models' | 'agents' | 'reasoning' | 'learning';

export function TaskOverview({
  task,
  awaitingApproval,
  host,
  summaryOpen,
  onSummary,
  onWorkspace,
  workspaceOpen,
  openedTabs,
  selected,
  onSelect,
  onMode,
}: {
  task: UserTaskView;
  awaitingApproval: boolean;
  host?: HTMLElement | null | undefined;
  summaryOpen: boolean;
  onSummary: () => void;
  onWorkspace: () => void;
  workspaceOpen: boolean;
  openedTabs: WorkspaceTab[];
  selected: WorkspaceTab | null;
  onSelect: (tab: WorkspaceTab) => void;
  onMode: () => void;
}) {
  const canPick = !workspaceOpen && openedTabs.length > 1;
  const label = t(workspaceOpen ? '收起工作面板' : '打开工作面板');
  const showTool = (tab: WorkspaceTab) => {
    onSelect(tab);
    requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (
        focused &&
        focused !== document.body &&
        !focused.closest('.work-inspector') &&
        focused.checkVisibility({ visibilityProperty: true })
      )
        return;
      document
        .querySelector<HTMLElement>('.dock-panel:not([inert]) [role="tab"][aria-selected="true"]')
        ?.focus({ preventScroll: true });
    });
  };
  const tools = (
    <div className={'task-header-controls' + (!host ? ' task-header-local' : '')}>
      <TaskModeButton mode={task.view.task.mode} onOpen={onMode} />
      <RunIndicator task={task} awaitingApproval={awaitingApproval} onOpen={showTool} />
      <button
        type="button"
        className="icon-button"
        aria-label={t('切换摘要面板')}
        aria-controls={summaryOpen ? 'workspace-summary' : undefined}
        title={t(summaryOpen ? '收起任务摘要' : '任务摘要')}
        aria-pressed={summaryOpen}
        onClick={onSummary}
      >
        <Icon name="pin" size={17} />
      </button>
      <WorkspaceTabPicker
        label={label}
        tabs={canPick ? describeWorkspaceTabs(openedTabs) : []}
        onToggle={onWorkspace}
        expanded={workspaceOpen}
        activeId={selected ? workspaceTabId(selected) : null}
        onSelect={(id) => {
          const tab = openedTabs.find((item) => workspaceTabId(item) === id);
          if (tab) onSelect(tab);
        }}
      />
    </div>
  );
  return host === null ? null : host ? createPortal(tools, host) : tools;
}
