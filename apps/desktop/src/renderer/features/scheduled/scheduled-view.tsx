import { useState } from 'react';
import { ScheduleDialog } from './schedule-dialog.js';
import type { SchedulePreset } from './schedule-draft.js';

export const suggestions = [
  {
    id: 'prototype',
    recurrence: { kind: 'weekly' },
    icon: '💻',
    title: '嵌入式竞赛原型进展',
    body: '每周汇总"智能手"和"Microduck"原型的实际进展、验证结果与待解决问题',
  },
  {
    id: 'reading',
    recurrence: { kind: 'weekly', weekday: 6 },
    icon: '📖',
    title: '寻找周末读物',
    body: '每周六给我发送一篇值得一读的文章。',
  },
  {
    id: 'price',
    recurrence: { kind: 'daily' },
    icon: '🛍️',
    title: '价格提醒',
    body: '每天查看我关注的商品价格，并在降价时提醒我。',
  },
  {
    id: 'music',
    recurrence: { kind: 'weekly' },
    icon: '🎵',
    title: '查找音乐演出',
    body: '每周帮我查找符合我喜欢的新音乐演出。',
  },
  {
    id: 'weekend',
    recurrence: { kind: 'weekly', weekday: 4 },
    icon: '📍',
    title: '帮我安排周末',
    body: '每周四给我推荐本地周末活动。',
  },
  {
    id: 'mail',
    icon: '📧',
    title: '电子邮箱监控',
    body: '扫描我的电子邮件，并告诉我哪些内容需要关注',
  },
] satisfies Array<SchedulePreset & { id: string; icon: string }>;

export function ScheduledView() {
  const [preset, setPreset] = useState<SchedulePreset | null>(null);
  return (
    <div className="scheduled-view">
      <div className="scheduled-hero">
        <span className="scheduled-hero-icon" aria-hidden="true">
          <svg
            width="44"
            height="44"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <rect x="3" y="5" width="18" height="16" rx="3" />
            <path d="M8 3v4m8-4v4m-8 6 3 3 5-6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <h2>安排任务</h2>
        <p>Horae 可以帮你处理持续性任务，让你不必亲自动手。</p>
      </div>
      <div className="scheduled-suggestions">
        {suggestions.map((item) => (
          <button className="scheduled-card" key={item.id} onClick={() => setPreset(item)}>
            <span className="scheduled-card-icon" aria-hidden="true">
              {item.icon}
            </span>
            <span className="scheduled-card-body">
              <strong>{item.title}</strong>
              <span>{item.body}</span>
            </span>
          </button>
        ))}
      </div>
      {preset && (
        <ScheduleDialog
          preset={preset}
          onClose={() => setPreset(null)}
          onSaved={() => setPreset(null)}
        />
      )}
    </div>
  );
}
