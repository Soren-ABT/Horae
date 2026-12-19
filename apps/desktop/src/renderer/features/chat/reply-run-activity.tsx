import { t } from '../../i18n.js';
import { useEffect, useId, useState } from 'react';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Icon, type IconName } from '../../icons.js';
import { ActivityRows } from './activity-inline.js';
import { rowsOf, type ActivityGroup } from './activity-format.js';

const activityMarks = {
  waiting: 'hourglass',
  answering: 'writing',
  working: 'work',
  continuing: 'work',
  context: 'context',
  stopping: 'stop',
} as const satisfies Record<keyof typeof labels, IconName>;

const labels = {
  waiting: '正在等待首段回复',
  answering: '正在回答',
  working: '正在推进',
  continuing: '正在继续处理',
  context: '正在整理上下文',
  stopping: '正在收束当前执行',
};

const descriptions = {
  waiting: '模型还没有返回正文，首段内容到达后会直接显示。',
  answering: '正文正在更新，向上滚动可以暂停跟随。',
  working: '正在处理本轮任务，后续操作会显示在对话里。',
  continuing: '正在处理本轮任务，后续操作会显示在对话里。',
  context: '正在整理前文，完成后会继续本轮对话。',
  stopping: '正在等待当前操作结束，已完成的记录会保留。',
};

function Elapsed({ since }: { since: string }) {
  const [now, tick] = useState(Date.now);
  const start = Date.parse(since);
  useEffect(() => {
    if (!Number.isFinite(start)) return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [start]);
  const seconds = Math.floor((now - start) / 1000);
  if (!Number.isFinite(seconds) || seconds < 8) return null;
  const duration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  return (
    <span className="live-elapsed" title={t('本轮已用时 {duration}', { duration })}>
      {duration}
    </span>
  );
}

export function ReplyRunActivity({
  phase,
  group,
  note,
  task,
}: {
  phase: keyof typeof labels;
  group: ActivityGroup | undefined;
  note: string | null;
  task: UserTaskView;
}) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const rows = expanded ? group?.entries.flatMap(rowsOf) : undefined;
  const turns =
    (expanded || phase === 'waiting' || phase === 'continuing') && task.run
      ? task.turns.filter(
          (turn) => turn.runId === task.run?.id && !turn.reasoning && !turn.reasoningAdvisory,
        )
      : [];
  const turn = turns.at(-1);
  const label = phase === 'waiting' && group ? t('正在等待回复') : t(labels[phase]);
  return (
    <div
      className="live-activity"
      data-phase={phase}
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          !expanded ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        event.currentTarget.querySelector('button')?.focus();
      }}
    >
      <span role="status" className="sr-only">
        {label}
      </span>
      <button
        className="live-activity-trigger"
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-label={t('查看活动')}
        aria-expanded={expanded}
        aria-controls={bodyId}
        title={expanded ? t('收起活动') : t('查看活动')}
      >
        <Icon name={activityMarks[phase]} size={18} running={phase !== 'stopping'} />
        <span key={phase} className="live-activity-text">
          {phase === 'waiting' && !group
            ? t('正在等待回复')
            : phase === 'working'
              ? t('正在继续处理')
              : label}
        </span>
        {turn?.startedAt &&
          !turn.settledAt &&
          (phase === 'waiting' || phase === 'continuing') &&
          (turn.status === 'ADMITTED' || turn.status === 'DISPATCHED') && (
            <Elapsed key={turn.id} since={turn.startedAt} />
          )}
        {expanded && turn && (
          <span className="live-activity-turn">
            · {t('第 {round} 轮', { round: turn.ordinal })}
          </span>
        )}
        <Icon name="chevron" size={12} />
      </button>
      <div id={bodyId} className="flow-body live-activity-body" hidden={!expanded}>
        {expanded &&
          (rows?.length && group ? (
            <>
              <p className="live-activity-label">
                {t('最近一轮工具调用 · {count} 项', { count: group.entries.length })}
              </p>
              {note && <p>{note}</p>}
              <ActivityRows key={group.turnId} rows={rows} task={task} />
            </>
          ) : (
            <p>{t(descriptions[phase])}</p>
          ))}
      </div>
    </div>
  );
}
