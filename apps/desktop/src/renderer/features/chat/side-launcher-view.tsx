import { t } from '../../i18n.js';
import { BrowserPageActions } from './browser-page-actions.js';
import { useBrowserWorkspace } from '../../use-browser-workspace.js';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { findWorkspaceTools, preferredTools, type ToolId } from './workspace-tools.js';
import { Icon } from '../../icons.js';
import { menuOwnsKey } from '../../ui/menu-navigation.js';
import { visibleElement } from '../../ui/focus-surface.js';
import type { useSideLauncherController } from './side-launcher-controller.js';
export type SideLauncherViewProps = ReturnType<typeof useSideLauncherController>;
export function SideLauncherView({
  recent,
  pageId,
  task,
  more,
  setMore,
  address,
  addressInput,
  setEditing,
  setAddress,
  openExternal,
  page,
  command,
  setViewport,
  closePage,
  browserError,
  choose,
  openUrl,
}: SideLauncherViewProps) {
  const library = useBrowserWorkspace(page?.profile);
  return (
    <section className="side-launcher" aria-label={t('新标签页工具')}>
      <div className="side-browser-bar">
        {page && (
          <div className="side-browser-nav">
            <button
              type="button"
              className="side-browser-icon"
              aria-label={t('后退')}
              disabled={!page?.canGoBack}
              onClick={() => void command('BACK')}
            >
              <Icon name="arrow-left" size={16} />
            </button>
            <button
              type="button"
              className="side-browser-icon"
              aria-label={t('前进')}
              disabled={!page?.canGoForward}
              onClick={() => void command('FORWARD')}
            >
              <Icon name="arrow-right" size={16} />
            </button>
            <button
              type="button"
              className="side-browser-icon"
              aria-label={page?.loading ? t('停止加载') : t('重新加载')}
              disabled={!page}
              onClick={() => void command(page?.loading ? 'STOP' : 'RELOAD')}
            >
              <Icon name="refresh" size={16} />
            </button>
          </div>
        )}
        <form className="side-address" onSubmit={openUrl}>
          <Icon name="search" size={15} />
          <input
            id={'side-address-' + pageId}
            ref={addressInput}
            aria-label={t('输入网址')}
            placeholder={t('输入网址，打开网页')}
            maxLength={4_096}
            value={address}
            list={library.view?.bookmarks.length ? 'browser-bookmarks-' + pageId : undefined}
            onFocus={() => setEditing(true)}
            onBlur={() => setEditing(false)}
            onChange={(event) => setAddress(event.target.value)}
          />
          <datalist id={'browser-bookmarks-' + pageId}>
            {library.view?.bookmarks.map((b) => (
              <option key={b.url} value={b.url}>
                {b.title}
              </option>
            ))}
          </datalist>
        </form>
        {page && (
          <div className="side-browser-actions">
            <button
              type="button"
              className="side-browser-icon"
              aria-label={t('在外部浏览器打开')}
              onClick={openExternal}
            >
              <Icon name="external" size={16} />
            </button>
            <button
              type="button"
              className="side-browser-icon"
              aria-label={t('关闭网页')}
              onClick={closePage}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        )}
      </div>
      {page && (
        <BrowserPageActions
          id={pageId}
          url={page.url}
          library={library}
          taskId={task.view.task.id}
        />
      )}
      {browserError && (
        <p className="side-browser-status" role="alert">
          {browserError}
        </p>
      )}
      {page ? (
        <>
          {page.downloadBlocked && (
            <p className="side-browser-status" role="status">
              {t('此次下载未获授权。')}
            </p>
          )}
          {page.error && (
            <p className="side-browser-status" role="alert">
              {page.error}
            </p>
          )}
          <div ref={setViewport} className="side-browser-viewport" aria-label={t('网页内容')} />
        </>
      ) : (
        <SideLauncherTools {...{ recent, task, more, setMore, choose }} />
      )}
    </section>
  );
}

type SideLauncherToolsProps = Pick<
  SideLauncherViewProps,
  'recent' | 'task' | 'more' | 'setMore' | 'choose'
>;

function SideLauncherTools({ recent, task, more, setMore, choose }: SideLauncherToolsProps) {
  const { mainTools, taskTools } = preferredTools(task.view.task.mode);
  const menuId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const sections = useRef<HTMLDivElement>(null);
  const savedScroll = useRef(0);
  const moveFocus = useRef(false);
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    const panel = sections.current;
    if (!visibleElement(panel)) return;
    const target = more ? panel.querySelector('input') : toggle.current;
    target?.focus({ preventScroll: true });
    panel.scrollTop = more ? 0 : savedScroll.current;
  }, [more]);
  const changeLevel = () => {
    if (sections.current && !more) savedScroll.current = sections.current.scrollTop;
    moveFocus.current = true;
    setMore(!more);
  };
  return (
    <div className="side-launcher-scroll" ref={sections}>
      <header className="side-tool-heading">
        {!more && <h2>{t('常用工具')}</h2>}
        <button
          type="button"
          ref={toggle}
          className="side-tools-toggle"
          data-dock-back={more ? '' : undefined}
          aria-controls={more ? menuId : undefined}
          aria-expanded={more}
          aria-label={more ? t('返回工作区') : t('更多工具...')}
          onClick={changeLevel}
        >
          {more && <Icon name="arrow-left" size={16} />}
          {more ? t('返回工作区') : t('更多工具')}
          {!more && <Icon name="chevron" size={13} />}
        </button>
      </header>
      {more ? (
        <ToolDirectory id={menuId} mode={task.view.task.mode} choose={choose} />
      ) : (
        <>
          <div className="side-tool-grid">
            {mainTools.map((tool) => (
              <button
                type="button"
                key={tool.id}
                className="side-tool"
                onClick={() => choose(tool.id)}
              >
                <Icon name={tool.icon} size={17} />
                <span>{t(tool.title)}</span>
                {tool.shortcut && <kbd>{tool.shortcut}</kbd>}
              </button>
            ))}
          </div>
          <section className="side-task-tools">
            <h2>{t('当前任务')}</h2>
            {taskTools.map((tool) => (
              <button
                type="button"
                className="side-tool"
                key={tool.id}
                onClick={() => choose(tool.id)}
              >
                <Icon name={tool.icon} size={17} />
                <span>{t(tool.title)}</span>
                {tool.id === 'run' && (
                  <small>
                    {task.totalTurns
                      ? t('{turns} 轮 · {tools} 次工具请求', {
                          turns: task.totalTurns,
                          tools: task.totalTools,
                        })
                      : t('尚未运行')}
                  </small>
                )}
                <Icon name="chevron" size={14} />
              </button>
            ))}
          </section>
          {recent}
        </>
      )}
    </div>
  );
}

function ToolDirectory({
  id,
  mode,
  choose,
}: {
  id: string;
  mode: SideLauncherViewProps['task']['view']['task']['mode'];
  choose: (id: ToolId) => void;
}) {
  const [query, setQuery] = useState('');
  const groups = findWorkspaceTools(query, mode);
  const first = query.trim() ? groups[0]?.tools[0] : undefined;
  const hint = id + '-suggestion';
  return (
    <div
      id={id}
      className="side-tool-grid-legacy"
      onKeyDown={(event) => {
        if (!menuOwnsKey(event)) return;
        if (event.target instanceof HTMLInputElement) {
          if (event.key === 'Escape' && query) {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) setQuery('');
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat && first) choose(first.id);
            return;
          }
        }
        if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
        const choices = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>('input,button'),
        );
        const index = choices.indexOf(
          event.currentTarget.ownerDocument.activeElement as HTMLElement,
        );
        if (index < 0) return;
        event.preventDefault();
        event.stopPropagation();
        choices[
          (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length
        ]?.focus();
      }}
    >
      <label className="side-tool-search">
        <Icon name="search" size={16} />
        <input
          type="search"
          aria-label={t('查找工作区工具')}
          aria-describedby={first ? hint : undefined}
          placeholder={t('查找工具')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {first && (
        <p className="side-tool-suggestion" role="status" id={hint}>
          {t('按 Enter 打开“{name}”，按 ↑↓ 选择', { name: t(first.title) })}
        </p>
      )}
      {!groups.length && (
        <p className="side-muted" role="status">
          {t('没有匹配的工具，试试“文件”或“权限”。')}
        </p>
      )}
      {groups.map((group) => (
        <section key={t(group.name)}>
          <h2>{t(group.name)}</h2>
          <div className="side-tool-grid">
            {group.tools.map((tool) => (
              <button
                type="button"
                className="side-tool"
                data-suggested={first?.id === tool.id || undefined}
                key={tool.id}
                onClick={() => choose(tool.id)}
              >
                <Icon name={tool.icon} size={17} />
                <span>{t(tool.title)}</span>
                {tool.shortcut && <kbd aria-hidden="true">{tool.shortcut}</kbd>}
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
