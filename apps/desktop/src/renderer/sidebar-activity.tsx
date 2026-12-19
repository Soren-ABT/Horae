import { t, locale } from './i18n.js';
import { useEffect, useMemo, useState } from 'react';
import type {
  ConversationRecord,
  NavigationProject,
} from '../../../../packages/contracts/src/navigation.js';
import './sidebar-activity.css';

interface PreviewEntry {
  key: string;
  text: string;
}

/**
 * Previews survive view switches. Each entry is keyed by the conversation's
 * updatedAt so a new turn re-reads instead of showing stale text, and the map
 * is trimmed so a long history cannot grow without bound.
 */
const previewCache = new Map<string, PreviewEntry>();
const PREVIEW_CACHE_LIMIT = 400;

const dayKey = (value: string) => {
  const date = new Date(value);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
};

const dayLabel = (value: string, now: Date) => {
  const today = dayKey(now.toISOString());
  const day = dayKey(value);
  const diff = Math.round((today - day) / 86_400_000);
  if (diff <= 0) return t('今天');
  if (diff === 1) return t('昨天');
  if (diff < 7) return new Date(value).toLocaleDateString(locale(), { weekday: 'long' });
  if (locale() === 'en-US')
    return new Date(value).toLocaleDateString(locale(), {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  const date = new Date(value);
  if (date.getFullYear() === now.getFullYear())
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
};

const cleanPreview = (text: string) =>
  text
    // Keep fenced code as text: a code-only reply still deserves a preview.
    .replace(/```[a-z]*\s*/gi, ' ')
    .replace(/^[\s>*#-]+/gm, ' ')
    .replace(/[\`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const pendingReads = new Map<string, Promise<string>>();

function readPreview(item: ConversationRecord) {
  const key = item.taskId + ':' + item.updatedAt;
  const existing = pendingReads.get(key);
  if (existing) return existing;
  const read = window.horae
    .getUserTask({ taskId: item.taskId, latest: true, limit: 4 })
    .then((view) => {
      // Internal activity and recovery records are not conversation previews.
      for (const message of view?.messages?.slice().reverse() ?? []) {
        if (
          message.internal ||
          message.reasoningWorkUnitId ||
          (message.role !== 'user' && !['answer', 'progress', 'needs_input'].includes(message.kind))
        )
          continue;
        const text = cleanPreview(message.excerpt ?? '');
        if (text) return text;
      }
      return '';
    })
    .catch(() => '')
    .finally(() => pendingReads.delete(key));
  pendingReads.set(key, read);
  return read;
}

interface Group {
  key: string;
  label: string;
  items: ConversationRecord[];
}

export function SidebarActivity({
  conversations,
  projects,
  archived,
  selected,
  onSelect,
}: {
  conversations: ConversationRecord[];
  projects: NavigationProject[];
  archived: boolean;
  selected: string | null;
  onSelect: (item: ConversationRecord) => void;
}) {
  const [previews, setPreviews] = useState<Record<string, PreviewEntry>>(() => {
    const seed: Record<string, PreviewEntry> = {};
    for (const [taskId, entry] of previewCache) seed[taskId] = entry;
    return seed;
  });

  const [now] = useState(() => new Date());
  const projectName = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) map.set(project.id, project.name);
    return map;
  }, [projects]);

  const groups = useMemo<Group[]>(() => {
    const visible = conversations
      .filter((item) => item.archived === archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.taskId.localeCompare(b.taskId));
    const pinned = visible.filter((item) => item.pinned);
    const rest = visible.filter((item) => !item.pinned);
    const byDay = new Map<string, Group>();
    for (const item of rest) {
      const label = dayLabel(item.updatedAt, now);
      const key = label;
      const group = byDay.get(key) ?? { key, label, items: [] };
      group.items.push(item);
      byDay.set(key, group);
    }
    const ordered: Group[] = [];
    if (pinned.length) ordered.push({ key: 'priority', label: t('优先事项'), items: pinned });
    ordered.push(...byDay.values());
    return ordered;
  }, [archived, conversations, now, locale()]);

  const pending = useMemo(() => {
    const list: ConversationRecord[] = [];
    for (const group of groups) {
      for (const item of group.items) {
        const cached = previewCache.get(item.taskId);
        if (cached && cached.key === item.updatedAt) continue;
        if (list.length >= 80) break;
        list.push(item);
      }
    }
    return list;
  }, [groups]);
  const pendingIds = useMemo(() => new Set(pending.map((item) => item.taskId)), [pending]);

  useEffect(() => {
    if (!pending.length) return;
    let cancelled = false;
    let active = 0;
    let index = 0;
    const pump = () => {
      while (!cancelled && active < 3 && index < pending.length) {
        const item = pending[index++];
        if (!item) break;
        active++;
        void readPreview(item)
          .then((text) => {
            if (cancelled) return;
            const entry = { key: item.updatedAt, text };
            if (previewCache.size >= PREVIEW_CACHE_LIMIT) {
              const oldest = previewCache.keys().next();
              if (!oldest.done) previewCache.delete(oldest.value);
            }
            previewCache.set(item.taskId, entry);
            setPreviews((old) =>
              old[item.taskId]?.key === entry.key ? old : { ...old, [item.taskId]: entry },
            );
          })
          .finally(() => {
            active--;
            pump();
          });
      }
    };
    pump();
    return () => {
      cancelled = true;
    };
  }, [pending]);

  if (!groups.length)
    return (
      <p className="sidebar-empty">{archived ? t('没有归档的聊天') : t('你的工作会保存在这里')}</p>
    );

  return (
    <div className="activity-feed">
      {groups.map((group) => (
        <section className="activity-group" key={group.key} aria-label={group.label}>
          <h2 className={'activity-group-label' + (group.key === 'priority' ? ' is-lead' : '')}>
            {group.label}
          </h2>
          {group.items.map((item) => {
            const preview = previews[item.taskId];
            const ready = preview && preview.key === item.updatedAt;
            const label = item.projectId ? projectName.get(item.projectId) : undefined;
            return (
              <button
                type="button"
                key={item.taskId}
                title={item.title}
                aria-current={selected === item.taskId ? 'page' : undefined}
                className={'activity-row' + (selected === item.taskId ? ' selected' : '')}
                onClick={() => onSelect(item)}
              >
                <span className="activity-title-line">
                  <span className="activity-title">{item.title}</span>
                  <time dateTime={item.updatedAt}>
                    {new Date(item.updatedAt).toLocaleTimeString(locale(), {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </time>
                </span>
                <span
                  className="activity-preview"
                  aria-busy={!ready && pendingIds.has(item.taskId)}
                >
                  {label && <span className="activity-tag">{label}</span>}
                  {ready && preview.text}
                </span>
              </button>
            );
          })}
        </section>
      ))}
    </div>
  );
}
