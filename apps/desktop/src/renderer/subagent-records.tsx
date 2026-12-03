import { useEffect, useState } from 'react';
import type { SubagentRecord } from '../../../../packages/contracts/src/subagent.js';
import type { TaskView } from '../../../../packages/contracts/src/task-view.js';
import { PanelReadOwner } from './panel-read-owner.js';
import { budgetAmount, displayDate } from './presentation.js';
import { delegateStatus, useSubagentList } from './subagent-history.js';

function useSubagentHistory(taskId: string, open: boolean, selected: string | null) {
  const { records, error: listError } = useSubagentList(taskId, open);
  const [record, setRecord] = useState<SubagentRecord | null>(null);
  const [detailError, setDetailError] = useState('');
  useEffect(() => {
    if (!open || !selected) return;
    const owner = new PanelReadOwner<SubagentRecord>();
    const refresh = () =>
      void owner.select(
        selected,
        () => window.horae.getUserSubagent({ taskId, subagentId: selected }),
        (row) => {
          setRecord(row);
          setDetailError('');
        },
        (error) => setDetailError(error instanceof Error ? error.message : '无法读取这次委派。'),
      );
    const unsubscribe = window.horae.onChange(refresh);
    setDetailError('');
    refresh();
    return () => {
      unsubscribe();
      owner.dispose();
    };
  }, [open, taskId, selected]);
  return { records, record: record?.id === selected ? record : null, listError, detailError };
}

export function SubagentRecords({
  view,
  onArtifact,
}: {
  view: TaskView;
  onArtifact: (hash: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const { records, record, listError, detailError } = useSubagentHistory(
    view.task.id,
    open,
    selected,
  );
  return (
    <details className="panel-section" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>子代理委派{records?.length ? ` ${records.length}` : ''}</summary>
      {listError && <p role="alert">{listError}</p>}
      {open && !records && !listError && <p role="status">正在读取委派记录…</p>}
      {records?.length === 0 && <p>还没有子代理委派。</p>}
      {records?.map((item) => (
        <article className="inbox-record" key={item.id}>
          <button
            className="text-button"
            type="button"
            aria-expanded={selected === item.id}
            onClick={() => setSelected((current) => (current === item.id ? null : item.id))}
          >
            查看委派详情 · {displayDate(item.createdAt)}
          </button>
          <p>
            {delegateStatus[item.state]} · 分配 {budgetAmount(view, item.budgetLimit)}
          </p>
          {selected === item.id && (
            <>
              {detailError && <p role="alert">{detailError}</p>}
              {!record && !detailError && <p role="status">正在读取委派详情…</p>}
              {record && (
                <>
                  <p>
                    最多 {record.maxSteps} 轮 · 截止 {displayDate(record.deadline)}
                  </p>
                  {record.settledAt && <p>结束于 {displayDate(record.settledAt)}</p>}
                  {record.reason && <p>{record.reason}</p>}
                  <small>{record.id}</small>
                  {record.resultArtifactHash && (
                    <button
                      className="text-button"
                      type="button"
                      onClick={() => onArtifact(record.resultArtifactHash!)}
                    >
                      查看委派结果
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </article>
      ))}
    </details>
  );
}
