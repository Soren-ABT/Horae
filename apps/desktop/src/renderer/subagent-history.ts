import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import type { UserSubagentView } from '../../../../packages/contracts/src/subagent.js';
import { PanelReadOwner } from './panel-read-owner.js';

export const delegateStatus: Record<UserSubagentView['state'], string> = {
  RUNNING: '执行中',
  SUCCEEDED: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
  ORPHANED: '已中断',
  UNKNOWN: '结果待确认',
};

export function useSubagentList(taskId: string, enabled: boolean, retry = 0) {
  const [snapshot, setSnapshot] = useState<{
    taskId: string;
    records: UserSubagentView[] | null;
    error: string;
  } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const reads = new PanelReadOwner<UserSubagentView[]>();
    const refresh = () =>
      void reads.select(
        taskId,
        () => window.horae.listUserSubagents({ taskId }),
        (rows) =>
          setSnapshot({
            taskId,
            records: rows.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)),
            error: '',
          }),
        (error) =>
          setSnapshot({
            taskId,
            records: null,
            error: error instanceof Error ? error.message : t('无法读取委派记录。'),
          }),
      );
    const unsubscribe = window.horae.onChange(refresh);
    refresh();
    return () => {
      unsubscribe();
      reads.dispose();
    };
  }, [taskId, enabled, retry]);
  return snapshot?.taskId === taskId ? snapshot : { records: null, error: '' };
}
