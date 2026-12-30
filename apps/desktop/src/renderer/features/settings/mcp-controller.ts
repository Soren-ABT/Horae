import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  McpAuthorizationView,
  McpGrantChange,
  McpServerView,
  McpTaskGrant,
  SaveMcpServer,
} from '../../../../../../packages/contracts/src/mcp-registry.js';
import type { NavigationIndexCursor } from '../../../../../../packages/contracts/src/navigation-query.js';
import type { DesktopSnapshot } from '../../../shared/types.js';
import { t } from '../../i18n.js';
import { connectionState, mcpErrorKey, revisionOf, serverName } from './mcp-catalog.js';

type Check = Pick<McpAuthorizationView, 'serverId' | 'attemptId' | 'expiresAt'>;

type Notice = string | { count: number } | { name: string; status: McpServerView['status'] };
function noticeText(value: Notice) {
  if (typeof value === 'string') return t(value);
  if ('count' in value) return t('已为此对话授权 {count} 个工具。', value);
  return value.name + ' · ' + connectionState(value);
}

function useAuthorization(check: Check | null, finish: (message: string) => void) {
  useEffect(() => {
    if (!check) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const attempt = await window.horae.mcpAuthorization(check.serverId);
        if (!live) return;
        if (!attempt || attempt.attemptId !== check.attemptId) finish('授权未完成，可重新连接。');
        else if (attempt.state === 'AUTHORIZED') finish('授权完成。');
        else if (
          ['PENDING', 'EXCHANGING'].includes(attempt.state) &&
          Date.now() < Date.parse(check.expiresAt)
        )
          timer = setTimeout(poll, 1500);
        else finish('授权未完成，可重新连接。');
      } catch {
        if (live) finish('无法确认授权结果，请重新加载服务。');
      }
    };
    timer = setTimeout(poll, 1500);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [check, finish]);
}

export function useMcpDirectory() {
  const [servers, setServers] = useState<McpServerView[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [message, setMessage] = useState<Notice>('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [oauth, setOAuth] = useState<Check | null>(null);
  const version = useRef(0);
  const locked = useRef(false);
  const reload = useCallback(async () => {
    const request = ++version.current;
    setLoading(true);
    try {
      const result = await window.horae.mcpServers();
      if (version.current !== request) return;
      setServers(result);
      setLoadFailed(false);
    } catch {
      if (version.current === request) setLoadFailed(true);
    } finally {
      if (version.current === request) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void reload();
    return () => {
      version.current++;
    };
  }, [reload]);

  const finish = useCallback(
    (notice: string) => {
      setOAuth(null);
      setMessage(notice);
      void reload();
    },
    [reload],
  );
  useAuthorization(pending ? null : oauth, finish);

  const update = (server: McpServerView) => {
    setServers((current) => {
      const rows = current ?? [];
      const index = rows.findIndex((s) => s.config.id === server.config.id);
      if (index === -1) return [...rows, server];
      return rows[index]!.revision > server.revision ? rows : rows.with(index, server);
    });
  };
  const clear = useCallback(() => {
    setError('');
    setMessage('');
  }, []);
  const run = async (id: string, action: () => Promise<void>) => {
    if (locked.current) return false;
    locked.current = true;
    setPending(id);
    clear();
    try {
      await action();
      return true;
    } catch (failure) {
      setError(mcpErrorKey(failure));
      return false;
    } finally {
      locked.current = false;
      setPending(null);
    }
  };
  const check = async (server: McpServerView) => {
    const checked = await window.horae.refreshMcpServer(revisionOf(server));
    update(checked);
    setMessage({ name: serverName(checked), status: checked.status });
  };
  const save = (input: SaveMcpServer, committed: () => void) =>
    run(input.config.id, async () => {
      const stored = await window.horae.saveMcpServer(input);
      update(stored);
      committed();
      try {
        await check(stored);
      } catch {
        setError('服务已保存，连接检查未完成。请刷新该服务。');
      }
    });
  const disable = (server: McpServerView) =>
    run(server.config.id, async () => {
      const disabled = await window.horae.disableMcpServer(revisionOf(server));
      update(disabled);
      setMessage({ name: serverName(disabled), status: disabled.status });
    });
  const authorize = (server: McpServerView) =>
    run(server.config.id, async () => {
      const prior = await window.horae.mcpAuthorization(server.config.id);
      const { serverId, attemptId, expiresAt } =
        prior &&
        prior.serverRevision === server.revision &&
        ['PENDING', 'EXCHANGING'].includes(prior.state) &&
        Date.now() < Date.parse(prior.expiresAt)
          ? prior
          : await window.horae.authorizeMcpServer(revisionOf(server));
      setOAuth({ serverId, attemptId, expiresAt });
      setMessage('请在浏览器中完成授权。');
    });
  const change = (request: McpGrantChange, committed: (grant: McpTaskGrant) => void) =>
    run(request.serverId, async () => {
      const grant = await window.horae.changeMcpGrant(request);
      committed(grant);
      setMessage(
        grant.status === 'ACTIVE' ? { count: grant.allowedTools.length } : '已撤回此对话的授权。',
      );
    });
  return {
    servers,
    loading,
    loadFailed,
    message: noticeText(message),
    error: t(error),
    pending,
    oauth,
    reload,
    clear,
    save,
    authorize,
    disable,
    change,
    refresh: (server: McpServerView) => run(server.config.id, () => check(server)),
  };
}
export type McpDirectory = ReturnType<typeof useMcpDirectory>;

interface Chat {
  taskId: string;
  title: string;
}
export function useMcpChats(
  enabled: boolean,
  snapshot: DesktopSnapshot | null,
  activeTaskId: string | null,
) {
  const [selected, setSelected] = useState(activeTaskId ?? '');
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<NavigationIndexCursor | null>(null);
  const [items, setItems] = useState<Chat[]>([]);
  const [searchable, setSearchable] = useState(false);
  const [next, setNext] = useState<NavigationIndexCursor | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ id: string; grants: McpTaskGrant[] | null } | null>(null);
  const chats = new Map<string, string>();
  const active = snapshot?.tasks.find(({ task }) => task.id === activeTaskId)?.task;
  const current = active && !['ACCEPTED', 'CANCELLED'].includes(active.status) ? active : null;
  if (current && !query.trim()) chats.set(current.id, current.title);
  for (const item of items) chats.set(item.taskId, item.title);
  for (const { task } of snapshot?.tasks ?? []) {
    if (['ACCEPTED', 'CANCELLED'].includes(task.status)) chats.delete(task.id);
  }
  const seen = new Map<string, string>();
  for (const [id, title] of chats) {
    const prior = seen.get(title);
    if (prior) {
      chats.set(prior, title + ' · ' + prior);
      chats.set(id, title + ' · ' + id);
    } else seen.set(title, id);
  }
  if (activeTaskId && chats.has(activeTaskId))
    chats.set(activeTaskId, t('当前对话 · {title}', { title: chats.get(activeTaskId)! }));
  const taskId = enabled && chats.has(selected) ? selected : '';
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setLoading(true);
    setFailed(false);
    const timer = setTimeout(
      async () => {
        try {
          const page = await window.horae.queryNavigationIndex({
            realm: 'conversations',
            cursorVersion: 2,
            archived: 'exclude',
            limit: 50,
            query,
            ...(cursor && { cursor }),
          });
          if (!active || page.realm !== 'conversations') return;
          const rows = page.items.map(({ taskId, title, projectLabel }) => ({
            taskId,
            title: projectLabel ? projectLabel + ' · ' + title : title,
          }));
          setItems((old) => (cursor ? [...old.slice(0, cursor.offset), ...rows] : rows));
          setNext(page.nextCursor);
          if (page.nextCursor || rows.length > 12) setSearchable(true);
        } catch {
          if (active) setFailed(true);
        } finally {
          if (active) setLoading(false);
        }
      },
      query && !cursor ? 180 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [enabled, cursor, query, retry]);
  useEffect(() => {
    let active = true;
    setResult(null);
    if (taskId)
      void window.horae.mcpTaskGrants(taskId).then(
        (grants) => {
          if (active) setResult({ id: taskId, grants: grants.filter((g) => g.taskId === taskId) });
        },
        () => {
          if (active) setResult({ id: taskId, grants: null });
        },
      );
    return () => {
      active = false;
    };
  }, [taskId, retry]);

  const accept = (grant: McpTaskGrant) =>
    setResult((current) =>
      current?.id === grant.taskId && current.grants
        ? {
            id: grant.taskId,
            grants: [...current.grants.filter((g) => g.serverId !== grant.serverId), grant],
          }
        : current,
    );
  const search = (value: string) => {
    setQuery(value);
    setSelected('');
    setCursor(null);
    setNext(null);
    setItems([]);
  };
  const reload = () => {
    setCursor(null);
    setRetry((old) => old + 1);
  };
  const returnToCurrent =
    current && taskId !== current.id
      ? () => {
          if (query) search('');
          setSelected(current.id);
        }
      : null;
  return {
    chats,
    taskId,
    returnToCurrent,
    select: setSelected,
    search,
    searchable,
    query,
    next,
    more: () => setCursor(next),
    loading,
    failed,
    reload,
    accept,
    grants: result?.id === taskId ? result.grants : undefined,
  };
}
export type McpChats = ReturnType<typeof useMcpChats>;
