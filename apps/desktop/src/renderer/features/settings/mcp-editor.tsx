import { useId, useRef, useState } from 'react';
import type { ExternalMcpConfig } from '../../../../../../packages/contracts/src/external-mcp.js';
import type { McpServerView } from '../../../../../../packages/contracts/src/mcp-registry.js';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { Button, Dialog } from '../../design/primitives.js';
import {
  serverName,
  serverTools,
  matchedPreset,
  defaultScope,
  pluginSource,
} from './mcp-catalog.js';
import {
  bearerEndpoint,
  canKeepToken,
  connectionProtocol,
  newConnection,
  parseDraft,
  serverChange,
  toolPreview,
  type EditorDraft,
} from './mcp-editor-state.js';
import type { McpDirectory } from './mcp-controller.js';
import { McpToolPicker } from './mcp-tools.js';

type Fields = {
  config: ExternalMcpConfig;
  editing: McpServerView | null;
  change: (config: ExternalMcpConfig) => void;
  busy: boolean;
};

function ProtocolField({ config, busy, change }: Omit<Fields, 'editing'>) {
  const field = connectionProtocol(config);
  if (!field) return null;
  return (
    <details className="mcp-protocol">
      <summary>
        <Icon name="chevron" size={15} />
        <span>{t('MCP 协议版本')}</span>
        <span>{field.current || t('自动协商')}</span>
      </summary>
      <select
        aria-label={t('MCP 协议版本')}
        disabled={busy}
        value={field.current}
        onChange={(event) => change(field.select(event.currentTarget.value))}
      >
        <option value="">{t('自动协商')}</option>
        {field.options.map((version) => (
          <option value={version} key={version}>
            {version}
          </option>
        ))}
      </select>
      <small>{t('仅在服务要求时指定版本。协商结果与指定版本不符时，连接会停止。')}</small>
    </details>
  );
}

function ConnectionFields({ config, editing, change, busy }: Fields) {
  const previous = useRef<ExternalMcpConfig | null>(null);
  const preset = !!matchedPreset(config) && !!editing;
  if (preset || config.transport === 'builtin' || config.transport === 'plugin') {
    return (
      <p className="mcp-note">
        {config.id} · {config.transport === 'plugin' && pluginSource(config) + ' · '}
        {defaultScope(config, config.permittedTools, editing?.status === 'READY')}
      </p>
    );
  }
  return (
    <>
      <div className="mcp-field-pair">
        <label>
          {t('服务 ID')}
          <input
            required
            data-initial-focus={editing ? undefined : true}
            value={config.id}
            disabled={!!editing || busy}
            placeholder="my-mcp"
            maxLength={128}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => change({ ...config, id: event.currentTarget.value })}
          />
        </label>
        <label>
          {t('传输方式')}
          <select
            value={config.transport}
            disabled={busy || !!editing}
            onChange={(event) => {
              const transport = event.currentTarget.value === 'stdio' ? 'stdio' : 'streamable-http';
              const prior = previous.current;
              previous.current = config;
              change(
                prior?.transport === transport
                  ? { ...prior, id: config.id }
                  : newConnection(config.id, transport),
              );
            }}
          >
            <option value="streamable-http">Streamable HTTP</option>
            <option value="stdio">{t('本地进程 · stdio')}</option>
          </select>
        </label>
      </div>
      {config.transport === 'streamable-http' ? (
        <>
          <label>
            {t('服务地址')}
            <input
              type="url"
              required
              value={config.endpoint}
              disabled={busy}
              maxLength={2048}
              autoComplete="off"
              spellCheck={false}
              placeholder="https://example.org/mcp"
              onChange={(event) => change({ ...config, endpoint: event.currentTarget.value })}
            />
          </label>
          <label>
            {t('认证方式')}
            <select
              value={config.authentication}
              disabled={busy}
              onChange={(event) => {
                const { oauthClient: _client, ...base } = config;
                change({
                  ...base,
                  authentication: event.currentTarget.value as typeof config.authentication,
                });
              }}
            >
              <option value="none">{t('无需认证')}</option>
              <option value="bearer">Bearer</option>
              <option value="oauth">OAuth</option>
            </select>
          </label>
        </>
      ) : (
        <>
          <label>
            {t('可执行程序的绝对路径')}
            <input
              required
              value={config.command}
              disabled={busy}
              spellCheck={false}
              onChange={(event) => change({ ...config, command: event.currentTarget.value })}
            />
          </label>
          <label>
            {t('启动参数，每行一项')}
            <textarea
              rows={3}
              value={config.args.join('\n')}
              disabled={busy}
              spellCheck={false}
              onChange={(event) =>
                change({
                  ...config,
                  args: event.currentTarget.value ? event.currentTarget.value.split('\n') : [],
                })
              }
            />
          </label>
          <label>
            {t('工作目录（可选）')}
            <input
              value={config.cwd ?? ''}
              disabled={busy}
              spellCheck={false}
              onChange={(event) => {
                const { cwd: _cwd, ...base } = config;
                change(
                  event.currentTarget.value ? { ...base, cwd: event.currentTarget.value } : base,
                );
              }}
            />
          </label>
        </>
      )}
      <ProtocolField config={config} busy={busy} change={change} />
    </>
  );
}

function ToolFields({ config, editing, change, busy }: Fields) {
  const preview = toolPreview(config, editing);
  const tools = serverTools(preview);
  if (!tools.length) {
    return <small>{t('可先连接以发现工具。默认不开放任何工具。')}</small>;
  }
  return (
    <details
      className="mcp-tool-fields"
      open={!preview.catalog || !editing?.config.permittedTools.length}
    >
      <summary>
        <Icon name="chevron" size={15} />
        {t('开放给对话的工具（{count}）', { count: config.permittedTools.length })}
      </summary>
      {!matchedPreset(config) && (
        <small>{t('这里选择服务可开放的工具。保存后仍需为每个对话单独授权。')}</small>
      )}
      <McpToolPicker
        tools={tools}
        selected={config.permittedTools}
        busy={busy}
        onChange={(permittedTools) => change({ ...config, permittedTools })}
      />
    </details>
  );
}

function TokenField({
  config,
  keep,
  token,
  setToken,
  busy,
  credentials,
}: {
  config: ExternalMcpConfig;
  keep: boolean;
  token: string;
  setToken: (token: string) => void;
  busy: boolean;
  credentials: boolean;
}) {
  return (
    <label>
      {matchedPreset(config)?.config.id === 'github'
        ? t('GitHub 个人访问令牌')
        : t('访问令牌（Bearer）')}
      <input
        type="password"
        data-initial-focus
        autoComplete="off"
        required={!keep}
        disabled={busy || !credentials}
        value={token}
        maxLength={16384}
        onChange={(event) => setToken(event.currentTarget.value)}
      />
      {!credentials ? (
        <small>{t('当前后台无法保存访问令牌。')}</small>
      ) : (
        keep && <small>{t('留空可保留此地址已保存的令牌。')}</small>
      )}
    </label>
  );
}

export function McpEditor({
  editing,
  directory,
  onClose,
  credentials,
}: {
  editing: McpServerView | null;
  directory: McpDirectory;
  onClose: () => void;
  credentials: boolean;
}) {
  const form = useId();
  const [draft, setDraft] = useState<EditorDraft>(() => ({
    kind: 'fields',
    config: editing?.config ?? newConnection(),
  }));
  const [token, setToken] = useState('');
  const fields = useRef(editing?.config ?? newConnection());
  const parsed = parseDraft(draft, editing);
  const config = parsed.config;
  const bearer = !!bearerEndpoint(config);
  const keep = !!config && canKeepToken(config, editing);
  const needsToken = bearer && !keep && !token.trim();
  const duplicate =
    !editing && config && directory.servers?.some((server) => server.config.id === config.id);
  const change = (next: EditorDraft) => {
    if (bearerEndpoint(config) !== bearerEndpoint(parseDraft(next, editing).config)) setToken('');
    setDraft(next);
    if (directory.error) directory.clear();
  };
  const busy = !!directory.pending;
  const saving = config ? serverChange(config, token, editing) : null;
  const error = directory.error || (duplicate ? t('此服务 ID 已被使用。') : parsed.error);
  const blocked = !!duplicate || needsToken || (!!token.trim() && !credentials) || !saving || busy;
  const title = editing ? t('配置 {name}', { name: serverName(editing) }) : t('添加自定义 MCP');
  return (
    <Dialog
      open
      className="mcp-layer"
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button type="submit" variant="primary" form={form} disabled={blocked} busy={busy}>
            {t('保存并连接')}
          </Button>
        </>
      }
    >
      <form
        id={form}
        className="mcp-editor"
        aria-label={title}
        onSubmit={(event) => {
          event.preventDefault();
          if (!blocked && saving) void directory.save(saving, onClose);
        }}
      >
        {draft.kind === 'fields' ? (
          <ConnectionFields
            config={draft.config}
            editing={editing}
            busy={busy}
            change={(value) => change({ kind: 'fields', config: value })}
          />
        ) : (
          <label>
            {t('服务配置 JSON')}
            <textarea
              rows={11}
              value={draft.text}
              spellCheck={false}
              disabled={busy}
              onChange={(event) => change({ kind: 'json', text: event.currentTarget.value })}
            />
          </label>
        )}
        {bearer && config && (
          <TokenField {...{ config, keep, token, setToken, busy, credentials }} />
        )}
        {draft.kind === 'fields' && (
          <ToolFields
            config={draft.config}
            editing={editing}
            busy={busy}
            change={(value) => change({ kind: 'fields', config: value })}
          />
        )}
        <Button
          size="sm"
          variant="ghost"
          className="mcp-raw"
          disabled={busy}
          onClick={() => {
            if (draft.kind === 'fields') {
              fields.current = draft.config;
              change({ kind: 'json', text: JSON.stringify(draft.config, null, 2) });
            } else change({ kind: 'fields', config: config ?? fields.current });
          }}
        >
          {draft.kind === 'fields'
            ? t('高级连接配置')
            : config
              ? t('返回表单')
              : t('放弃 JSON 修改并返回')}
        </Button>
        {(draft.kind === 'fields' ? draft.config : config)?.transport === 'stdio' && (
          <small>{t('连接时会在本机启动该程序。请先确认路径和参数。')}</small>
        )}
        {editing && editing.status !== 'DISABLED' && (
          <small>{t('保存更改后，已有对话需重新授权。')}</small>
        )}
        {error &&
          (draft.kind === 'json' ||
            directory.error ||
            duplicate ||
            (draft.kind === 'fields' &&
              !!draft.config.id &&
              (draft.config.transport !== 'streamable-http' || !!draft.config.endpoint))) && (
            <p role="alert">{error}</p>
          )}
      </form>
    </Dialog>
  );
}
