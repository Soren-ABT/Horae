import { t } from '../../i18n.js';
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
    opened.length && t('{count} 已开启', { count: opened.length }),
    completed.length && t('{count} 完成', { count: completed.length }),
    stopped.length && t('{count} 已终止', { count: stopped.length }),
  ]
    .filter(Boolean)
    .join(' · ');
  const agentSummary = errors.length
    ? t('部分状态读取失败')
    : !complete
      ? t('正在读取…')
      : counts || t('没有已开启的子代理');
  const sources = sourceItems(task);
  const planLabel = cluster?.plan
    ? cluster.plan.strategy === 'ULTRA'
      ? t('Ultra 计划')
      : t('协作计划')
    : t('单执行者计划');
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
