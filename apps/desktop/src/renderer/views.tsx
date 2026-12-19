import { t } from './i18n.js';
import { useState } from 'react';
import type { Mode, StoredEvent } from '../shared/types.js';
import { modes, displayDate } from './presentation.js';

export function NewTask({
  busy,
  onCreate,
  onModelTask,
}: {
  busy: string;
  onCreate: (mode: Mode, title: string, budget: number) => Promise<void>;
  onModelTask: () => void;
}) {
  const [mode, setMode] = useState<Mode>('coding');
  const [title, setTitle] = useState('');
  const [budget, setBudget] = useState(20);
  const currentMode = modes.find((item) => item.id === mode)!;
  return (
    <div className="create-view">
      <div className="home-heading">
        <span className="home-mark" aria-hidden="true">
          H<span>·</span>
        </span>
        <p>{t('为需要时间的工作，留一个位置。')}</p>
        <h1>{t('今天，想推进什么？')}</h1>
      </div>
      <form
        className="goal-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          void onCreate(mode, title, budget);
        }}
      >
        <fieldset className="mode-grid">
          <legend className="sr-only">{t('工作模式')}</legend>
          {modes.map((item) => (
            <label key={item.id} className={'mode-option' + (mode === item.id ? ' selected' : '')}>
              <input
                type="radio"
                name="mode"
                value={item.id}
                checked={mode === item.id}
                onChange={() => setMode(item.id)}
              />
              <span aria-hidden="true" className="mode-symbol">
                {item.symbol}
              </span>
              <strong>{item.title}</strong>
            </label>
          ))}
        </fieldset>
        <div className="goal-composer">
          <label htmlFor="task-title" className="sr-only">
            {t('任务名称')}
          </label>
          <textarea
            id="task-title"
            rows={3}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter')
                event.currentTarget.form?.requestSubmit();
            }}
            maxLength={512}
            placeholder={t('给这项工作起个名字…')}
            aria-describedby="preview-note"
          />
          <div className="composer-bottom">
            <span className="composer-context">
              {currentMode.symbol} <span>{t('{mode}模式', { mode: currentMode.short })}</span>
            </span>
            <label className="compact-budget">
              {t('额度')}{' '}
              <input
                aria-label={t('执行额度')}
                type="number"
                min={1}
                max={1000000}
                value={budget}
                onChange={(event) => setBudget(Number(event.target.value))}
                required
              />
              <span>fixture</span>
            </label>
            <button
              className="primary-button create-submit"
              type="submit"
              disabled={!!busy || !Number.isInteger(budget) || budget < 1}
            >
              {busy === 'create' ? t('正在建立…') : t('建立任务')}
              <span aria-hidden="true">↑</span>
            </button>
          </div>
        </div>
        <div className="composer-footnote">
          <span>{currentMode.description}</span>
          <kbd>Ctrl ↵</kbd>
        </div>
        <div id="preview-note" className="preview-explanation">
          <span>{t('固定验证预览')}</span>
          <p>
            {t(
              '当前运行四领域验证样例。名称仅用于标记，不会发送给模型；自由指令与真实代码执行尚未开放。',
            )}
          </p>
        </div>
      </form>
      <button className="model-entry" onClick={onModelTask}>
        <span>{t('模型验证任务')}</span>
        <small>{t('使用已连接模型完成有限推理证明')}</small>
        <span aria-hidden="true">↗</span>
      </button>
      <div className="home-principles">
        <span>{t('进度持久保存')}</span>
        <span>{t('结果独立验收')}</span>
        <span>{t('随时回来继续')}</span>
      </div>
    </div>
  );
}
export function EventLog({ events }: { events: StoredEvent[] }) {
  return (
    <div className="event-log">
      {events.length ? (
        events.toReversed().map((event) => (
          <div className="event-row" key={event.seq}>
            <div className="event-sequence">{String(event.seq).padStart(3, '0')}</div>
            <div>
              <strong>{event.type}</strong>
              <details>
                <summary>{t('查看事件数据')}</summary>
                <pre>{JSON.stringify(event.payload, null, 2)}</pre>
              </details>
            </div>
            <time>{displayDate(event.createdAt)}</time>
          </div>
        ))
      ) : (
        <div className="inline-empty">{t('正在读取持久事件…')}</div>
      )}
    </div>
  );
}
export { ModelConnections as Connections } from './connection-editor.js';
