import { useCallback, useEffect, useState } from 'react';
import type { StorageUsage } from '../../../../../../packages/contracts/src/storage.js';
import type { StorageBreakdown } from '../../../../../../packages/contracts/src/storage-breakdown.js';
import { toast } from '../../ui/toast.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';

/** One colour per slice; the key set is closed by the contract. */
const COLORS: Record<string, string> = {
  chat: '#7c5cf0',
  subagent: '#0f9d58',
  archive: '#f2b21b',
  worktree: '#2a6ed6',
  other: '#8e8e93',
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
export function StorageSettings() {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [breakdown, setBreakdown] = useState<StorageBreakdown | null>(null);
  const [measured, setMeasured] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyMeasure, setBusyMeasure] = useState(false);

  const load = useCallback(async () => {
    try {
      setUsage(await window.horae.storageUsage());
    } catch (error) {
      toast({
        title: '无法读取存储占用',
        description: error instanceof Error ? error.message : '未知错误',
        tone: 'error',
      });
    }
  }, []);

  const measure = useCallback(async () => {
    setBusyMeasure(true);
    try {
      setBreakdown(await window.horae.getStorageBreakdown({}));
    } catch (error) {
      toast({
        title: '无法统计记录占用',
        description: error instanceof Error ? error.message : '未知错误',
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

  const slices = breakdown?.segments ?? [];
  const total = breakdown?.totalBytes ?? 0;
  return (
    <SettingsPage title="存储" description="本机的数据位置与磁盘占用。">
      <SettingsSection title="记录占用">
        <SettingsCard>
          <SettingsRow
            label="记录总计"
            description={
              measured
                ? `${breakdown?.counts.records ?? 0} 条记录 · ${breakdown?.counts.tasks ?? 0} 个任务（其中 ${breakdown?.counts.archivedTasks ?? 0} 个已归档）`
                : '正在统计…'
            }
            control={
              <span className="st-storage-total">{breakdown ? formatBytes(total) : '—'}</span>
            }
          />
          <div className="st-storage-body">
            <div
              className="st-storage-bar"
              role="img"
              aria-label={breakdown ? '记录占用分布' : '正在统计'}
            >
              {slices.map((item) => (
                <span
                  key={item.key}
                  style={{
                    width: total > 0 ? Math.max(1, (item.bytes / total) * 100) + '%' : '0%',
                    background: COLORS[item.key] ?? COLORS.other,
                  }}
                />
              ))}
            </div>
            <dl className="st-storage-legend">
              {slices.map((item) => (
                <div key={item.key}>
                  <dt>
                    <i
                      style={{ background: COLORS[item.key] ?? COLORS.other }}
                      aria-hidden="true"
                    />
                    {LABELS[item.key] ?? item.label}
                  </dt>
                  <dd>
                    {formatBytes(item.bytes)}
                    <small> · {item.items} 条</small>
                  </dd>
                </div>
              ))}
            </dl>
          </div>
          <SettingsRow
            label="附件与工件"
            description="内容寻址存储：同一份内容只保存一次，因此不按上面的分段拆分。"
            control={
              <span className="st-storage-total">
                {breakdown
                  ? `${formatBytes(breakdown.artifactBytes)} · ${breakdown.counts.artifacts} 个`
                  : '—'}
              </span>
            }
          />
          <SettingsRow
            label="数据目录总占用"
            description="包含数据库页、索引、WAL 与缓存，因此大于记录与工件之和。"
            control={
              <span className="st-storage-total">
                {breakdown ? formatBytes(breakdown.diskBytes) : '—'}
              </span>
            }
          />
          <SettingsRow
            label="重新统计"
            description={
              breakdown
                ? `上次统计：${new Date(breakdown.computedAt).toLocaleString()}`
                : '尚未完成'
            }
            control={
              <button
                type="button"
                className="st-button"
                disabled={busyMeasure}
                onClick={() => void measure()}
              >
                {busyMeasure ? '统计中…' : '重新统计'}
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
      {breakdown && (
        <SettingsSection title="占比最大的记录类型">
          <SettingsCard>
            {breakdown.segments.map((segment) => (
              <SettingsRow
                key={segment.key}
                label={`${LABELS[segment.key] ?? segment.label} · ${formatBytes(segment.bytes)}`}
                description={
                  segment.topKinds.length === 0
                    ? '这个分段还没有记录。'
                    : segment.topKinds.map((kind) => KIND_LABELS[kind] ?? kind).join('、')
                }
                control={<span className="st-value">{segment.items} 条</span>}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      )}
      <SettingsSection title="位置">
        <SettingsCard>
          <SettingsRow
            label="用户数据"
            description={usage?.paths.userData ?? '读取中…'}
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => void window.horae.openDataDirectory('userData')}
              >
                打开
              </button>
            }
          />
          <SettingsRow
            label="运行时数据"
            description={usage?.paths.dataDir ?? '读取中…'}
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => void window.horae.openDataDirectory('dataDir')}
              >
                打开
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="清理">
        <SettingsCard>
          <SettingsRow
            label="清除界面缓存"
            description="清空 Chromium 的界面缓存，不会删除会话、资料或设置。"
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
                    toast({ title: '界面缓存已清除', tone: 'success' });
                  } catch (error) {
                    toast({
                      title: '清除失败',
                      description: error instanceof Error ? error.message : '未知错误',
                      tone: 'error',
                    });
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                清除
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
