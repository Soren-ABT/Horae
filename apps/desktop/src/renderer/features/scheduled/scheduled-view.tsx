import { weeklyLabel } from './scheduled-presentation.js';
import { t } from '../../i18n.js';
import { useState } from 'react';
import { Icon, type IconName } from '../../icons.js';
import { ScheduleDialog } from './schedule-dialog.js';
import type { SchedulePreset } from './schedule-draft.js';

export const suggestions = [
  {
    id: 'prototype',
    recurrence: { kind: 'weekly' },
    icon: 'plan',
    title: '回顾本周进展',
    body: '整理本周完成的工作、还没解决的问题和下周的优先事项。',
  },
  {
    id: 'reading',
    recurrence: { kind: 'weekly', weekday: 6 },
    icon: 'book-open',
    title: '寻找周末读物',
    body: '推荐一篇值得细读的文章，附上原文链接和推荐理由。',
  },
  {
    id: 'price',
    recurrence: { kind: 'daily' },
    icon: 'tag',
    title: '价格提醒',
    body: '查看我关注的商品，降价时告诉我最新价格。',
  },
  {
    id: 'music',
    recurrence: { kind: 'weekly' },
    icon: 'music',
    title: '查找音乐演出',
    body: '查找附近新公布的音乐演出，列出时间、场地和票价。',
  },
  {
    id: 'weekend',
    recurrence: { kind: 'weekly', weekday: 4 },
    icon: 'sun',
    title: '帮我安排周末',
    body: '推荐周末可以参加的本地活动，给出出行建议。',
  },
  {
    id: 'mail',
    recurrence: { kind: 'daily' },
    icon: 'mail',
    title: '整理待回复的邮件',
    body: '整理我提供的邮件，标出需要回复的事项和截止时间。',
  },
] satisfies Array<SchedulePreset & { id: string; icon: IconName }>;

export function ScheduledView() {
  const [preset, setPreset] = useState<SchedulePreset | null>(null);
  const close = () => setPreset(null);
  return (
    <div className="scheduled-view">
      <div className="scheduled-page">
        <header className="scheduled-hero">
          <div>
            <h2>{t('安排任务')}</h2>
            <p>{t('写下要做的事，选个时间。可以只运行一次，也可以定期重复。')}</p>
          </div>
          <button
            type="button"
            className="scheduled-button is-primary"
            onClick={() => setPreset({ title: '', body: '' })}
          >
            <Icon name="plus" size={15} />
            {t('新建定时任务')}
          </button>
        </header>
        <h3>{t('从示例开始')}</h3>
        <div className="scheduled-suggestions">
          {suggestions.map((item) => (
            <button
              type="button"
              className="scheduled-card"
              key={item.id}
              onClick={() => setPreset({ ...item, title: t(item.title), body: t(item.body) })}
            >
              <Icon name={item.icon} size={19} />
              <span className="scheduled-card-body">
                <strong>{t(item.title)}</strong>
                <span>{t(item.body)}</span>
              </span>
              <span className="scheduled-card-cadence">
                {item.recurrence.kind === 'daily'
                  ? t('每天')
                  : weeklyLabel(item.recurrence.weekday ? [item.recurrence.weekday] : [])}
              </span>
              <Icon name="chevron" size={14} />
            </button>
          ))}
        </div>
      </div>
      {preset && <ScheduleDialog preset={preset} onClose={close} onSaved={close} />}
    </div>
  );
}
