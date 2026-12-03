import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ScheduledFailure,
  ScheduledTaskView,
} from '../../../../../../packages/contracts/src/scheduled-task.js';
import { PanelReadOwner } from '../../panel-read-owner.js';
import { messageOf } from './scheduled-presentation.js';

interface LedgerPage {
  tasks: ScheduledTaskView[];
  failures: ScheduledFailure[];
  recoveryIssues: number;
}

export function useScheduledLedger(trash: boolean) {
  const [taskPage, setTaskPage] = useState<{ trash: boolean; tasks: ScheduledTaskView[] } | null>(
    null,
  );
  const [failures, setFailures] = useState<ScheduledFailure[]>([]);
  const [error, setError] = useState('');
  const owner = useRef<PanelReadOwner<LedgerPage> | null>(null);
  const mounted = useRef(false),
    selected = useRef(trash);
  selected.current = trash;
  useEffect(() => {
    const reads = new PanelReadOwner<LedgerPage>();
    owner.current = reads;
    mounted.current = true;
    return () => {
      mounted.current = false;
      reads.dispose();
    };
  }, []);
  const isCurrent = () => mounted.current && selected.current === trash;
  const load = useCallback(() => {
    if (selected.current !== trash) return Promise.resolve();
    return (
      owner.current?.select(
        String(trash),
        async () => {
          const [page, alerts] = await Promise.all([
            window.horae.scheduledTasks({ includeDeleted: trash, limit: 200 }),
            window.horae.scheduledFailures({ includeAcked: false, limit: 200 }),
          ]);
          return {
            tasks: trash ? page.items.filter((task) => task.state === 'DELETED') : page.items,
            failures: alerts.items,
            recoveryIssues: alerts.recoveryIssueCount,
          };
        },
        (page) => {
          setTaskPage({ trash, tasks: page.tasks });
          setFailures(page.failures);
          setError(
            page.recoveryIssues > 0
              ? `有 ${page.recoveryIssues} 条定时任务记录无法恢复，已保留原件并暂停相关执行。`
              : '',
          );
        },
        (failure) => setError(messageOf(failure)),
      ) ?? Promise.resolve()
    );
  }, [trash]);
  useEffect(() => {
    void load();
    const unsubscribe = window.horae.onChange(() => void load()),
      timer = setInterval(() => void load(), 5_000);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [load]);
  const tasks = taskPage?.trash === trash ? taskPage.tasks : null;
  return { tasks, failures, error, setError, load, isCurrent };
}
