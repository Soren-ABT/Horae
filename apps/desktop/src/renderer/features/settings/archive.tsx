import { useEffect, useMemo, useState } from 'react';
import {
  NAVIGATION_QUERY_LIMITS,
  type NavigationConversationItem,
  type NavigationIndexCursor,
} from '../../../../../../packages/contracts/src/navigation-query.js';
import type { NavigationProject } from '../../../../../../packages/contracts/src/navigation.js';
import { Icon } from '../../icons.js';
import { SettingsPage } from '../../ui/index.js';
import { toast } from '../../ui/toast.js';
import './archive.css';

const VISIBLE_ROWS = 40;
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'short' });

async function readArchive(
  query: string,
  projectId: string | null | undefined,
  signal: AbortSignal,
) {
  const items: NavigationConversationItem[] = [];
  let cursor: NavigationIndexCursor | null = null;
  let retried = false;
  while (!signal.aborted) {
    try {
      const page = await window.horae.queryNavigationIndex({
        realm: 'conversations',
        archived: 'only',
        query,
        cursorVersion: 2,
        limit: NAVIGATION_QUERY_LIMITS.items,
        ...(projectId === undefined ? {} : { projectId }),
        ...(cursor ? { cursor } : {}),
      });
      if (page.realm !== 'conversations') throw new Error('未能读取已归档的聊天');
      items.push(...page.items);
      cursor = page.nextCursor;
      if (!cursor) break;
    } catch (failure) {
      if (
        cursor &&
        !retried &&
        (failure as { code?: string }).code === 'NAVIGATION_INDEX_CHANGED'
      ) {
        // A write between pages invalidates the cursor and every partial group count.
        items.length = 0;
        cursor = null;
        retried = true;
      } else throw failure;
    }
  }
  return items;
}

function groupArchive(items: NavigationConversationItem[]) {
  const byProject = new Map<
    string | null,
    [NavigationConversationItem, ...NavigationConversationItem[]]
  >();
  for (const item of items) {
    const group = byProject.get(item.projectId);
    if (group) group.push(item);
    else byProject.set(item.projectId, [item]);
  }
  const groups = [...byProject.values()];
  for (const rows of groups) rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return groups.sort(([a], [b]) => {
    if (a.projectId === null) return -1;
    if (b.projectId === null) return 1;
    return b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title);
  });
}

export function ArchiveSettings() {
  const [items, setItems] = useState<NavigationConversationItem[]>([]);
  const [projects, setProjects] = useState<NavigationProject[]>([]);
  const [query, setQuery] = useState('');
  const [applied, setApplied] = useState('');
  const [scope, setScope] = useState('all');
  const [visible, setVisible] = useState(VISIBLE_ROWS);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const projectId =
    scope === 'all' ? undefined : scope === 'unfiled' ? null : scope.slice('project:'.length);

  useEffect(() => {
    setVisible(VISIBLE_ROWS);
    setItems([]);
  }, [applied, projectId]);

  useEffect(() => {
    void window.horae
      .listNavigation({})
      .then((snapshot) => setProjects(snapshot.projects))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setApplied(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void readArchive(applied, projectId, controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted) setItems(rows);
      })
      .catch((failure) => {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : '读取已归档的聊天失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [applied, projectId, reload]);

  const groups = useMemo(() => groupArchive(items), [items]);

  const restore = async (item: NavigationConversationItem) => {
    setBusy(item.taskId);
    try {
      await window.horae.updateConversation({
        taskId: item.taskId,
        expectedRevision: item.revision,
        archived: false,
      });
      setItems((previous) => previous.filter((row) => row.taskId !== item.taskId));
      toast({ title: '已取消归档', description: item.title, tone: 'success' });
    } catch (failure) {
      toast({
        title: '取消归档失败',
        description: failure instanceof Error ? failure.message : '未知错误',
        tone: 'error',
      });
    } finally {
      setBusy('');
      setReload((previous) => previous + 1);
    }
  };

  let remaining = visible;
  return (
    <SettingsPage
      className="st-archive"
      title="已归档的聊天"
      description="查找已归档的聊天，恢复后即可继续。"
    >
      <div className="archive-tools" role="search" aria-label="筛选已归档的聊天">
        <label className="archive-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            aria-label="按标题搜索已归档会话"
            value={query}
            maxLength={256}
            placeholder="搜索已归档的聊天"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className="archive-project-filter">
          <Icon name="folder" size={16} />
          <select
            aria-label="按项目筛选已归档会话"
            value={scope}
            onChange={(event) => setScope(event.target.value)}
          >
            <option value="all">所有项目</option>
            <option value="unfiled">无项目</option>
            {projects.map((project) => (
              <option key={project.id} value={'project:' + project.id}>
                {project.name}
              </option>
            ))}
          </select>
          <Icon name="chevron-down" size={14} />
        </label>
      </div>
      <div className="archive-results" aria-busy={loading}>
        {loading && items.length === 0 ? (
          <p className="archive-status" role="status">
            正在读取…
          </p>
        ) : error ? (
          <div className="archive-status" role="alert">
            {error}{' '}
            <button
              className="st-button"
              type="button"
              onClick={() => setReload((previous) => previous + 1)}
            >
              重试
            </button>
          </div>
        ) : (
          <>
            <span className="sr-only" role="status">
              共 {items.length} 个聊天
            </span>
            {!items.length && (
              <p className="archive-status">
                {applied || scope !== 'all' ? '没有符合筛选条件的聊天' : '还没有已归档的聊天'}
              </p>
            )}
            {groups.map((rows) => {
              if (remaining <= 0) return null;
              const shown = rows.slice(0, remaining);
              remaining -= shown.length;
              const group = rows[0];
              const label = group.projectLabel ?? '无项目';
              return (
                <section className="archive-group" key={group.projectId ?? ''} aria-label={label}>
                  <header>
                    <h2>
                      <Icon name="folder" size={16} />
                      {label}
                    </h2>
                    <span>{rows.length} 个聊天</span>
                  </header>
                  <ul>
                    {shown.map((item) => (
                      <li key={item.taskId}>
                        <div>
                          <strong>{item.title}</strong>
                          <time dateTime={item.updatedAt}>
                            {dateFormat.format(new Date(item.updatedAt))}
                          </time>
                        </div>
                        <button
                          type="button"
                          className="st-button archive-restore"
                          disabled={!!busy}
                          aria-label={'取消归档 ' + item.title}
                          onClick={() => void restore(item)}
                        >
                          {busy === item.taskId ? '处理中…' : '取消归档'}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
            {visible < items.length && (
              <button
                type="button"
                className="st-button archive-more"
                onClick={() => setVisible((count) => count + VISIBLE_ROWS)}
              >
                显示更多聊天
              </button>
            )}
          </>
        )}
      </div>
    </SettingsPage>
  );
}
