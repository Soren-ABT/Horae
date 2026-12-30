import { useRef, useState } from 'react';
import { IntegrationSearch, navigateIntegrationResults } from './integration-search.js';
import { Button } from '../../design/primitives.js';
import { t } from '../../i18n.js';
import { defaultScope, filterTools, type CatalogTool } from './mcp-catalog.js';
import type { ExternalMcpConfig } from '../../../../../../packages/contracts/src/external-mcp.js';

function McpToolName({ tool }: { tool: CatalogTool }) {
  return (
    <span className="mcp-tool-copy">
      <code dir="auto">{tool.name}</code>
      {tool.summary && <span dir="auto">{tool.summary}</span>}
    </span>
  );
}

export function McpInventory({
  config,
  tools,
  granted,
  ready,
}: {
  config: ExternalMcpConfig;
  tools: CatalogTool[];
  granted?: string[] | undefined;
  ready: boolean;
}) {
  const access = ready && granted?.length ? new Set(granted) : null;
  const active = (tool: CatalogTool) => tool.listed && tool.permitted && !!access?.has(tool.name);
  // Keep the chat's actual tools visible at the top of a long inventory.
  // The editable picker and the original catalog keep their own ordering.
  const inventory = access
    ? [...tools.filter(active), ...tools.filter((tool) => !active(tool))]
    : tools;
  return (
    <ul className="mcp-tool-list" aria-label={t('查看服务提供的工具')}>
      {inventory.map((tool) => (
        <li key={tool.name}>
          <McpToolName tool={tool} />
          <span className="mcp-tool-scope" data-granted={active(tool) || undefined}>
            {tool.appOnly && <span>{t('仅限应用')}</span>}
            {!ready || !tool.listed
              ? t('未核实')
              : !tool.permitted
                ? t('未开放')
                : granted
                  ? active(tool)
                    ? t('已授权')
                    : t('未授权')
                  : defaultScope(config, [tool.name])}
          </span>
        </li>
      ))}
    </ul>
  );
}

type ToolPickerProps = {
  tools: CatalogTool[];
  selected: string[];
  onChange: (names: string[]) => void;
  busy: boolean;
  initialQuery?: string;
};

export function McpToolPicker({ tools, selected, onChange, busy, initialQuery }: ToolPickerProps) {
  const picker = useRef<HTMLDivElement>(null);
  const [allQuery, setAllQuery] = useState(initialQuery ?? '');
  const [chosenQuery, setChosenQuery] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const query = onlySelected ? chosenQuery : allQuery;
  const selection = new Set(selected);
  const shown = filterTools(
    onlySelected ? tools.filter((tool) => selection.has(tool.name)) : tools,
    query,
  );
  const allChecked = shown.length > 0 && shown.every((tool) => selection.has(tool.name));
  const next = new Set(selection);
  for (const tool of shown) {
    if (allChecked) next.delete(tool.name);
    else next.add(tool.name);
  }
  const filtered = !!query.trim() || onlySelected;
  const limit = 64;
  return (
    <div className="mcp-picker" ref={picker} onKeyDown={navigateIntegrationResults}>
      <IntegrationSearch
        results
        label={t('搜索工具名称或说明')}
        value={query}
        initialFocus={initialQuery !== undefined}
        onChange={onlySelected ? setChosenQuery : setAllQuery}
        disabled={busy}
      />
      <div className="mcp-picker-actions">
        <Button
          size="sm"
          variant="ghost"
          aria-pressed={onlySelected}
          disabled={busy}
          onClick={() => {
            setChosenQuery('');
            setOnlySelected(!onlySelected);
          }}
        >
          {t('只看已选（{count}）', { count: selection.size })}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!shown.length || busy || next.size > limit}
          onClick={() => onChange([...next])}
        >
          {allChecked
            ? filtered
              ? t('取消选中当前结果')
              : t('取消全选')
            : filtered
              ? t('选中当前结果')
              : t('全选')}
        </Button>
      </div>
      {tools.length > limit && <small>{t('最多可选择 64 个工具。')}</small>}
      {shown.length ? (
        <ul className="mcp-tool-list" aria-label={t('选择工具')}>
          {shown.map((tool) => (
            <li key={tool.name}>
              <label>
                <input
                  type="checkbox"
                  data-catalog-result
                  aria-label={tool.name}
                  aria-description={[
                    tool.summary,
                    tool.appOnly && t('仅限应用'),
                    !tool.listed && t('未核实'),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  checked={selection.has(tool.name)}
                  disabled={busy || (selection.size >= limit && !selection.has(tool.name))}
                  onChange={(event) => {
                    if (event.currentTarget.checked) selection.add(tool.name);
                    else {
                      selection.delete(tool.name);
                      if (onlySelected) {
                        const row = event.currentTarget.closest('li');
                        const neighbor = row?.nextElementSibling ?? row?.previousElementSibling;
                        const fallback =
                          picker.current?.querySelector<HTMLInputElement>('input[type="search"]');
                        (neighbor?.querySelector('input') ?? fallback)?.focus();
                      }
                    }
                    onChange([...selection]);
                  }}
                />
                <McpToolName tool={tool} />
                {(tool.appOnly || !tool.listed) && (
                  <span className="mcp-tool-scope">
                    {tool.appOnly ? t('仅限应用') : t('未核实')}
                  </span>
                )}
              </label>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status">
          {onlySelected && !selected.length ? t('尚未选择工具') : t('没有匹配的工具')}
        </p>
      )}
    </div>
  );
}
