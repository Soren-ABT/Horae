import { locale, t } from '../../i18n.js';
import { useCallback, useEffect, useState } from 'react';
import type { DesktopSnapshot } from '../../../shared/types.js';
import type {
  McpServerView,
  McpTaskGrant,
} from '../../../../../../packages/contracts/src/mcp-registry.js';
import { ExternalMcpConfigSchema } from '../../../../../../packages/contracts/src/external-mcp.js';
import { mcpPresets } from '../../../../../../packages/contracts/src/mcp-presets.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';
import './mcp-settings.css';

const states = {
  READY: '已连接',
  AUTH_REQUIRED: '等待授权',
  DISABLED: '已停用',
  STALE: '需要刷新',
  UNREACHABLE: '连接失败',
  UNVERIFIED: '待连接',
};
const template = JSON.stringify(
  {
    version: 1,
    id: 'my-mcp',
    transport: 'streamable-http',
    endpoint: 'https://example.org/mcp',
    authentication: 'none',
    permittedTools: [],
  },
  null,
  2,
);
function useMcpSettings(snapshot: DesktopSnapshot | null) {
  const [servers, setServers] = useState<McpServerView[]>([]),
    [taskId, setTask] = useState(''),
    [grants, setGrants] = useState<McpTaskGrant[]>([]);
  const [editor, setEditor] = useState<string | null>(null),
    [editing, setEditing] = useState<McpServerView | null>(null),
    [token, setToken] = useState('');
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [oauth, setOauth] = useState('');
  const [conversations, setConversations] = useState<{ taskId: string; title: string }[]>([]);
  useEffect(() => {
    let active = true;
    void window.horae
      .listNavigation({ includeArchived: false })
      .then((result) => {
        if (active) setConversations(result.conversations);
      })
      .catch((e) => {
        if (active) setMessage(String(e));
      });
    return () => {
      active = false;
    };
  }, []);
  const chats = new Map(conversations.map((chat) => [chat.taskId, chat.title]));
  for (const { task } of snapshot?.tasks ?? []) {
    if (['CANCELLED', 'ACCEPTED'].includes(task.status)) chats.delete(task.id);
    else if (!chats.has(task.id)) chats.set(task.id, task.title);
  }
  const reload = useCallback(async () => setServers(await window.horae.mcpServers()), []);
  useEffect(() => {
    void reload().catch((e) => setMessage(String(e)));
  }, [reload]);
  useEffect(() => {
    let live = true;
    setGrants([]);
    if (taskId)
      void window.horae
        .mcpTaskGrants(taskId)
        .then((g) => {
          if (live) setGrants(g);
        })
        .catch((e) => {
          if (live) setMessage(String(e));
        });
    return () => {
      live = false;
    };
  }, [taskId]);
  useEffect(() => {
    if (!oauth) return;
    let live = true;
    const timer = setInterval(
      () =>
        void window.horae
          .mcpAuthorization(oauth)
          .then(async (attempt) => {
            if (!live || !attempt || ['PENDING', 'EXCHANGING'].includes(attempt.state)) return;
            setOauth('');
            setMessage(
              attempt.state === 'AUTHORIZED' ? t('授权完成。') : t('授权未完成，可重新连接。'),
            );
            await reload();
          })
          .catch((e) => {
            if (live) {
              setOauth('');
              setMessage(String(e));
            }
          }),
      1500,
    );
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [oauth, reload]);
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage('');
    try {
      await action();
      await reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const edit = (server: McpServerView | null) => {
    setEditing(server);
    setEditor(server ? JSON.stringify(server.config, null, 2) : template);
    setToken('');
    setMessage('');
  };
  const save = () =>
    act(async () => {
      const config = ExternalMcpConfigSchema.parse(JSON.parse(editor!));
      if (editing && editing.config.id !== config.id)
        throw new Error(t('编辑服务时请保留服务 ID。'));
      const stored = await window.horae.saveMcpServer({
        expectedRevision: editing?.revision ?? null,
        config,
        ...(token && config.transport === 'streamable-http' && config.authentication === 'bearer'
          ? { bearerToken: token }
          : {}),
      });
      setEditor(null);
      setToken('');
      await window.horae.refreshMcpServer({
        serverId: config.id,
        expectedRevision: stored.revision,
      });
    });

  return {
    servers,
    taskId,
    setTask,
    grants,
    setGrants,
    editor,
    setEditor,
    editing,
    token,
    setToken,
    busy,
    message,
    setMessage,
    oauth,
    setOauth,
    chats,
    act,
    edit,
    save,
  };
}
type McpSettingsState = ReturnType<typeof useMcpSettings>;
function focusMcpEditor(heading: HTMLHeadingElement | null) {
  heading?.focus();
}

function McpEditor({ state }: { state: McpSettingsState }) {
  const { editor, setEditor, editing, token, setToken, busy, save } = state;
  if (editor === null) return null;
  let config = editing?.config;
  try {
    config = ExternalMcpConfigSchema.safeParse(JSON.parse(editor)).data;
  } catch {
    /* The draft may be incomplete. */
  }
  const preset = mcpPresets.find((p) => p.config.id === editing?.config.id);
  const title = editing
    ? t('配置 {name}', { name: preset?.title ?? editing.config.id })
    : t('添加自定义 MCP');
  const bearer = config?.transport === 'streamable-http' && config.authentication === 'bearer';
  return (
    <form
      className="mcp-editor"
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3 tabIndex={-1} ref={focusMcpEditor}>
        {title}
      </h3>
      {bearer && (
        <label>
          {config?.id === 'github' ? t('GitHub 个人访问令牌') : t('访问令牌（Bearer）')}
          <input
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </label>
      )}
      <details open={!preset}>
        <summary>{preset ? t('高级连接配置') : t('连接配置')}</summary>
        <label>
          {t('服务配置 JSON')}
          <textarea
            rows={10}
            value={editor}
            onChange={(e) => setEditor(e.target.value)}
            spellCheck={false}
          />
        </label>
        <small>
          {t('支持本地 stdio 和 Streamable HTTP。在 permittedTools 中填写允许调用的工具名。')}
        </small>
      </details>
      {editing?.catalog && (
        <details>
          <summary>{t('查看服务提供的工具')}</summary>
          {editing.catalog.tools.map((t) => (
            <code key={t.name}>{t.name}</code>
          ))}
        </details>
      )}
      <div className="mcp-actions">
        <button disabled={busy} type="submit" className="primary-button">
          {t('保存并连接')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setEditor(null);
            setToken('');
            state.setMessage('');
          }}
        >
          {t('取消')}
        </button>
      </div>
      {state.message && <p role="status">{state.message}</p>}
    </form>
  );
}
function McpConnections({ state }: { state: McpSettingsState }) {
  const { servers, busy, oauth, act, edit, setMessage, setOauth } = state;
  return (
    <SettingsSection
      title={t('服务连接')}
      description={t(
        'Metis 科研会话默认使用已连接的 arXiv 和 OpenAlex。其他模式可手动添加。自定义服务按会话授权。',
      )}
    >
      <SettingsCard>
        {servers.map((s) => {
          const id = s.config.id,
            revision = { serverId: id, expectedRevision: s.revision };
          const preset = mcpPresets.find((p) => p.config.id === id);
          const source =
            s.config.transport === 'builtin'
              ? t('内置论文检索与收录')
              : s.config.transport === 'streamable-http'
                ? s.config.endpoint
                : s.config.transport;
          return (
            <SettingsRow
              key={id}
              label={preset?.title ?? id}
              description={
                <span className="mcp-connection">
                  <span data-state={s.status}>{t(states[s.status])}</span>
                  <span title={source}>{source}</span>
                </span>
              }
              control={
                <div className="mcp-actions">
                  {s.config.transport === 'streamable-http' &&
                    s.config.authentication === 'oauth' &&
                    s.status !== 'DISABLED' && (
                      <button
                        disabled={busy || !!oauth}
                        onClick={() =>
                          void act(async () => {
                            const a = await window.horae.authorizeMcpServer(revision);
                            setOauth(a.serverId);
                            setMessage(t('请在浏览器中完成授权。'));
                          })
                        }
                      >
                        {t('授权')}
                      </button>
                    )}
                  {s.status !== 'DISABLED' && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          await window.horae.refreshMcpServer(revision);
                        })
                      }
                    >
                      {t('刷新')}
                    </button>
                  )}
                  <button disabled={busy} onClick={() => edit(s)}>
                    {s.status === 'DISABLED'
                      ? t('重新连接')
                      : id === 'github' && !s.credentialConfigured
                        ? t('连接 GitHub')
                        : t('配置')}
                  </button>
                  {s.status !== 'DISABLED' && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          await window.horae.disableMcpServer(revision);
                        })
                      }
                    >
                      {t('停用')}
                    </button>
                  )}
                </div>
              }
            />
          );
        })}
      </SettingsCard>
      {state.editor === null ? (
        <button className="st-button mcp-add" disabled={busy} onClick={() => edit(null)}>
          {t('添加自定义 MCP')}
        </button>
      ) : (
        <McpEditor key={state.editing?.config.id ?? ''} state={state} />
      )}
      {state.editor === null && state.message && <p role="status">{state.message}</p>}
    </SettingsSection>
  );
}
function McpGrants({ state }: { state: McpSettingsState }) {
  const { taskId, setTask, chats, busy, servers, grants, setGrants, act } = state;
  return (
    <SettingsSection title={t('对话授权')}>
      <label className="mcp-grant-target">
        {t('选择对话')}
        <select value={taskId} disabled={busy} onChange={(e) => setTask(e.target.value)}>
          <option value="">{chats.size ? t('请选择') : t('没有可授权的对话')}</option>
          {[...chats].map(([id, title]) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
        </select>
      </label>
      {taskId && (
        <SettingsCard>
          {servers.map((s) => {
            const grant = grants.find((g) => g.serverId === s.config.id),
              allowed = s.catalog?.tools.filter((t) => t.permitted).map((t) => t.name) ?? [];
            const active =
              grant?.status === 'ACTIVE' &&
              grant.catalogHash === s.catalog?.catalogHash &&
              grant.serverRevision === s.revision &&
              s.status === 'READY';
            return (
              <SettingsRow
                key={s.config.id}
                label={s.config.id}
                description={
                  active
                    ? t('当前对话已授权')
                    : allowed.join(locale() === 'zh-CN' ? '、' : ', ') || t('服务尚无可用工具')
                }
                control={
                  <button
                    disabled={busy || (!active && (!allowed.length || s.status !== 'READY'))}
                    onClick={() =>
                      void act(async () => {
                        await window.horae.changeMcpGrant(
                          active
                            ? {
                                action: 'revoke',
                                taskId,
                                serverId: s.config.id,
                                expectedGrantRevision: grant!.grantRevision,
                              }
                            : {
                                action: 'grant',
                                taskId,
                                serverId: s.config.id,
                                expectedGrantRevision: grant?.grantRevision ?? null,
                                serverRevision: s.revision,
                                catalogHash: s.catalog!.catalogHash,
                                allowedTools: allowed,
                              },
                        );
                        setGrants(await window.horae.mcpTaskGrants(taskId));
                      })
                    }
                  >
                    {active ? t('撤回授权') : t('允许使用')}
                  </button>
                }
              />
            );
          })}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
export function McpSettings({ snapshot }: { snapshot: DesktopSnapshot | null }) {
  const state = useMcpSettings(snapshot);
  return (
    <SettingsPage className="st-mcp" title={t('MCP 服务')}>
      <McpConnections state={state} />
      <McpGrants state={state} />
    </SettingsPage>
  );
}
