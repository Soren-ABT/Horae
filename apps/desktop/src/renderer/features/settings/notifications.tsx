import { useSyncExternalStore } from 'react';
import {
  NOTIFICATION_TOPICS,
  getPreferences,
  setPreferences,
  subscribePreferences,
  type QuietHours,
} from './preferences.js';
import { notify } from './notify.js';
import { toast } from '../../ui/toast.js';
import {
  SettingsCard,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  Switch,
} from '../../ui/index.js';

function updateQuiet(patch: Partial<QuietHours>) {
  const current = getPreferences().notifications;
  setPreferences({ notifications: { ...current, quiet: { ...current.quiet, ...patch } } });
}

export function NotificationSettings() {
  const preferences = useSyncExternalStore(subscribePreferences, getPreferences, getPreferences);
  const { inApp, system, quiet } = preferences.notifications;
  const setChannel = (channel: 'inApp' | 'system', topic: keyof typeof inApp, next: boolean) =>
    setPreferences({
      notifications: {
        ...preferences.notifications,
        [channel]: { ...preferences.notifications[channel], [topic]: next },
      },
    });
  return (
    <SettingsPage
      title="通知"
      description="应用内提醒和系统通知可以分别设置。"
      className="st-preferences st-settings-list"
    >
      <SettingsSection title="提醒事件">
        <SettingsCard>
          <table className="st-notification-matrix" aria-label="提醒事件与通知渠道">
            <thead>
              <tr>
                <th scope="col">事件</th>
                <th scope="col">应用内</th>
                <th scope="col">系统</th>
              </tr>
            </thead>
            <tbody>
              {NOTIFICATION_TOPICS.map((topic) => (
                <tr key={topic.id}>
                  <th scope="row" title={topic.description}>
                    {topic.label}
                  </th>
                  <td>
                    <Switch
                      label={topic.label + ' 应用内'}
                      checked={inApp[topic.id]}
                      onChange={(next) => setChannel('inApp', topic.id, next)}
                    />
                  </td>
                  <td>
                    <Switch
                      label={topic.label + ' 系统'}
                      checked={system[topic.id]}
                      onChange={(next) => setChannel('system', topic.id, next)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </SettingsCard>
        <div className="st-actions">
          <button
            type="button"
            className="st-button"
            title="使用任务完成的通知渠道"
            onClick={() => {
              const result = notify('task-complete', 'Horae 测试通知', '已触发“任务完成”提醒。');
              if (!result.inApp && !result.system) {
                toast({
                  title: '没有可用的通知渠道',
                  description: '“任务完成”的渠道都已关闭，或当前处于免打扰时段。',
                  tone: 'error',
                });
              }
            }}
          >
            发送测试通知
          </button>
        </div>
      </SettingsSection>
      <SettingsSection title="免打扰">
        <SettingsCard>
          <SettingsRow
            label="启用免打扰时段"
            control={
              <Switch
                label="启用免打扰时段"
                checked={quiet.enabled}
                onChange={(next) => updateQuiet({ enabled: next })}
              />
            }
          />
          <SettingsRow
            label="时段"
            description="可跨午夜"
            control={
              <span className="st-quiet">
                <input
                  type="time"
                  aria-label="免打扰开始时间"
                  value={quiet.start}
                  disabled={!quiet.enabled}
                  onChange={(event) => updateQuiet({ start: event.target.value })}
                />
                <span>至</span>
                <input
                  type="time"
                  aria-label="免打扰结束时间"
                  value={quiet.end}
                  disabled={!quiet.enabled}
                  onChange={(event) => updateQuiet({ end: event.target.value })}
                />
              </span>
            }
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
