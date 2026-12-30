import { t } from './i18n.js';
import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './icons.js';
import type { SearchPaletteModel } from './search-palette-controller.js';
import { type SearchQueryContext, type ResultRow } from './search-palette-types.js';
import { SearchResultRow } from './search-result-row.js';
import { SearchCategories } from './search-categories.js';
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
        aria-label={t('搜索与命令')}
      >
        <SearchPaletteInput {...model} />
        <SearchCategories
          category={model.category}
          changeCategory={model.changeCategory}
          focusQuery={() => model.input.current?.focus({ preventScroll: true })}
        />
        {model.category === 'messages' && <SearchMessageFilters {...model} />}
        <SearchPaletteResults {...model} />
        <footer className="search-palette-footer" aria-hidden="true">
          <span>
            <kbd>↑ ↓</kbd> {t('选择')}
          </span>
          <span>
            <kbd>Enter</kbd> {t('打开')}
          </span>
          <span>
            <kbd>Esc</kbd> {t('关闭')}
          </span>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

function SearchPaletteInput({
  input,
  highlighted,
  id,
  category,
  query,
  search,
  totalHits,
  changeQuery,
  clearQuery,
  dismiss,
}: Pick<
  SearchPaletteModel,
  | 'input'
  | 'highlighted'
  | 'id'
  | 'category'
  | 'query'
  | 'search'
  | 'totalHits'
  | 'changeQuery'
  | 'clearQuery'
  | 'dismiss'
>) {
  return (
    <header className="search-palette-input-row">
      <Icon name="search" size={18} />
      <input
        ref={input}
        type="search"
        aria-label={t('搜索 Horae：聊天、项目、资料与命令')}
        aria-controls={`${id}-results`}
        aria-description={
          highlighted && t('按 Enter 打开“{name}”，按 ↑↓ 选择', { name: highlighted.label })
        }
        placeholder={category === 'commands' ? t('查找操作') : t('搜索 Horae')}
        value={query}
        maxLength={256}
        onChange={(event) => changeQuery(event.target.value)}
      />
      {query && (
        <button
          type="button"
          className="search-clear"
          aria-label={t('清除搜索')}
          onClick={clearQuery}
        >
          {t('清除')}
        </button>
      )}
      {search.length > 0 && (
        <span
          className="search-count"
          aria-live="polite"
          aria-label={t('{count} 个结果', { count: totalHits })}
        >
          {totalHits}
        </span>
      )}
      <button
        type="button"
        className="search-close"
        aria-label={t('关闭搜索')}
        onClick={() => dismiss()}
      >
        <Icon name="close" size={17} />
      </button>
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
    <div className="search-message-filters" role="group" aria-label={t('当前对话筛选')}>
      <label>
        {t('发言者')}
        <select
          aria-label={t('消息发言者')}
          value={messageRole}
          onChange={(event) => changeRole(event.target.value as SearchQueryContext['role'])}
        >
          <option value="all">{t('全部发言者')}</option>
          <option value="user">{t('用户')}</option>
          <option value="assistant">{t('助手')}</option>
        </select>
      </label>
      <label>
        {t('版本范围')}
        <select
          aria-label={t('消息版本范围')}
          value={messageHistory}
          onChange={(event) => changeHistory(event.target.value as SearchQueryContext['history'])}
        >
          <option value="all">{t('包含历史正文')}</option>
          <option value="current-at-start">{t('搜索开始时的当前版本')}</option>
        </select>
      </label>
    </div>
  );
}

function SearchPaletteResults(model: SearchPaletteModel) {
  const results = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [model.category, model.search]);
  const renderRow = (row: ResultRow) => (
    <SearchResultRow
      key={row.key}
      row={row}
      selectedKey={model.highlighted?.key ?? null}
      setSelectedKey={model.setSelectedKey}
      dismiss={model.dismiss}
    />
  );
  return (
    <div className="search-palette-results" id={`${model.id}-results`} ref={results}>
      {model.allEmpty && (
        <p className="search-group-note" role="status">
          {t('没有匹配的结果')}
        </p>
      )}
      {(model.category === 'all' || model.category === 'commands') &&
        model.commandRows.length > 0 && (
          <section className="search-result-group" aria-label={t('快捷操作')}>
            <header>
              <h2>{t('快捷操作')}</h2>
              {model.category === 'all' && model.commandCount > model.commandRows.length && (
                <button
                  type="button"
                  className="search-all-commands"
                  onClick={() => {
                    model.changeCategory('commands');
                    model.input.current?.focus({ preventScroll: true });
                  }}
                >
                  {t('全部操作')} <Icon name="chevron" size={13} />
                </button>
              )}
            </header>
            {model.commandRows.map(renderRow)}
            {model.category === 'commands' && model.commandRows.length < model.commandCount && (
              <div className="search-group-more">
                <button type="button" onClick={model.moreCommands}>
                  {t('显示更多操作')}
                </button>
              </div>
            )}
          </section>
        )}
      {model.category === 'commands' && model.commandRows.length === 0 && (
        <p className="search-group-note">{t('没有匹配的操作')}</p>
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
        <p className="search-group-note">{t('打开聊天后，就能在这里查找这段对话中的文字。')}</p>
      )}
    </div>
  );
}
