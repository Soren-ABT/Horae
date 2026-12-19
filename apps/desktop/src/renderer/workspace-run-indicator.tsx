import type { UserRunRecord, UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { Icon } from './icons.js';
import { AgentMark } from './features/chat/agent-mark.js';
import { useSideAgents } from './features/chat/use-side-agents.js';
import { sourceItems } from './features/chat/side-sources.js';
import { usePopupMenu } from './ui/popup-menu.js';
import type { WorkspaceToolTab } from './workspace-presentation.js';
import { statusLabels } from './presentation.js';
import { stopReasons, toolIcons } from './workspace-presentation.js';

type RunState = Pick<UserRunRecord, 'state' | 'reason' | 'stepsAllocated' | 'maxSteps'>;

/** These counts describe the run allowance, not a completion percentage. */
export function describeRun(
  status: UserTaskView['view']['task']['status'],
  run: RunState | null,
  awaitingApproval: boolean,
) {
  if (status === 'CANCELLED') return { label: '已取消', tone: 'muted' };
  if (status === 'ACCEPTED') return { label: '已验收', tone: 'success' };
  if (awaitingApproval) return { label: '待批准', tone: 'attention' };
  if (run?.state === 'PAUSING') return { label: '正在暂停', tone: 'active' };
  if (run?.state === 'ACTIVE') return { label: '运行中', tone: 'active' };
  if (run?.state === 'PAUSED') return { label: '已暂停', tone: 'attention' };
  if (status === 'BLOCKED' || status === 'BUDGET_EXHAUSTED')
    return { label: statusLabels[status] ?? '运行记录', tone: 'attention' };
  if (run?.reason === 'DELIVERED') return { label: '已回复', tone: 'success' };
  if (run?.reason === 'NEEDS_INPUT') return { label: '等待补充', tone: 'attention' };
  if (status === 'VERIFYING') return { label: '待验收', tone: 'attention' };
  if (run?.state === 'STOPPED') return { label: '已停止', tone: 'muted' };
  if (status === 'READY') return { label: '就绪', tone: 'muted' };
  return { label: statusLabels[status] ?? '运行记录', tone: 'muted' };
}

type OpenPanel = (tab: WorkspaceToolTab) => void;

export function RunIndicator({
  task,
  awaitingApproval,
  onOpen,
}: {
  task: UserTaskView;
  awaitingApproval: boolean;
  onOpen: OpenPanel;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [tools, setTools] = useState(false);
  const menu = usePopupMenu(open, () => {
    setOpen(false);
    setTools(false);
  });
  const list = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<'button' | '[data-tools]' | null>(null);
  useLayoutEffect(() => {
    if (open && pendingFocus.current)
      list.current?.querySelector<HTMLButtonElement>(pendingFocus.current)?.focus();
    pendingFocus.current = null;
  }, [open, tools]);
  const { label, tone } = describeRun(task.view.task.status, task.run, awaitingApproval);
  const changeLevel = (next: boolean) => {
    pendingFocus.current = next ? 'button' : '[data-tools]';
    setTools(next);
  };
  const select: OpenPanel = (tab) => {
    menu.dismiss();
    onOpen(tab);
  };
  return (
    <div className="work-inspector" ref={menu.root}>
      <button
        ref={menu.trigger}
        type="button"
        className="icon-button workspace-run-indicator"
        data-tone={tone}
        aria-label={t('工作信息')}
        aria-description={t(label)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={t('工作信息') + ' · ' + t(label)}
        onClick={() => (open ? menu.dismiss() : setOpen(true))}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            pendingFocus.current = event.key === 'ArrowUp' ? '[data-tools]' : 'button';
            setOpen(true);
          }
        }}
      >
        <Icon name="overview" size={18} />
        <span aria-hidden="true">{t(label)}</span>
      </button>
      {open && (
        <div
          ref={list}
          id={id}
          role="menu"
          aria-label={t(tools ? '常用工具' : '工作信息')}
          data-task-overview-open
          className="task-overview-popover work-inspector-menu"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Tab') return menu.dismiss();
            if (tools && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
              event.preventDefault();
              event.stopPropagation();
              changeLevel(false);
            } else menu.onMenuKeyDown(event);
          }}
        >
          {tools ? (
            <InspectorTools select={select} onBack={() => changeLevel(false)} />
          ) : (
            <>
              <InspectorProgress task={task} label={t(label)} tone={tone} select={select} />
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-tools
                onClick={() => changeLevel(true)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    event.stopPropagation();
                    changeLevel(true);
                  }
                }}
              >
                <Icon name="work-tools" size={16} />
                <span>{t('常用工具')}</span>
                <Icon name="chevron" size={14} />
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function InspectorProgress({
  task,
  label,
  tone,
  select,
}: {
  task: UserTaskView;
  label: string;
  tone: string;
  select: OpenPanel;
}) {
  const { run, workspace } = task;
  const { entries, cluster, errors } = useSideAgents(task, true, 0);
  const active = entries.filter(
    (entry) => (entry.kind === 'delegate' ? entry.record : entry.scope).state === 'RUNNING',
  );
  const agents = active.length ? active : entries;
  const completed = entries.filter((entry) => entry.group === 'completed').length;
  const agentInfo = errors.length
    ? t('部分状态读取失败')
    : active.length
      ? t('{count} 个运行中', { count: active.length })
      : t('{count} 个，{done} 个已完成', { count: entries.length, done: completed });
  const context = task.runtime?.contextManagement;
  const sources = sourceItems(task).filter((item) => item.active);
  const contextInfo = context?.active
    ? t('正在整理上下文')
    : context?.calls
      ? t('整理了 {count} 次', { count: context.calls })
      : sources.length
        ? t('{count} 项来源', { count: sources.length })
        : null;
  const steps = run
    ? t('本次已分配 {used} / {limit} 轮', { used: run.stepsAllocated, limit: run.maxSteps })
    : '';
  const reason = run?.state === 'STOPPED' && run.reason && stopReasons[run.reason];
  const project = task.projectSnapshot?.label || workspace?.roots?.[0]?.alias;
  return (
    <>
      <section role="group" aria-label={t('运行进度')}>
        <h2>{t('运行进度')}</h2>
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          onClick={() => select('run')}
          title={[t('查看运行记录'), steps, reason && t(reason)].filter(Boolean).join(' · ')}
          data-tone={tone}
        >
          <Icon
            name={tone === 'success' ? 'check' : tone === 'attention' ? 'alert' : 'activity'}
            size={16}
          />
          <span>{label}</span>
          {run && (
            <small>
              {t('{used} / {limit} 轮', { used: run.stepsAllocated, limit: run.maxSteps })}
            </small>
          )}
        </button>
        {!!cluster?.plan && (
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => select('plan')}>
            <Icon name={toolIcons.plan} size={16} />
            <span>{t(cluster.plan.strategy === 'ULTRA' ? 'Ultra 计划' : '协作计划')}</span>
          </button>
        )}
      </section>
      {!!workspace?.sequence && (
        <section role="group" aria-label={t('更改')}>
          <h2>{t('更改')}</h2>
          <button
            type="button"
            tabIndex={-1}
            role="menuitem"
            title={project}
            onClick={() => select('changes')}
          >
            <Icon name="branch" size={16} />
            <span>{project || t('工作区')}</span>
            <small>{t('版本 {version}', { version: workspace.sequence })}</small>
          </button>
        </section>
      )}
      {(!!entries.length || !!errors.length) && (
        <section role="group" aria-label={t('子智能体')}>
          <h2>{t('子智能体')}</h2>
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => select('subagents')}>
            <span className="inspector-agents">
              {agents.slice(0, 3).map((agent) => (
                <AgentMark key={agent.key} seed={agent.seed} size={18} />
              ))}
              {!agents.length && <Icon name="alert" size={16} />}
            </span>
            <span>{agentInfo}</span>
          </button>
        </section>
      )}
      {contextInfo && (
        <section role="group" aria-label={t('上下文')}>
          <h2>{t('上下文')}</h2>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            onClick={() => select(context?.active || context?.calls ? 'run' : 'sources')}
          >
            <Icon name="context" size={16} />
            <span>{contextInfo}</span>
            {!!context?.readBytes && <small>{Math.ceil(context.readBytes / 1024)} KiB</small>}
          </button>
        </section>
      )}
    </>
  );
}

const shortcuts: [WorkspaceToolTab, string, string?][] = [
  ['explorer', '文件', 'Ctrl+P'],
  ['terminal', '终端', 'Ctrl+`'],
  ['sidechat', '侧边聊天', 'Ctrl+Alt+S'],
  ['context', '上下文与权限'],
  ['launcher', '新标签页', 'Ctrl+Shift+B'],
];

function InspectorTools({ select, onBack }: { select: OpenPanel; onBack: () => void }) {
  return (
    <>
      <button type="button" role="menuitem" tabIndex={-1} onClick={onBack}>
        <Icon name="arrow-left" size={16} />
        <span>{t('返回工作信息')}</span>
      </button>
      <section role="group" aria-label={t('常用工具')}>
        {shortcuts.map(([tab, name, shortcut]) => (
          <button type="button" role="menuitem" tabIndex={-1} key={tab} onClick={() => select(tab)}>
            <Icon name={toolIcons[tab]} size={16} />
            <span>{t(name)}</span>
            {shortcut && <small>{shortcut}</small>}
          </button>
        ))}
      </section>
    </>
  );
}
