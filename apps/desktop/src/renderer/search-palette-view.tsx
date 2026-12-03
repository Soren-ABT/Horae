import { createPortal } from 'react-dom';
import { Icon } from './icons.js';
import type { SearchPaletteModel } from './search-palette-controller.js';
import {
  categoryOrder,
  labels,
  type SearchQueryContext,
  type ResultRow,
} from './search-palette-types.js';
import { SearchResultRow } from './search-result-row.js';
import { SearchMessageGroup } from './search-message-group.js';
import { SearchMetadataGroup } from './search-metadata-group.js';
import { searchPaletteKeyDown } from './search-palette-keyboard.js';

export function SearchPaletteView(model: SearchPaletteModel) {
  return createPortal(
    <div
      className="search-palette-overlay"
      data-search-palette-open
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) model.dismiss();
      }}
      onKeyDownCapture={(event) => searchPaletteKeyDown(event, model)}
    >
      <div
        ref={model.panel}
        className="search-palette"
        role="dialog"
        aria-modal="true"
        aria-label="搜索与命令"
      >
        <SearchPaletteInput {...model} />
        {model.category === 'messages' && <SearchMessageFilters {...model} />}
        <SearchPaletteResults {...model} />
        <footer className="search-palette-footer">
          <div className="search-categories" role="group" aria-label="搜索分类">
            {categoryOrder.map((value) => (
              <button
                type="button"
                key={value}
                aria-pressed={model.category === value}
                onClick={() => model.changeCategory(value)}
              >
                {labels[value]}
              </button>
            ))}
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

function SearchPaletteInput({
  input,
  query,
  search,
  totalHits,
  changeQuery,
  clearQuery,
}: Pick<
  SearchPaletteModel,
  'input' | 'query' | 'search' | 'totalHits' | 'changeQuery' | 'clearQuery'
>) {
  return (
    <header className="search-palette-input-row">
      <Icon name="search" size={18} />
      <input
        ref={input}
        type="search"
        aria-label="搜索 Horae：聊天、项目、资料与命令"
        placeholder="搜索 Horae"
        value={query}
        maxLength={256}
        onChange={(event) => changeQuery(event.target.value)}
      />
      {query && (
        <button type="button" className="search-clear" aria-label="清除搜索" onClick={clearQuery}>
          ×
        </button>
      )}
      {search.length > 0 && (
        <span className="search-count" aria-live="polite" aria-label={`${totalHits} 个结果`}>
          {totalHits}
        </span>
      )}
    </header>
  );
}

function SearchMessageFilters({
  messageRole,
  messageHistory,
  changeRole,
  changeHistory,
}: Pick<SearchPaletteModel, 'messageRole' | 'messageHistory' | 'changeRole' | 'changeHistory'>) {
  return (
    <div className="search-message-filters" role="group" aria-label="当前对话筛选">
      <label>
        发言者
        <select
          aria-label="消息发言者"
          value={messageRole}
          onChange={(event) => changeRole(event.target.value as SearchQueryContext['role'])}
        >
          <option value="all">全部发言者</option>
          <option value="user">用户</option>
          <option value="assistant">助手</option>
        </select>
      </label>
      <label>
        版本范围
        <select
          aria-label="消息版本范围"
          value={messageHistory}
          onChange={(event) => changeHistory(event.target.value as SearchQueryContext['history'])}
        >
          <option value="all">包含历史正文</option>
          <option value="current-at-start">搜索开始时的当前版本</option>
        </select>
      </label>
    </div>
  );
}

function SearchPaletteResults(model: SearchPaletteModel) {
  const renderRow = (row: ResultRow) => (
    <SearchResultRow
      key={row.key}
      row={row}
      selectedKey={model.selectedKey}
      setSelectedKey={model.setSelectedKey}
      dismiss={model.dismiss}
    />
  );
  return (
    <div className="search-palette-results" id={`${model.id}-results`}>
      {model.allEmpty && (
        <p className="search-group-note" role="status">
          没有匹配的结果
        </p>
      )}
      {(model.category === 'all' || model.category === 'commands') &&
        model.commandRows.length > 0 && (
          <section className="search-result-group" aria-label="快捷操作">
            <header>
              <h2>快捷操作</h2>
            </header>
            {model.commandRows.map(renderRow)}
            {model.category === 'commands' && model.commandRows.length < model.commandCount && (
              <div className="search-group-more">
                <button type="button" onClick={model.moreCommands}>
                  显示更多操作
                </button>
              </div>
            )}
          </section>
        )}
      {model.category === 'commands' && model.commandRows.length === 0 && (
        <p className="search-group-note">没有匹配的操作</p>
      )}
      {model.shownDomains.map((domain) =>
        domain === 'messages' ? (
          <SearchMessageGroup
            key="messages"
            combined={model.category === 'all'}
            messages={model.messages}
            messageTaskId={model.messageTaskId}
            search={model.search}
            messageNextSequence={model.messageNextSequence}
            renderRow={renderRow}
            onLoad={model.loadMessages}
          />
        ) : (
          <SearchMetadataGroup
            key={domain}
            domain={domain}
            group={model.groups[domain]}
            category={model.category}
            scope={model.scope}
            fileScopeStatus={model.fileScopeStatus}
            props={model}
            renderRow={renderRow}
            onLoad={(cursor) => model.load(domain, cursor)}
          />
        ),
      )}
      {model.category === 'messages' && !model.messageTaskId && (
        <p className="search-group-note">请先打开一个已确认的对话；此处不会搜索其他任务。</p>
      )}
    </div>
  );
}
