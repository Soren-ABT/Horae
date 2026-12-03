import { useSideAgents } from './use-side-agents.js';
import { useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { type SideTab } from './side-panel-types.js';
import { sourceItems } from './side-sources.js';
export type SideSummaryCardProps = {
  task: UserTaskView;
  onOpen: (tab: SideTab) => void;
  onHide: () => void;
  onAddSource: () => void;
  onSource: (id: string | null) => void;
  expanded: boolean;
};
export function useSideSummaryCardController({
  task,
  onOpen,
  onHide,
  onAddSource,
  onSource,
  expanded,
}: SideSummaryCardProps) {
  const [agentsOpen, setAgentsOpen] = useState(true);
  const [sourcesOpen, setSourcesOpen] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const { cluster, entries, complete, errors } = useSideAgents(task, expanded, refreshKey);
  const opened = entries.filter((entry) => entry.group === 'opened');
  const completed = entries.filter((entry) => entry.group === 'completed');
  const stopped = entries.filter((entry) => entry.group === 'stopped');
  const counts = [
    opened.length && `${opened.length} 已开启`,
    completed.length && `${completed.length} 完成`,
    stopped.length && `${stopped.length} 已终止`,
  ]
    .filter(Boolean)
    .join(' · ');
  const agentSummary = errors.length
    ? '部分状态读取失败'
    : !complete
      ? '正在读取…'
      : counts || '没有已开启的子代理';
  const sources = sourceItems(task);
  const planLabel = cluster?.plan
    ? cluster.plan.strategy === 'ULTRA'
      ? 'Ultra 计划'
      : '协作计划'
    : '单执行者计划';
  return {
    task,
    onOpen,
    onHide,
    onAddSource,
    onSource,
    expanded,
    agentsOpen,
    setAgentsOpen,
    sourcesOpen,
    setSourcesOpen,
    setRefreshKey,
    cluster,
    agents: [...opened, ...completed, ...stopped].slice(0, 3),
    agentSummary,
    sources,
    planLabel,
  };
}
