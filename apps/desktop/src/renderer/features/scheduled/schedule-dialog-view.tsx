import { createElement } from 'react';
import {
  TIME_OPTIONS,
  WEEKDAYS,
  MONTHS,
  type Frequency,
  type Unit,
  type Draft,
} from './schedule-draft.js';
import type { useScheduleDialogController } from './schedule-dialog-controller.js';
import { useDialogFocus } from '../../ui/focus-surface.js';
import { Icon } from '../../icons.js';
export type ScheduleDialogViewProps = ReturnType<typeof useScheduleDialogController>;
const timeZones = Intl.supportedValuesOf('timeZone');
export function ScheduleDialogView({
  task,
  onClose,
  draft,
  models,
  advanced,
  setAdvanced,
  saving,
  unchanged,
  error,
  timeZone,
  save,
  patch,
}: ScheduleDialogViewProps) {
  const dismiss = () => {
    if (!saving) onClose();
  };
  const panel = useDialogFocus(true, dismiss);
  return (
    <div className="scheduled-dialog-backdrop" role="presentation" onMouseDown={dismiss}>
      <div
        ref={panel}
        tabIndex={-1}
        className="scheduled-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={task ? '编辑定时任务' : '设置定时任务'}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && event.currentTarget.querySelector('select:open')) {
            event.stopPropagation();
          }
        }}
      >
        <div className="scheduled-dialog-head">
          <h2>{task ? '编辑定时任务' : '设置定时任务'}</h2>
          <button
            className="scheduled-dialog-close"
            aria-label="关闭"
            onClick={dismiss}
            disabled={saving}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="scheduled-dialog-body">
          <input
            className="scheduled-dialog-name"
            aria-label="任务名称"
            placeholder="任务名称"
            maxLength={512}
            value={draft.title}
            onChange={(event) => patch({ title: event.target.value })}
          />
          <textarea
            data-initial-focus
            aria-label="任务说明"
            className="scheduled-dialog-text"
            placeholder="说明…"
            value={draft.instruction}
            maxLength={32768}
            onChange={(event) => patch({ instruction: event.target.value })}
          />
          <ScheduleDialogScheduledRowsMore {...{ draft, timeZone, patch }} />
          <button
            className="scheduled-advanced-toggle"
            aria-expanded={advanced}
            onClick={() => setAdvanced((value) => !value)}
          >
            高级 <Icon name="chevron" size={12} />
          </button>
          <ScheduleDialogScheduledRows {...{ draft, models, advanced, patch }} />
          {error && <p className="scheduled-dialog-error">{error}</p>}
        </div>
        <div className="scheduled-dialog-actions">
          <button className="scheduled-button" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button
            className="scheduled-button is-primary"
            onClick={() => void save()}
            disabled={saving || unchanged || !draft.instruction.trim()}
          >
            {task ? '保存' : '创建'}
          </button>
        </div>
      </div>
    </div>
  );
}

type ScheduleDialogScheduledRowsProps = Pick<
  ScheduleDialogViewProps,
  'draft' | 'models' | 'advanced' | 'patch'
>;
function ScheduleDialogScheduledRows({
  draft,
  models,
  advanced,
  patch,
}: ScheduleDialogScheduledRowsProps) {
  return (
    <>
      {advanced && (
        <div className="scheduled-rows">
          <label className="scheduled-row">
            <span>时区</span>
            <select
              aria-label="时区"
              value={draft.timeZone}
              onChange={(event) => patch({ timeZone: event.target.value })}
            >
              {[...new Set([draft.timeZone, 'UTC', ...timeZones])].map((zone) => (
                <option key={zone} value={zone}>
                  {zone === 'Asia/Shanghai' ? '中国标准时间' : zone}
                </option>
              ))}
            </select>
          </label>
          <label className="scheduled-row">
            <span>在此电脑上运行</span>
            <button
              type="button"
              role="switch"
              aria-checked={draft.runOnDevice}
              className={'scheduled-switch' + (draft.runOnDevice ? ' is-on' : '')}
              onClick={() => patch({ runOnDevice: !draft.runOnDevice })}
            >
              <span />
            </button>
          </label>
          <label className="scheduled-row">
            <span>通知</span>
            <select
              value={draft.notify}
              onChange={(event) => patch({ notify: event.target.value as Draft['notify'] })}
            >
              <option value="ALL">通知</option>
              <option value="IMPORTANT">重要更新</option>
              <option value="FAILED_ONLY">仅运行失败</option>
            </select>
          </label>
          <label className="scheduled-row">
            <span>每次运行时都开启新聊天</span>
            <button
              type="button"
              role="switch"
              aria-checked={draft.newChat}
              className={'scheduled-switch' + (draft.newChat ? ' is-on' : '')}
              onClick={() => patch({ newChat: !draft.newChat })}
            >
              <span />
            </button>
          </label>
          <label className="scheduled-row">
            <span>模型</span>
            <select
              aria-label="模型"
              value={draft.modelId ?? ''}
              onChange={(event) => patch({ modelId: event.target.value || null })}
            >
              <button type="button">{createElement('selectedcontent')}</button>
              <option value="">默认模型</option>
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.label}
                </option>
              ))}
            </select>
          </label>
          <label className="scheduled-row">
            <span>强度</span>
            <select
              value={draft.intensity}
              onChange={(event) => patch({ intensity: event.target.value as Draft['intensity'] })}
            >
              <option value="LOW">低</option>
              <option value="MEDIUM">中</option>
              <option value="HIGH">高</option>
            </select>
          </label>
        </div>
      )}
    </>
  );
}

type ScheduleDialogScheduledRowProps = Pick<ScheduleDialogViewProps, 'draft' | 'patch'>;
function ScheduleDialogScheduledRow({ draft, patch }: ScheduleDialogScheduledRowProps) {
  return (
    <>
      {draft.frequency === 'custom' && (
        <>
          <label className="scheduled-row">
            <span>重复单位</span>
            <select
              value={draft.unit}
              onChange={(event) => patch({ unit: event.target.value as Unit })}
            >
              <option value="hour">每小时</option>
              <option value="day">每天</option>
              <option value="week">每周</option>
              <option value="month">每月</option>
              <option value="year">每年</option>
            </select>
          </label>
          <label className="scheduled-row">
            <span>每隔</span>
            <select
              value={draft.every}
              onChange={(event) => patch({ every: Number(event.target.value) })}
            >
              {Array.from({ length: 52 }, (_, index) => index + 1).map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
    </>
  );
}

type ScheduleDialogScheduledRowsMoreProps = Pick<
  ScheduleDialogViewProps,
  'draft' | 'timeZone' | 'patch'
>;
function ScheduleDialogScheduledRowsMore({
  draft,
  timeZone,
  patch,
}: ScheduleDialogScheduledRowsMoreProps) {
  return (
    <>
      <div className="scheduled-rows">
        <label className="scheduled-row">
          <span>重复执行任务</span>
          <button
            type="button"
            role="switch"
            aria-label="重复执行任务"
            aria-checked={draft.repeats}
            className={'scheduled-switch' + (draft.repeats ? ' is-on' : '')}
            onClick={() => patch({ repeats: !draft.repeats })}
          >
            <span />
          </button>
        </label>
        {!draft.repeats ? (
          <label className="scheduled-row">
            <span>执行时间（本机时区）</span>
            <input
              aria-label="执行时间（本机时区）"
              type="datetime-local"
              value={draft.localStart}
              onChange={(event) => patch({ localStart: event.target.value })}
            />
          </label>
        ) : (
          <>
            <label className="scheduled-row">
              <span>重复</span>
              <select
                className="scheduled-frequency"
                aria-label="重复"
                value={draft.frequency}
                onChange={(event) => patch({ frequency: event.target.value as Frequency })}
              >
                <option value="daily">每天</option>
                <option value="weekdays">工作日</option>
                <option value="weekly">每周</option>
                <option value="monthly">每月</option>
                <option value="interval">固定分钟间隔</option>
                <option value="custom">自定义</option>
              </select>
            </label>
            <ScheduleDialogScheduledRow {...{ draft, patch }} />
            {(draft.frequency === 'weekly' ||
              (draft.frequency === 'custom' && draft.unit === 'week')) && (
              <div className="scheduled-row is-wrap">
                <span>开启</span>
                <div className="scheduled-weekdays">
                  {WEEKDAYS.map((label, index) => {
                    const day = index + 1;
                    const active = draft.weekdays.includes(day);
                    return (
                      <button
                        key={day}
                        type="button"
                        aria-label={label}
                        aria-pressed={active}
                        disabled={active && draft.weekdays.length === 1}
                        className={active ? 'is-active' : ''}
                        onClick={() =>
                          patch({
                            weekdays: active
                              ? draft.weekdays.filter((value) => value !== day)
                              : [...draft.weekdays, day].sort((a, b) => a - b),
                          })
                        }
                      >
                        {label.slice(2)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {draft.frequency === 'custom' && draft.unit === 'year' && (
              <label className="scheduled-row">
                <span>在</span>
                <select
                  value={draft.monthOfYear}
                  onChange={(event) => patch({ monthOfYear: Number(event.target.value) })}
                >
                  {MONTHS.map((label, index) => (
                    <option key={label} value={index + 1}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(draft.frequency === 'monthly' ||
              (draft.frequency === 'custom' &&
                (draft.unit === 'month' || draft.unit === 'year'))) && (
              <label className="scheduled-row">
                <span>在以下日期</span>
                <select
                  value={draft.dayOfMonth}
                  onChange={(event) => patch({ dayOfMonth: Number(event.target.value) })}
                >
                  {Array.from({ length: 31 }, (_, index) => index + 1).map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <TimeRows {...{ draft, patch, timeZone }} />
            <label className="scheduled-row">
              <span>结束重复</span>
              <select
                value={draft.maxRuns === null ? 'never' : 'count'}
                onChange={(event) => patch({ maxRuns: event.target.value === 'never' ? null : 1 })}
              >
                <option value="never">永不</option>
                <option value="count">达到运行次数</option>
              </select>
            </label>
            {draft.maxRuns !== null && (
              <label className="scheduled-row">
                <span>运行次数上限</span>
                <input
                  type="number"
                  min={1}
                  max={10000}
                  value={draft.maxRuns}
                  onChange={(event) => patch({ maxRuns: Number(event.target.value) })}
                />
              </label>
            )}
          </>
        )}
      </div>
    </>
  );
}

function TimeRows({ draft, patch, timeZone }: ScheduleDialogScheduledRowsMoreProps) {
  return (
    <>
      {draft.frequency === 'interval' ? (
        <label className="scheduled-row">
          <span>间隔（分钟）</span>
          <input
            aria-label="间隔（分钟）"
            type="number"
            min={5}
            max={1440}
            value={draft.everyMinutes}
            onChange={(event) => patch({ everyMinutes: Number(event.target.value) })}
          />
        </label>
      ) : draft.frequency === 'custom' && draft.unit === 'hour' ? (
        <label className="scheduled-row">
          <span>在第几分钟</span>
          <select
            value={draft.minute}
            onChange={(event) => patch({ minute: Number(event.target.value) })}
          >
            {Array.from({ length: 60 }, (_, index) => index).map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <label className="scheduled-row">
          <span>{draft.frequency === 'custom' ? '开始时间' : '时间'}</span>
          <select
            aria-label={draft.frequency === 'custom' ? '开始时间' : '时间'}
            aria-describedby="scheduled-time-zone"
            value={draft.time}
            onChange={(event) => patch({ time: event.target.value })}
          >
            <button type="button" className="scheduled-time-value">
              <span id="scheduled-time-zone">
                {timeZone === 'Asia/Shanghai' ? '中国时间' : timeZone}
              </span>
              {createElement('selectedcontent')}
            </button>
            {(TIME_OPTIONS.includes(draft.time)
              ? TIME_OPTIONS
              : [...TIME_OPTIONS, draft.time].sort()
            ).map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}
