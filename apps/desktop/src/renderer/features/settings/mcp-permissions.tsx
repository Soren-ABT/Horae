import { type Ref, useEffect, useId, useRef, useState } from 'react';
import type {
  McpServerView,
  McpTaskGrant,
} from '../../../../../../packages/contracts/src/mcp-registry.js';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { Button, Dialog } from '../../design/primitives.js';
import {
  connectionSource,
  grantDelta,
  grantRequest,
  grantStatus,
  matchedPreset,
  serverName,
  serverTools,
} from './mcp-catalog.js';
import type { McpDirectory, McpChats } from './mcp-controller.js';
import { McpToolPicker } from './mcp-tools.js';
import { IntegrationSearch } from './integration-search.js';

export function McpChatTarget({
  chats: state,
  panel,
}: {
  chats: McpChats;
  panel: Ref<HTMLDivElement>;
}) {
  const { chats, taskId, loading, failed, query, next, grants, searchable } = state;
  const selectId = useId();
  return (
    <div className="mcp-grant-target" tabIndex={-1} ref={panel}>
      {searchable && (
        <IntegrationSearch label={t('按标题查找对话')} value={query} onChange={state.search} />
      )}
      <div className="mcp-chat-select">
        <label htmlFor={selectId}>{t('选择对话')}</label>
        <select
          id={selectId}
          value={taskId}
          disabled={!chats.size}
          onChange={(event) => state.select(event.currentTarget.value)}
        >
          <option value="">
            {chats.size
              ? t('请选择')
              : loading
                ? t('正在读取对话…')
                : query
                  ? t('没有匹配的对话')
                  : t('没有可授权的对话')}
          </option>
          {Array.from(chats, ([id, title]) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
        </select>
        {(next || state.returnToCurrent) && (
          <div className="mcp-chat-actions">
            {state.returnToCurrent && (
              <Button
                variant="ghost"
                onClick={(event) => {
                  const element = event.currentTarget
                    .closest('.mcp-chat-select')
                    ?.querySelector('select');
                  state.returnToCurrent?.();
                  requestAnimationFrame(() => element?.focus());
                }}
              >
                {t('回到当前对话')}
              </Button>
            )}
            {next && (
              <Button onClick={state.more} disabled={loading} busy={loading}>
                {t('更多对话')}
              </Button>
            )}
          </div>
        )}
      </div>
      {!failed && !loading && !chats.size && !query && (
        <p className="mcp-note">{t('先发送一条消息，再为对话选择工具。')}</p>
      )}
      {(failed || grants === null) && (
        <div className="mcp-feedback">
          <p role="alert">{failed ? t('未能读取对话列表。') : t('未能读取对话授权。')}</p>
          <Button onClick={state.reload}>{t('重试')}</Button>
        </div>
      )}
      {taskId && grants === undefined && <p role="status">{t('正在读取任务授权')}</p>}
    </div>
  );
}

export interface GrantTarget {
  taskId: string;
  title: string;
  query: string;
  grant: McpTaskGrant | undefined;
}

type GrantProps = {
  server: McpServerView;
  target: GrantTarget;
  directory: McpDirectory;
  accept: (grant: McpTaskGrant) => void;
  review: () => void;
  onClose: () => void;
};

function GrantOrigin({ server, granting }: { server: McpServerView; granting: boolean }) {
  if (matchedPreset(server.config)) return null;
  return (
    <p className="mcp-note mcp-grant-origin">
      {connectionSource(server)}
      {granting && server.config.transport === 'plugin' && server.config.projectId && (
        <span>{t('此对话需要有权访问插件所属的项目。')}</span>
      )}
    </p>
  );
}

function GrantChanges({
  previous,
  selected,
  revoke,
}: {
  previous: string[];
  selected: string[];
  revoke: boolean;
}) {
  const { added, removed } = grantDelta(previous, revoke ? [] : selected);
  if (!added.length && !removed.length) return null;
  if (!revoke && !selected.length)
    return <p className="mcp-note">{t('要移除全部工具，请选择「撤回授权」。')}</p>;
  const names = (
    <div className="mcp-grant-names">
      {!!added.length && (
        <p>
          {t('新增工具')} <code>{added.join(' · ')}</code>
        </p>
      )}
      {!!removed.length && (
        <p>
          {t('移除工具')} <code>{removed.join(' · ')}</code>
        </p>
      )}
    </div>
  );
  return revoke ? (
    names
  ) : (
    <details className="mcp-grant-changes">
      <summary aria-live="polite">
        <Icon name="chevron" size={15} />
        {!added.length
          ? t('将移除 {count} 个工具', { count: removed.length })
          : !removed.length
            ? t('将新增 {count} 个工具', { count: added.length })
            : t('新增 {added} 个，移除 {removed} 个', {
                added: added.length,
                removed: removed.length,
              })}
      </summary>
      {names}
    </details>
  );
}

export function McpPermissions({ server, target, directory, accept, review, onClose }: GrantProps) {
  const { grant, taskId, title } = target;
  const current = grantStatus(server, grant) === 'current';
  const [selected, setSelected] = useState<string[]>(() =>
    grant && current ? grant.allowedTools : [],
  );
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const busy = !!directory.pending;
  const request = grantRequest(server, taskId, grant, selected);
  const canRevoke = grant?.status === 'ACTIVE';
  const tools =
    server.status === 'READY' ? serverTools(server).filter((tool) => tool.permitted) : [];
  const revoke = confirmRevoke || !tools.length;
  const name = serverName(server);
  const commit = (result: McpTaskGrant) => {
    accept(result);
    onClose();
  };
  const focus = (selector: string) =>
    panel.current?.closest('[role="dialog"]')?.querySelector<HTMLButtonElement>(selector)?.focus();
  useEffect(() => {
    if (directory.error) focus('[data-grant-review]');
    else if (confirmRevoke) focus('[data-grant-cancel]');
  }, [directory.error, confirmRevoke]);
  const cancel = () => {
    if (busy) return;
    if (directory.error) return review();
    if (!confirmRevoke) return onClose();
    setConfirmRevoke(false);
    requestAnimationFrame(() => focus('.mcp-revoke'));
  };
  return (
    <Dialog
      open
      className="mcp-layer"
      title={revoke ? t('撤回 {name} 的授权', { name }) : t('为对话选择 {name} 工具', { name })}
      onClose={cancel}
      footer={
        directory.error ? (
          <Button data-grant-review onClick={review}>
            {t('重新核对授权')}
          </Button>
        ) : (
          <>
            {canRevoke && !revoke && (
              <Button
                variant="ghost"
                className="mcp-revoke"
                disabled={busy}
                onClick={() => setConfirmRevoke(true)}
              >
                {t('撤回授权')}
              </Button>
            )}
            <Button
              data-grant-cancel
              data-initial-focus={revoke || undefined}
              disabled={busy}
              onClick={cancel}
            >
              {t('取消')}
            </Button>
            {canRevoke && revoke ? (
              <Button
                variant="danger"
                busy={busy}
                onClick={() =>
                  void directory.change(
                    {
                      action: 'revoke',
                      taskId,
                      serverId: server.config.id,
                      expectedGrantRevision: grant.grantRevision,
                    },
                    commit,
                  )
                }
              >
                {t('确认撤回')}
              </Button>
            ) : (
              <Button
                variant="primary"
                disabled={!request}
                busy={busy}
                onClick={() => request && void directory.change(request, commit)}
              >
                {t('授权 {count} 个工具', { count: selected.length })}
              </Button>
            )}
          </>
        )
      }
    >
      <div ref={panel} className="mcp-permissions">
        <p className="mcp-chat-name" dir="auto">
          {title}
        </p>
        <GrantOrigin server={server} granting={!revoke} />
        {revoke ? (
          <p>{t('撤回后，这次对话将不能再调用此服务。其他对话不受影响。')}</p>
        ) : (
          <p className="mcp-note">{t('手动授权仅用于此对话，切换模式后保留。')}</p>
        )}
        {!revoke && canRevoke && !current && (
          <p role="status">{t('服务或目录已变更，请重新选择工具。')}</p>
        )}
        {canRevoke && (current || revoke) && (
          <GrantChanges previous={grant.allowedTools} selected={selected} revoke={revoke} />
        )}
        {directory.error && <p role="alert">{directory.error}</p>}
        {!!tools.length && (
          <div className="mcp-permission-picker" hidden={revoke || !!directory.error}>
            <McpToolPicker
              tools={tools}
              selected={selected}
              onChange={setSelected}
              busy={busy}
              initialQuery={target.query}
            />
          </div>
        )}
      </div>
    </Dialog>
  );
}

export function McpDisable({
  server,
  directory,
  onClose,
}: Pick<GrantProps, 'server' | 'directory' | 'onClose'>) {
  const busy = !!directory.pending;
  return (
    <Dialog
      open
      className="mcp-layer"
      title={t('停用 {name}？', { name: serverName(server) })}
      onClose={onClose}
      footer={
        <>
          <Button data-initial-focus disabled={busy} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button
            variant="danger"
            busy={busy}
            onClick={async () => {
              if (await directory.disable(server)) onClose();
            }}
          >
            {t('确认停用')}
          </Button>
        </>
      }
    >
      <GrantOrigin server={server} granting={false} />
      <p>
        {server.credentialConfigured
          ? t('所有对话将失去此服务的访问权限。设置会保留，保存的凭证会移除。')
          : t('所有对话将失去此服务的访问权限。设置会保留，重新连接后需再次授权。')}
      </p>
      {directory.error && <p role="alert">{directory.error}</p>}
    </Dialog>
  );
}
