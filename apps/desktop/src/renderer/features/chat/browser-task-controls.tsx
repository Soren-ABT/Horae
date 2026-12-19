import { t } from '../../i18n.js';
import { browserProfileLabel, useBrowserWorkspace } from '../../use-browser-workspace.js';
export function BrowserTaskControls({ taskId }: { taskId: string }) {
  const { view, error, act } = useBrowserWorkspace();
  if (!view) return null;
  const pages = view.pages.filter((p) => p.taskId === taskId),
    connections = view.connections.flatMap((c) =>
      c.tabs.filter((t) => !t.taskId || t.taskId === taskId).map((t) => ({ c, t })),
    );
  if (!pages.length && !connections.length && !view.externalTasks.includes(taskId)) return null;
  return (
    <section className="browser-task-bar" aria-label={t('任务浏览器')}>
      {pages.map((p) => (
        <span key={p.id} className="browser-controls">
          <strong>
            Horae ·{' '}
            {browserProfileLabel(
              view.profiles.find((i) => i.id === p.profile) ?? { id: '', name: t('临时身份') },
            )}
          </strong>
          <span>
            {p.url ? new URL(p.url).host : t('新标签')} ·{' '}
            {p.paused ? t('由你控制') : t('助手操作中')}
          </span>
          <button onClick={() => void act({ action: 'page', id: p.id, operation: 'takeover' })}>
            {t('查看／接管')}
          </button>
          {p.paused && !view.externalTasks.includes(taskId) && (
            <button onClick={() => void act({ action: 'page', id: p.id, operation: 'resume' })}>
              {t('交还助手')}
            </button>
          )}
          {view.preferences.developer && (
            <button onClick={() => void act({ action: 'page', id: p.id, operation: 'devtools' })}>
              DevTools
            </button>
          )}
          <button onClick={() => void act({ action: 'page', id: p.id, operation: 'close' })}>
            {t('关闭页')}
          </button>
        </span>
      ))}
      {connections.map(({ c, t: tab }) => (
        <span className="browser-controls" key={c.profile + tab.id}>
          <strong>{c.name}</strong>
          {tab.title || new URL(tab.url).host}
          {tab.taskId === taskId ? (
            <span>{t('本任务正在操作')}</span>
          ) : (
            <button
              onClick={() =>
                void act({
                  action: 'share',
                  source: c.source,
                  profile: c.profile,
                  tab: tab.id,
                  task: taskId,
                })
              }
            >
              {t('使用此标签')}
            </button>
          )}
        </span>
      ))}
      {view.externalTasks.includes(taskId) && !connections.some(({ t }) => t.taskId === taskId) && (
        <span role="status">{t('外部共享已暂停。')}</span>
      )}
      {view.externalTasks.includes(taskId) && (
        <button onClick={() => void act({ action: 'returnBuiltin', task: taskId })}>
          {t('结束外部共享，回到 Horae')}
        </button>
      )}
      {error && <span role="alert">{error}</span>}
    </section>
  );
}
