import { t } from '../../i18n.js';
import type { DesktopSnapshot } from '../../../shared/types.js';
import { statusLabels } from '../../presentation.js';
import { SettingsPage, SettingsSection } from '../../ui/index.js';
import './metrics.css';

function countCalls(
  operations: { capability: string; status: string }[],
  statuses: string[],
): number {
  return operations.filter(
    (operation) => operation.capability === 'model.generate' && statuses.includes(operation.status),
  ).length;
}

export function UsageSettings({ snapshot }: { snapshot: DesktopSnapshot | null }) {
  if (!snapshot)
    return (
      <SettingsPage title={t('使用情况')}>
        <p role="status">{t('正在读取任务记录…')}</p>
      </SettingsPage>
    );
  const rows = snapshot.tasks.map(({ task, operations }) => ({
    task,
    completed: countCalls(operations, ['SUCCEEDED', 'FAILED']),
    pending: countCalls(operations, ['DISPATCHED', 'UNKNOWN']),
  }));
  const completed = rows.reduce((sum, row) => sum + row.completed, 0);
  const pending = rows.reduce((sum, row) => sum + row.pending, 0);
  const running = rows.filter(({ task }) => task.status === 'RUNNING').length;
  const finished = rows.filter(({ task }) => task.status === 'ACCEPTED').length;
  return (
    <SettingsPage
      className="st-usage"
      title={t('使用情况')}
      description={t('统计当前工作区的任务和模型调用。')}
    >
      <dl className="st-usage-summary" aria-label={t('概览')}>
        <div>
          <dt>{t('任务总数')}</dt>
          <dd>{rows.length}</dd>
          <dd>
            {t('运行中')} {running} {t('· 已完成')} {finished}
          </dd>
        </div>
        <div>
          <dt>{t('已结束调用')}</dt>
          <dd>{completed}</dd>
          <dd>{t('包括成功和失败的调用')}</dd>
        </div>
        <div>
          <dt>{t('待确认调用')}</dt>
          <dd>{pending}</dd>
          <dd>{t('等待结果或状态未知')}</dd>
        </div>
      </dl>
      <SettingsSection title={t('按任务查看')}>
        {rows.length === 0 ? (
          <p className="st-section-desc">{t('开始第一个任务后，这里会显示调用记录。')}</p>
        ) : (
          <table className="st-table" aria-label={t('按任务统计模型调用')}>
            <thead>
              <tr>
                <th scope="col">{t('任务')}</th>
                <th scope="col">{t('状态')}</th>
                <th scope="col">{t('已结束')}</th>
                <th scope="col">{t('待确认')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ task, completed, pending }) => (
                <tr key={task.id}>
                  <th scope="row">{task.title}</th>
                  <td>{t(statusLabels[task.status] ?? task.status)}</td>
                  <td>{completed}</td>
                  <td>{pending}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SettingsSection>
    </SettingsPage>
  );
}
