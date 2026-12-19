import { t, locale } from '../../i18n.js';
import { useCallback, useEffect, useState } from 'react';
import type { StorageUsage } from '../../../../../../packages/contracts/src/storage.js';
import type { StorageBreakdown } from '../../../../../../packages/contracts/src/storage-breakdown.js';
import { toast } from '../../ui/toast.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';
import './metrics.css';

/** One colour per slice; the key set is closed by the contract. */
const COLORS: Record<string, string> = {
  chat: 'var(--accent)',
  subagent: '#45998d',
  archive: '#b58e58',
  worktree: '#8879b8',
  other: 'var(--text-muted)',
};

const LABELS: Record<string, string> = {
  chat: '聊天',
  subagent: '子智能体',
  archive: '已归档',
  worktree: '工作副本',
  other: '其他',
};

const KIND_LABELS: Record<string, string> = {
  task: '任务',
  'user-message': '消息',
  'user-tool-request': '工具请求',
  operation: '模型调用',
  'model-result': '模型结果',
  'context-snapshot': '上下文快照',
  'cluster-turn': '子智能体轮次',
  'reasoning-work-unit': '推理单元',
  'workspace-revision': '工作副本修订',
  'navigation-conversation': '会话组织',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return value.toFixed(value < 10 ? 1 : 0) + ' ' + units[index];
}

/**
 * Storage.
 *
 * Two numbers that used to be one are kept apart on purpose: the **record**
 * slices are an exact attribution (every row belongs to exactly one slice and
 * their sum *is* the total), while the artifact store and the directory on disk
 * are reported separately. Adding SQLite pages or a shared content-addressed blob
 * into a product slice would produce a number that looks precise and is not.
 */
function useStorageSummary() {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [breakdown, setBreakdown] = useState<StorageBreakdown | null>(null);
  const [measured, setMeasured] = useState(false);
  const [locationError, setLocationError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyMeasure, setBusyMeasure] = useState(false);

  const load = useCallback(async () => {
    try {
      setUsage(await window.horae.storageUsage());
      setLocationError(false);
    } catch (error) {
      setLocationError(true);
      toast({
        title: t('无法读取存储占用'),
        description: error instanceof Error ? error.message : t('未知错误'),
        tone: 'error',
      });
    }
  }, []);

  const measure = useCallback(async () => {
    setBusyMeasure(true);
    try {
      setBreakdown(await window.horae.getStorageBreakdown({}));
    } catch (error) {
      setBreakdown(null);
      toast({
        title: t('无法统计记录占用'),
        description: error instanceof Error ? error.message : t('未知错误'),
        tone: 'error',
      });
    } finally {
      setMeasured(true);
      setBusyMeasure(false);
    }
  }, []);

  useEffect(() => {
    void load();
    void measure();
  }, [load, measure]);

  return { usage, locationError, breakdown, measured, busy, setBusy, busyMeasure, load, measure };
}

function StorageDistribution({ breakdown }: { breakdown: StorageBreakdown }) {
  return (
    <div className="st-storage-body">
      <div className="st-storage-bar" role="img" aria-label={t('记录占用分布')}>
        {breakdown.segments.map((item) => (
          <span
            key={item.key}
            style={{
              width:
                breakdown.totalBytes > 0 ? (item.bytes / breakdown.totalBytes) * 100 + '%' : '0%',
              background: COLORS[item.key] ?? COLORS.other,
            }}
          />
        ))}
      </div>
      <dl className="st-storage-legend">
        {breakdown.segments.map((item) => (
          <div key={item.key}>
            <dt>
              <i style={{ background: COLORS[item.key] ?? COLORS.other }} aria-hidden="true" />
              {t(LABELS[item.key] ?? item.label)}
            </dt>
            <dd>
              {formatBytes(item.bytes)}
              <small>
                {' '}
                · {item.items} {t('条')}
              </small>
            </dd>
          </div>
        ))}
      </dl>
      {breakdown.segments.some((item) => item.topKinds.length > 0) && (
        <details>
          <summary>{t('占比最大的记录类型')}</summary>
          <dl className="st-storage-kinds">
            {breakdown.segments.map(
              (item) =>
                item.topKinds.length > 0 && (
                  <div key={item.key}>
                    <dt>{t(LABELS[item.key] ?? item.label)}</dt>
                    <dd>
                      {item.topKinds
                        .map((kind) => t(KIND_LABELS[kind] ?? kind))
                        .join(locale() === 'en-US' ? ', ' : '、')}
                    </dd>
                  </div>
                ),
            )}
          </dl>
        </details>
      )}
    </div>
  );
}

export function StorageSettings() {
  const { usage, locationError, breakdown, measured, busy, setBusy, busyMeasure, load, measure } =
    useStorageSummary();
  const locationStatus = locationError ? t('无法读取路径') : t('读取中…');
  return (
    <SettingsPage
      className="st-storage"
      title={t('存储')}
      description={t('查看本机数据、打开所在文件夹或清理缓存。')}
    >
      <SettingsSection title={t('记录占用')}>
        <SettingsCard>
          <SettingsRow
            label={t('记录总计')}
            description={
              breakdown
                ? t('{records} 条记录 · {tasks} 个任务，其中 {archived} 个已归档', {
                    records: breakdown.counts.records,
                    tasks: breakdown.counts.tasks,
                    archived: breakdown.counts.archivedTasks,
                  })
                : !measured || busyMeasure
                  ? t('正在统计…')
                  : t('未能完成统计，请重试。')
            }
            control={
              <span className="st-storage-total">
                {breakdown ? formatBytes(breakdown.totalBytes) : '—'}
              </span>
            }
          />
          {breakdown && <StorageDistribution breakdown={breakdown} />}
          <SettingsRow
            label={t('附件与工件')}
            description={t('相同内容只保存一次，单独统计。')}
            control={
              <span className="st-storage-total">
                {breakdown
                  ? t('{size} · {count} 个', {
                      size: formatBytes(breakdown.artifactBytes),
                      count: breakdown.counts.artifacts,
                    })
                  : '—'}
              </span>
            }
          />
          <SettingsRow
            label={t('数据目录总占用')}
            description={t('包括记录、附件、数据库索引、日志和缓存。')}
            control={
              <span className="st-storage-total">
                {breakdown ? formatBytes(breakdown.diskBytes) : '—'}
              </span>
            }
          />
          <SettingsRow
            label={t('统计时间')}
            description={
              breakdown ? new Date(breakdown.computedAt).toLocaleString(locale()) : t('尚未完成')
            }
            control={
              <button
                type="button"
                className="st-button"
                disabled={busyMeasure}
                onClick={() => {
                  void measure();
                  if (locationError) void load();
                }}
              >
                {busyMeasure ? t('统计中…') : t('重新统计')}
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('位置')}>
        <SettingsCard>
          <SettingsRow
            label={t('用户数据')}
            description={usage?.paths.userData ?? locationStatus}
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => void window.horae.openDataDirectory('userData')}
              >
                {t('打开')}
              </button>
            }
          />
          <SettingsRow
            label={t('运行时数据')}
            description={usage?.paths.dataDir ?? locationStatus}
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => void window.horae.openDataDirectory('dataDir')}
              >
                {t('打开')}
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('清理')}>
        <SettingsCard>
          <SettingsRow
            label={t('清除界面缓存')}
            description={t('聊天、资料和设置都会保留。')}
            control={
              <button
                type="button"
                className="st-button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await window.horae.clearCache();
                    await load();
                    await measure();
                    toast({ title: t('界面缓存已清除'), tone: 'success' });
                  } catch (error) {
                    toast({
                      title: t('清除失败'),
                      description: error instanceof Error ? error.message : t('未知错误'),
                      tone: 'error',
                    });
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {t('清除')}
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
