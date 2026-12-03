import { BrowserPageActions } from './browser-page-actions.js';
import { useBrowserWorkspace } from '../../use-browser-workspace.js';
import { useId } from 'react';
import { Icon } from '../../icons.js';
import type { useSideLauncherController } from './side-launcher-controller.js';
export type SideLauncherViewProps = ReturnType<typeof useSideLauncherController>;
export function SideLauncherView({
  recent,
  pageId,
  task,
  onTool,
  onLegacy,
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
  tools,
  legacy,
  choose,
  openUrl,
}: SideLauncherViewProps) {
  const library = useBrowserWorkspace(page?.profile);
  return (
    <section className="side-launcher" aria-label="新标签页工具">
      <div className="side-browser-bar">
        <div className="side-browser-nav">
          <button
            type="button"
            className="side-browser-icon"
            aria-label="后退"
            disabled={!page?.canGoBack}
            onClick={() => void command('BACK')}
          >
            <Icon name="arrow-left" size={16} />
          </button>
          <button
            type="button"
            className="side-browser-icon"
            aria-label="前进"
            disabled={!page?.canGoForward}
            onClick={() => void command('FORWARD')}
          >
            <Icon name="arrow-right" size={16} />
          </button>
          <button
            type="button"
            className="side-browser-icon"
            aria-label={page?.loading ? '停止加载' : '重新加载'}
            disabled={!page}
            onClick={() => void command(page?.loading ? 'STOP' : 'RELOAD')}
          >
            <Icon name="refresh" size={16} />
          </button>
        </div>
        <form className="side-address" onSubmit={openUrl}>
          <Icon name="search" size={15} />
          <input
            id={'side-address-' + pageId}
            ref={addressInput}
            aria-label="输入网址"
            placeholder="输入网址"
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
              aria-label="在外部浏览器打开"
              onClick={openExternal}
            >
              <Icon name="external" size={16} />
            </button>
            <button
              type="button"
              className="side-browser-icon"
              aria-label="关闭网页"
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
              此次下载未获授权。
            </p>
          )}
          {page.error && (
            <p className="side-browser-status" role="alert">
              {page.error}
            </p>
          )}
          <div ref={setViewport} className="side-browser-viewport" aria-label="网页内容" />
        </>
      ) : (
        <SideLauncherTools
          {...{ recent, task, onTool, onLegacy, more, setMore, tools, legacy, choose }}
        />
      )}
    </section>
  );
}

type SideLauncherToolsProps = Pick<
  SideLauncherViewProps,
  'recent' | 'task' | 'onTool' | 'onLegacy' | 'more' | 'setMore' | 'tools' | 'legacy' | 'choose'
>;
function SideLauncherTools({
  recent,
  task,
  onTool,
  onLegacy,
  more,
  setMore,
  tools,
  legacy,
  choose,
}: SideLauncherToolsProps) {
  const menuId = useId();
  return (
    <div className="side-launcher-scroll">
      <h2>工具</h2>
      <div className="side-tool-grid">
        {tools.map((tool) => (
          <button type="button" key={tool.id} className="side-tool" onClick={() => choose(tool.id)}>
            <Icon name={tool.icon} size={18} />
            <span>{tool.title}</span>
            {tool.shortcut && <kbd>{tool.shortcut}</kbd>}
          </button>
        ))}
        <button
          type="button"
          className="side-tool"
          data-dock-back={more ? '' : undefined}
          aria-controls={menuId}
          aria-expanded={more}
          onClick={() => setMore((value) => !value)}
        >
          <Icon name="grid" size={18} />
          <span>更多工具...</span>
          <Icon name={more ? 'chevron' : 'chevron-down'} size={13} />
        </button>
      </div>
      {more && (
        <div id={menuId} className="side-tool-grid side-tool-grid-legacy">
          {legacy.map((tool) => (
            <button
              type="button"
              key={tool.id}
              className="side-tool"
              onClick={() =>
                tool.id === 'subagents' || tool.id === 'plan' || tool.id === 'sources'
                  ? onTool(tool.id)
                  : onLegacy(tool.id)
              }
            >
              <Icon name={tool.icon} size={18} />
              <span>{tool.title}</span>
            </button>
          ))}
        </div>
      )}
      <h2 className="side-recommend-title">推荐</h2>
      <div className="side-recommend-grid">
        <button type="button" onClick={() => onTool('changes')}>
          <span className="side-recommend-icon is-change">
            <Icon name="file-plus" size={22} />
          </span>
          <strong>查看本次变更</strong>
          <small>逐文件比较与撤销</small>
        </button>
        <button type="button" onClick={() => onLegacy('run')}>
          <span className="side-recommend-icon is-run">
            <Icon name="activity" size={22} />
          </span>
          <strong>运行记录</strong>
          <small>{task.run ? '查看推进与工具调用' : '还没有运行记录'}</small>
        </button>
        <button type="button" onClick={() => onTool('subagents')}>
          <span className="side-recommend-icon is-agent">
            <Icon name="cluster" size={22} />
          </span>
          <strong>子智能体</strong>
          <small>查看进展与结果</small>
        </button>
        <button type="button" onClick={() => onTool('sources')}>
          <span className="side-recommend-icon is-source">
            <Icon name="link" size={22} />
          </span>
          <strong>来源</strong>
          <small>项目、资料与附件</small>
        </button>
      </div>
      {recent}
    </div>
  );
}
