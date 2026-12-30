import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { McpServerView } from '../../../../../../packages/contracts/src/mcp-registry.js';
import type { DesktopSnapshot } from '../../../shared/types.js';
import { locale, t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { Button, IconButton } from '../../design/primitives.js';
import { SettingsPage, Segmented } from '../../ui/index.js';
import {
  type CatalogEntry,
  type ServerFilter,
  connectionSource,
  connectionState,
  grantStatus,
  indexServer,
  matchedPreset,
  matchServer,
  serverName,
} from './mcp-catalog.js';
import {
  type McpChats,
  type McpDirectory,
  useMcpDirectory,
  useMcpChats,
} from './mcp-controller.js';
import { mcpScopeDestination } from './mcp-scope.js';
import type { McpScopeIntent } from '../../integrations/mcp-scope.js';
import { McpInventory } from './mcp-tools.js';
import { IntegrationSearch, navigateIntegrationResults } from './integration-search.js';
import { McpEditor } from './mcp-editor.js';
import { McpPermissions, McpDisable, McpChatTarget, type GrantTarget } from './mcp-permissions.js';
import './mcp-settings.css';

type Detail =
  | { kind: 'configure'; server: McpServerView | null }
  | { kind: 'disable'; server: McpServerView }
  | { kind: 'grant'; server: McpServerView; target: GrantTarget };

type RowProps = {
  entry: CatalogEntry;
  locate?: McpScopeIntent | null;
  directory: McpDirectory;
  target: GrantTarget | null;
  show: (detail: Detail) => void;
  connections: () => void;
  permissions: () => void;
  credentials: boolean;
};

function McpActions({ entry, directory, target, show, connections, credentials }: RowProps) {
  const { server, eligible } = entry;
  const { config, status } = server;
  const name = serverName(server);
  const pending = directory.pending === config.id;
  const oauth = config.transport === 'streamable-http' && config.authentication === 'oauth';
  const auth = oauth && status === 'AUTH_REQUIRED';
  const waiting = directory.oauth?.serverId === config.id;
  const disabled = !!directory.pending || directory.loading || directory.loadFailed || waiting;
  const configure = () => show({ kind: 'configure', server });
  if (target && (eligible.length || target.grant?.status === 'ACTIVE')) {
    return (
      <Button disabled={disabled} onClick={() => show({ kind: 'grant', server, target })}>
        {!eligible.length
          ? t('撤回授权')
          : grantStatus(server, target.grant) === 'current'
            ? t('管理授权')
            : t('选择工具')}
      </Button>
    );
  }
  if (target)
    return (
      <Button disabled={disabled} onClick={connections}>
        {t('前往连接设置')}
      </Button>
    );
  if (status === 'DISABLED')
    return (
      <Button onClick={configure} disabled={disabled}>
        {t('重新连接')}
      </Button>
    );
  if (status === 'AUTH_REQUIRED' && !oauth)
    return (
      <Button onClick={configure} disabled={disabled}>
        {matchedPreset(config)?.config.id === 'github' ? t('连接 GitHub') : t('配置')}
      </Button>
    );
  return (
    <>
      {auth || waiting ? (
        <Button
          busy={pending || waiting}
          disabled={disabled || !!directory.oauth || !credentials}
          title={credentials ? undefined : t('当前后台无法保存访问令牌。')}
          onClick={() => void directory.authorize(server)}
        >
          {waiting ? t('等待浏览器授权') : t('连接账户')}
        </Button>
      ) : (
        <IconButton
          label={t('刷新 {name} 的工具目录', { name })}
          disabled={disabled}
          aria-busy={pending}
          onClick={() => void directory.refresh(server)}
        >
          <Icon name="refresh" size={16} running={pending} />
        </IconButton>
      )}
      <Button onClick={configure} disabled={disabled}>
        {status === 'READY' && server.catalog?.tools.length && !eligible.length
          ? t('开放工具')
          : t('配置')}
      </Button>
    </>
  );
}

function accessText({ entry, target }: RowProps) {
  if (!target) return connectionState(entry.server);
  const state = grantStatus(entry.server, target.grant);
  if (state === 'current')
    return t('已授权 {count} 个工具', { count: target.grant!.allowedTools.length });
  if (state === 'changed') return t('授权已失效');
  if (state === 'unavailable') return t('授权暂不可用');
  if (entry.server.status !== 'READY') return connectionState(entry.server);
  return entry.eligible.length ? t('未授权') : t('服务尚无可用工具');
}

function McpRow(props: RowProps) {
  const { entry, target, directory, show } = props;
  const { server, tools, matches, eligible } = entry;
  const { config, checkedAt, status, lastError } = server;
  const name = serverName(server);
  const details = useId();
  const summary = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [hiddenMatches, setHiddenMatches] = useState<typeof matches | null>(null);
  useLayoutEffect(() => {
    if (props.locate?.serverId !== config.id) return;
    setOpen(true);
    summary.current?.focus({ preventScroll: true });
    summary.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [config.id, props.locate]);
  const expanded = matches.length ? hiddenMatches !== matches : open;
  const busy =
    !!directory.pending ||
    directory.loading ||
    directory.loadFailed ||
    directory.oauth?.serverId === config.id;
  const active = grantStatus(server, target?.grant) === 'current';
  const checked =
    checkedAt &&
    new Date(checkedAt).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' });
  const oauth = config.transport === 'streamable-http' && config.authentication === 'oauth';
  return (
    <li className="mcp-entry" aria-label={name}>
      <div className="mcp-entry-header">
        <button
          ref={summary}
          data-catalog-result
          className="mcp-summary"
          aria-expanded={expanded}
          aria-controls={details}
          onClick={() =>
            matches.length ? setHiddenMatches(expanded ? matches : null) : setOpen(!expanded)
          }
        >
          <Icon name="chevron" size={15} />
          <span className="mcp-copy">
            <span className="mcp-title">
              <strong>{name}</strong>
              <span data-state={target && !active && status === 'READY' ? 'neutral' : status}>
                {accessText(props)}
              </span>
              {matches.length > 0 ? (
                <span>{t('匹配 {count} 个工具', { count: matches.length })}</span>
              ) : (
                !target &&
                status === 'READY' && (
                  <span>{t('{count} 个工具可授权', { count: eligible.length })}</span>
                )
              )}
            </span>
            <span className="mcp-source">
              <span>{connectionSource(server)}</span>
              {!target && <span>{entry.scope}</span>}
            </span>
          </span>
        </button>
        <div className="mcp-row-actions">
          <McpActions
            {...props}
            connections={() => {
              summary.current?.focus();
              setOpen(true);
              props.connections();
            }}
          />
        </div>
      </div>
      <div id={details} className="mcp-detail" hidden={!expanded}>
        {expanded && (
          <>
            {status !== 'READY' && tools.length > 0 && (
              <p className="mcp-note">{t('当前无法调用。以下仅为配置或上次检查的记录。')}</p>
            )}
            {status === 'UNREACHABLE' &&
              !matchedPreset(config) &&
              (config.transport === 'stdio' || config.transport === 'streamable-http') && (
                <p className="mcp-note">
                  {t('请检查服务地址或本机程序。若服务要求指定协议版本，请在配置中选择后重试。')}
                </p>
              )}
            {status === 'READY' && !eligible.length && !!server.catalog?.tools.length && (
              <p>{t('已发现工具。请在服务配置中选择要开放的工具。')}</p>
            )}
            {tools.length ? (
              <McpInventory
                config={config}
                tools={matches.length ? matches : tools}
                ready={status === 'READY'}
                granted={target ? (active ? target.grant!.allowedTools : []) : undefined}
              />
            ) : status === 'READY' ? (
              <p>{t('服务尚无可用工具')}</p>
            ) : status !== 'UNREACHABLE' ? (
              <p className="mcp-note">{t('连接并检查服务后可查看工具目录。')}</p>
            ) : null}
            <div className="mcp-detail-footer">
              <span>
                {checked && (
                  <time dateTime={checkedAt!}>{t('上次检查 {time}', { time: checked })}</time>
                )}
                {lastError && <code>{lastError}</code>}
              </span>
              {!target && status !== 'DISABLED' && (
                <>
                  {eligible.length > 0 && (
                    <Button variant="ghost" disabled={busy} onClick={props.permissions}>
                      {t('为对话选择工具')}
                    </Button>
                  )}
                  {oauth && status !== 'AUTH_REQUIRED' && (
                    <Button
                      variant="ghost"
                      disabled={busy || !!directory.oauth || !props.credentials}
                      onClick={() => void directory.authorize(server)}
                    >
                      {t('重新连接账户')}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => show({ kind: 'disable', server })}
                  >
                    {t('停用')}
                  </Button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </li>
  );
}

function McpFilters({
  access,
  query,
  setQuery,
  filter,
  setFilter,
  reload,
  loading,
}: {
  access: boolean;
  query: string;
  setQuery: (value: string) => void;
  filter: ServerFilter;
  setFilter: (value: ServerFilter) => void;
  reload: () => void;
  loading: boolean;
}) {
  return (
    <div className="mcp-filter">
      <IntegrationSearch
        results
        label={t('搜索服务、工具或说明')}
        value={query}
        onChange={setQuery}
      />
      <select
        aria-label={t('筛选服务状态')}
        value={filter}
        onChange={(event) => setFilter(event.currentTarget.value as ServerFilter)}
      >
        <option value="all">{t('全部状态')}</option>
        {access && <option value="granted">{t('有对话授权')}</option>}
        <option value="connected">{t('已连接')}</option>
        <option value="attention">{t('需要处理')}</option>
        <option value="disabled">{t('已停用')}</option>
      </select>
      <IconButton label={t('重新加载服务列表')} disabled={loading} onClick={reload}>
        <Icon name="refresh" size={16} running={loading} />
      </IconButton>
    </div>
  );
}

function McpDetail({
  detail,
  titles,
  directory,
  credentials,
  accept,
  review,
  close,
}: {
  detail: Detail;
  titles: ReadonlyMap<string, string>;
  directory: McpDirectory;
  credentials: boolean;
  accept: ReturnType<typeof useMcpChats>['accept'];
  review: () => void;
  close: () => void;
}) {
  const common = { directory, onClose: close };
  switch (detail.kind) {
    case 'configure':
      return <McpEditor editing={detail.server} credentials={credentials} {...common} />;
    case 'disable':
      return <McpDisable server={detail.server} {...common} />;
    case 'grant':
      return (
        <McpPermissions
          server={detail.server}
          target={{
            ...detail.target,
            title: titles.get(detail.target.taskId) ?? detail.target.title,
          }}
          accept={accept}
          review={review}
          {...common}
        />
      );
  }
}

function McpFeedback({
  directory,
  showError,
  reload,
}: {
  directory: McpDirectory;
  showError: boolean;
  reload: () => void;
}) {
  const { loadFailed, loading, error, message, servers } = directory;
  return (
    <>
      {loadFailed && (
        <div className="mcp-feedback">
          <p role="alert">
            {servers?.length
              ? t('服务列表刷新失败。下方显示上次结果，重试成功后可继续操作。')
              : t('未能读取服务列表。')}
          </p>
          <Button disabled={loading} onClick={reload}>
            {t('重试')}
          </Button>
        </div>
      )}
      {error && showError && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {loading && !servers && <p role="status">{t('正在读取服务列表…')}</p>}
    </>
  );
}

function McpRows({
  chats,
  query,
  filter,
  reset,
  ...row
}: Omit<RowProps, 'entry' | 'target'> & {
  chats: ReturnType<typeof useMcpChats> | null;
  query: string;
  filter: ServerFilter;
  reset: () => void;
}) {
  const { servers, loading } = row.directory;
  const grants = chats?.grants;
  const language = locale();
  const catalog = useMemo(() => servers?.map(indexServer) ?? [], [servers, language]);
  const byServer = useMemo(
    () => new Map(grants?.map((grant) => [grant.serverId, grant])),
    [grants],
  );
  const entries = useMemo(
    () =>
      catalog
        .map((index) => matchServer(index, query, filter, byServer.get(index.server.config.id)))
        .filter((entry) => entry !== null),
    [catalog, query, filter, byServer],
  );
  if (
    !servers ||
    (!servers.length && row.directory.loadFailed) ||
    (chats && (!chats.taskId || !grants))
  )
    return null;
  if (!entries.length)
    return (
      <div className="mcp-feedback">
        <p role="status">
          {filter === 'granted' && !query.trim()
            ? t('此对话暂无已授权的服务。')
            : servers.length
              ? t('没有匹配的服务或工具。')
              : t('尚未添加服务。')}
        </p>
        {!servers.length && chats && <Button onClick={row.connections}>{t('前往连接设置')}</Button>}
        {!!servers.length && (
          <Button onClick={reset}>
            {filter === 'granted' && !query.trim() ? t('查看全部服务') : t('清除筛选')}
          </Button>
        )}
      </div>
    );
  return (
    <ul className="mcp-list" aria-label={chats ? t('对话授权') : t('服务连接')} aria-busy={loading}>
      {entries.map((entry) => {
        const id = entry.server.config.id;
        const target = chats
          ? {
              taskId: chats.taskId,
              title: chats.chats.get(chats.taskId)!,
              query: entry.pickerQuery,
              grant: byServer.get(id),
            }
          : null;
        return <McpRow key={id} entry={entry} target={target} {...row} />;
      })}
    </ul>
  );
}

type ScopeRequest = {
  mcpScope?: McpScopeIntent | null;
  onMcpScopeHandled?: (intent: McpScopeIntent) => void;
};

function useScopeLocation(
  { mcpScope, onMcpScopeHandled }: ScopeRequest,
  activeTaskId: string | null,
  chats: McpChats | null,
  directory: McpDirectory,
) {
  const [handled, setHandled] = useState<McpScopeIntent | null>(null);
  const [changed, setChanged] = useState(false);
  const request = mcpScope && mcpScope !== handled ? mcpScope : null;
  const status = request ? mcpScopeDestination(request, activeTaskId, chats, directory) : null;
  const finish = (warn: boolean) => {
    if (!request) return;
    setHandled(request);
    setChanged(warn);
    onMcpScopeHandled?.(request);
  };
  const complete = useEffectEvent(finish);
  useEffect(() => {
    if (status && status !== 'waiting') complete(status === 'changed');
  }, [request, status]);
  return {
    locate: status === 'verified' ? request : null,
    changed: changed && chats?.taskId === handled?.taskId,
    // Explicit navigation always wins over a delayed response.
    cancel: request ? () => finish(false) : undefined,
    clear: () => setChanged(false),
  };
}

export function McpSettings({
  snapshot,
  activeTaskId = null,
  ...request
}: ScopeRequest & {
  snapshot: DesktopSnapshot | null;
  activeTaskId?: string | null;
}) {
  const [view, setView] = useState<'servers' | 'access'>(
    activeTaskId && request.mcpScope?.taskId === activeTaskId ? 'access' : 'servers',
  );
  const [detail, setDetail] = useState<Detail | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ServerFilter>('all');
  const chatPanel = useRef<HTMLDivElement>(null);
  const directory = useMcpDirectory();
  const { loading, loadFailed, pending, clear } = directory;
  const access = view === 'access';
  const chats = useMcpChats(access, snapshot, activeTaskId);
  const scope = useScopeLocation(request, activeTaskId, access ? chats : null, directory);
  const { taskId } = chats;
  useEffect(clear, [clear, taskId]);
  const switchView = (value: typeof view) => {
    scope.clear();
    clear();
    if (value === 'servers' && filter === 'granted') setFilter('all');
    setView(value);
  };
  const credentials = snapshot?.capabilities.credentials === true;
  const show = (next: Detail) => {
    scope.clear();
    directory.clear();
    setDetail(next);
  };
  const close = () => {
    if (!pending) setDetail(null);
  };
  const reset = () => {
    setQuery('');
    setFilter('all');
  };
  const reload = () => {
    scope.clear();
    directory.clear();
    void directory.reload();
    if (access) chats.reload();
  };
  // A revoked grant can remove the row that opened the dialog. Wait for
  // React to remove the focus trap and mount the target before restoring focus.
  const focusTarget = useRef(false);
  useLayoutEffect(() => {
    if (!focusTarget.current || detail || !access) return;
    focusTarget.current = false;
    const panel = chatPanel.current;
    (panel?.querySelector<HTMLSelectElement>('select:enabled') ?? panel)?.focus();
  }, [access, detail]);
  return (
    <SettingsPage className="st-mcp" title={t('MCP 服务')}>
      <div
        className="mcp-content"
        onKeyDown={navigateIntegrationResults}
        onPointerDownCapture={scope.cancel}
        onKeyDownCapture={scope.cancel}
      >
        <div className="mcp-toolbar">
          <Segmented
            label={t('MCP 视图')}
            options={[
              { value: 'servers', label: t('服务连接') },
              { value: 'access', label: t('对话授权') },
            ]}
            value={view}
            onChange={switchView}
          />
          {!access && (
            <Button
              onClick={() => show({ kind: 'configure', server: null })}
              disabled={loading || loadFailed || !!pending}
            >
              <Icon name="plus" size={15} />
              {t('添加自定义 MCP')}
            </Button>
          )}
        </div>
        {access ? (
          <McpChatTarget chats={chats} panel={chatPanel} />
        ) : (
          <p className="mcp-note">{t('连接后，可在「对话授权」中为单个对话选择工具。')}</p>
        )}
        {(!access || taskId) && (
          <McpFilters
            access={access}
            query={query}
            setQuery={setQuery}
            filter={filter}
            setFilter={setFilter}
            reload={reload}
            loading={loading || !!pending}
          />
        )}
        <McpFeedback directory={directory} showError={!detail} reload={reload} />
        {scope.changed && <p role="alert">{t('此对话的服务或授权已变化。请核对当前列表。')}</p>}
        <McpRows
          locate={scope.locate}
          chats={access ? chats : null}
          query={query}
          filter={filter}
          reset={reset}
          directory={directory}
          show={show}
          credentials={credentials}
          connections={() => switchView('servers')}
          permissions={() => {
            focusTarget.current = true;
            switchView('access');
          }}
        />
      </div>
      {detail && (
        <McpDetail
          detail={detail}
          titles={chats.chats}
          directory={directory}
          credentials={credentials}
          accept={(grant) => {
            focusTarget.current = filter === 'granted' && grant.status === 'REVOKED';
            chats.accept(grant);
          }}
          review={() => {
            focusTarget.current = true;
            close();
            reload();
          }}
          close={close}
        />
      )}
    </SettingsPage>
  );
}
