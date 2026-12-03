import { useBrowserWorkspace } from '../../use-browser-workspace.js';
export function BrowserTaskControls({ taskId }: { taskId: string }) {
  const { view, error, act } = useBrowserWorkspace();
  if (!view) return null;
  const pages = view.pages.filter((p) => p.taskId === taskId),
    connections = view.connections.flatMap((c) =>
      c.tabs.filter((t) => !t.taskId || t.taskId === taskId).map((t) => ({ c, t })),
    );
  if (!pages.length && !connections.length && !view.externalTasks.includes(taskId)) return null;
  return (
    <section className="browser-task-bar" aria-label="任务浏览器">
      {pages.map((p) => (
        <span key={p.id} className="browser-controls">
          <strong>
            Horae · {view.profiles.find((i) => i.id === p.profile)?.name ?? '临时身份'}
          </strong>
          <span>
            {p.url ? new URL(p.url).host : '新标签'} · {p.paused ? '由你控制' : '助手操作中'}
          </span>
          <button onClick={() => void act({ action: 'page', id: p.id, operation: 'takeover' })}>
            查看／接管
          </button>
          {p.paused && !view.externalTasks.includes(taskId) && (
            <button onClick={() => void act({ action: 'page', id: p.id, operation: 'resume' })}>
              交还助手
            </button>
          )}
          {view.preferences.developer && (
            <button onClick={() => void act({ action: 'page', id: p.id, operation: 'devtools' })}>
              DevTools
            </button>
          )}
          <button onClick={() => void act({ action: 'page', id: p.id, operation: 'close' })}>
            关闭页
          </button>
        </span>
      ))}
      {connections.map(({ c, t }) => (
        <span className="browser-controls" key={c.profile + t.id}>
          <strong>{c.name}</strong>
          {t.title || new URL(t.url).host}
          {t.taskId === taskId ? (
            <span>本任务正在操作</span>
          ) : (
            <button
              onClick={() =>
                void act({
                  action: 'share',
                  source: c.source,
                  profile: c.profile,
                  tab: t.id,
                  task: taskId,
                })
              }
            >
              使用此标签
            </button>
          )}
        </span>
      ))}
      {view.externalTasks.includes(taskId) && !connections.some(({ t }) => t.taskId === taskId) && (
        <span role="status">外部共享已暂停。</span>
      )}
      {view.externalTasks.includes(taskId) && (
        <button onClick={() => void act({ action: 'returnBuiltin', task: taskId })}>
          结束外部共享，回到 Horae
        </button>
      )}
      {error && <span role="alert">{error}</span>}
    </section>
  );
}
