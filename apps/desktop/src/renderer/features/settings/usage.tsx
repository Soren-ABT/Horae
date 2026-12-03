import type { DesktopSnapshot } from '../../../shared/types.js';
import { statusLabels } from '../../presentation.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';

function countCalls(
  operations: { capability: string; status: string }[],
  statuses: string[],
): number {
  return operations.filter(
    (operation) => operation.capability === 'model.generate' && statuses.includes(operation.status),
  ).length;
}

export function UsageSettings({ snapshot }: { snapshot: DesktopSnapshot | null }) {
  const tasks = snapshot?.tasks ?? [];
  const running = tasks.filter((view) => view.task.status === 'RUNNING').length;
  const finished = tasks.filter((view) => view.task.status === 'ACCEPTED').length;
  const completedCalls = tasks.reduce(
    (total, view) => total + countCalls(view.operations, ['SUCCEEDED', 'FAILED']),
    0,
  );
  const pendingCalls = tasks.reduce(
    (total, view) => total + countCalls(view.operations, ['DISPATCHED', 'UNKNOWN']),
    0,
  );
  return (
    <SettingsPage title="使用情况" description="本机任务与模型调用的统计，全部来自当前工作区快照。">
      <SettingsSection title="概览">
        <SettingsCard>
          <SettingsRow
            label="任务总数"
            description="当前工作区已保存的任务。"
            control={<span className="st-value">{tasks.length}</span>}
          />
          <SettingsRow label="运行中" control={<span className="st-value">{running}</span>} />
          <SettingsRow
            label="已完成"
            description="被接受或正常结束的任务。"
            control={<span className="st-value">{finished}</span>}
          />
          <SettingsRow
            label="模型调用"
            description="已完成的生成调用 / 仍在等待结果。"
            control={<span className="st-value">{completedCalls + ' / ' + pendingCalls}</span>}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="按任务">
        <SettingsCard>
          {tasks.length === 0 ? (
            <SettingsRow
              label="还没有任务记录"
              description="发起第一个任务后，这里会显示调用统计。"
              control={null}
            />
          ) : (
            <table className="st-table">
              <thead>
                <tr>
                  <th>任务</th>
                  <th>状态</th>
                  <th>已完成调用</th>
                  <th>待确认调用</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((view) => (
                  <tr key={view.task.id}>
                    <td>{view.task.title}</td>
                    <td>{statusLabels[view.task.status] ?? view.task.status}</td>
                    <td>{countCalls(view.operations, ['SUCCEEDED', 'FAILED'])}</td>
                    <td>{countCalls(view.operations, ['DISPATCHED', 'UNKNOWN'])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
