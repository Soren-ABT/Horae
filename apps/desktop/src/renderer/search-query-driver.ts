import { fileIcon } from './file-icon.js';
import { t } from './i18n.js';
import type { Dispatch, SetStateAction } from 'react';
import type { DesktopApi } from '../shared/types.js';
import {
  domains,
  emptyGroups,
  emptyGroup,
  emptyMessages,
  errorText,
  bytes,
  type SearchPaletteProps,
  type Domain,
  type MetadataDomain,
  type Cursor,
  type ResultRow,
  type MetadataState,
  type MessageState,
  type SearchQueryContext,
} from './search-palette-types.js';
import type { UserMessageSearchPage } from '../../../../packages/contracts/src/message-search.js';
type Ref<T> = { current: T };
export interface SearchReadPorts {
  closed: Ref<boolean>;
  generation: Ref<number>;
  currentKey: Ref<string>;
  serials: Ref<Record<Domain, number>>;
  inFlight: Ref<Set<Domain>>;
  callbacks: Ref<SearchPaletteProps>;
  messageStateRef: Ref<MessageState>;
  setState: Dispatch<SetStateAction<MetadataState>>;
  setMessageState: Dispatch<SetStateAction<MessageState>>;
}
type SearchApi = Pick<
  DesktopApi,
  'queryNavigationIndex' | 'queryKnowledgeLibrary' | 'queryProjectFileNames' | 'queryUserMessages'
>;
export class SearchQueryDriver {
  constructor(
    private readonly ports: SearchReadPorts,
    private readonly api: SearchApi,
  ) {}
  async load(
    context: SearchQueryContext,
    domain: MetadataDomain,
    epoch: number,
    cursor?: Cursor,
  ): Promise<void> {
    const { requestKey, search, category, scope, fileScopeStatus } = context;
    const { closed, generation, currentKey, serials, inFlight, callbacks, setState } = this.ports;

    if (
      closed.current ||
      inFlight.current.has(domain) ||
      epoch !== generation.current ||
      currentKey.current !== requestKey
    )
      return;
    if (domain === 'files' && (!scope || fileScopeStatus !== 'ready')) return;
    inFlight.current.add(domain);
    const serial = ++serials.current[domain];
    const valid = () =>
      !closed.current &&
      epoch === generation.current &&
      serials.current[domain] === serial &&
      currentKey.current === requestKey;
    setState((old) => {
      const next = old.key === requestKey ? old.groups : emptyGroups();
      return {
        key: requestKey,
        groups: {
          ...next,
          [domain]: {
            ...(cursor ? next[domain] : emptyGroup()),
            loading: true,
          },
        },
      };
    });
    try {
      const args = {
        query: search,
        limit: category === 'all' ? 8 : 20,
        ...(cursor ? { cursor } : {}),
      };
      let items: ResultRow[], total: number, nextCursor: Cursor | null, catalogHash: string;
      if (domain === 'conversations' || domain === 'projects') {
        const result = await this.api.queryNavigationIndex({
          ...args,
          realm: domain,
          cursorVersion: 2,
          ...(domain === 'conversations' ? { includeArchived: true } : {}),
        });
        if (result.realm !== domain) throw new Error(t('搜索结果分类不匹配，请重试。'));
        ({ total, nextCursor, catalogHash } = result);
        items =
          result.realm === 'conversations'
            ? result.items.map((item) => ({
                key: `conversation:${item.taskId}`,
                label: item.title,
                detail: [item.projectLabel ?? '', item.archived ? t('已归档') : '']
                  .filter(Boolean)
                  .join(' · '),
                icon: 'message',
                invoke: () => callbacks.current.onConversation(item),
              }))
            : result.items.map((item) => ({
                key: `project:${item.id}`,
                label: item.name,
                detail: item.primaryRootLabel
                  ? `${item.primaryRootLabel} · ${item.hasSnapshot ? t('已导入主要源') : t('仅组织引用')}`
                  : t('尚无主要源'),
                icon: 'folder',
                invoke: () => callbacks.current.onProject(item),
              }));
      } else if (domain === 'knowledge') {
        const result = await this.api.queryKnowledgeLibrary({
          ...args,
          sort: 'recent',
        });
        ({ total, nextCursor, catalogHash } = result);
        items = result.items.map((item) => ({
          key: `knowledge:${item.generationHash}:${item.id}`,
          label: item.path,
          detail: `${item.collectionLabel} · ${bytes(item.size)}`,
          icon: fileIcon(item.path, item.mediaType),
          invoke: () => callbacks.current.onKnowledge(item),
        }));
      } else {
        const result = await this.api.queryProjectFileNames({
          ...args,
          scope: scope!,
        });
        ({ total, nextCursor, catalogHash } = result);
        items = result.items.map((item) => ({
          key: `file:${item.path}:${item.artifactHash}`,
          label: item.path,
          detail: t('已登记项目快照 · {size}', { size: bytes(item.size) }),
          icon: fileIcon(item.path),
          invoke: () => callbacks.current.onFile(item, scope!),
        }));
      }
      if (!valid()) return;
      if (cursor && cursor.catalogHash !== catalogHash)
        throw new Error(t('目录已变化，请重新搜索。'));
      setState((old) => {
        const next = old.key === requestKey ? old.groups : emptyGroups();
        return {
          key: requestKey,
          groups: {
            ...next,
            [domain]: {
              items: cursor ? [...next[domain].items, ...items] : items,
              total,
              nextCursor,
              loading: false,
              error: '',
            },
          },
        };
      });
    } catch (error) {
      if (valid())
        setState((old) => ({
          key: requestKey,
          groups: {
            ...(old.key === requestKey ? old.groups : emptyGroups()),
            [domain]: { ...emptyGroup(), error: errorText(error) },
          },
        }));
    } finally {
      if (valid()) inFlight.current.delete(domain);
    }
  }
  async loadMessages(context: SearchQueryContext, epoch: number, cursor?: string): Promise<void> {
    const { requestKey, messageTaskId, search, role, history, category } = context;
    const {
      closed,
      generation,
      currentKey,
      serials,
      inFlight,
      callbacks,
      setMessageState,
      messageStateRef,
    } = this.ports;

    if (
      closed.current ||
      !messageTaskId ||
      !search ||
      inFlight.current.has('messages') ||
      epoch !== generation.current ||
      currentKey.current !== requestKey
    )
      return;
    const previous =
      messageStateRef.current.key === requestKey ? messageStateRef.current.group : emptyMessages();
    if (cursor && cursor !== previous.page?.nextCursor) return;
    inFlight.current.add('messages');
    const serial = ++serials.current.messages;
    const valid = () =>
      !closed.current &&
      epoch === generation.current &&
      serials.current.messages === serial &&
      currentKey.current === requestKey;
    setMessageState({
      key: requestKey,
      group: { ...(cursor ? previous : emptyMessages()), loading: true },
    });
    try {
      const result: UserMessageSearchPage = await this.api.queryUserMessages({
        taskId: messageTaskId,
        query: search,
        role,
        history,
        limit: category === 'all' ? 8 : 20,
        ...(cursor ? { cursor } : {}),
      });
      if (!valid()) return;
      if (
        result.taskId !== messageTaskId ||
        result.query !== search ||
        result.role !== role ||
        result.history !== history ||
        result.searchScope !== 'registered-root-goal-and-public-message-bodies' ||
        result.items.some((item) => item.source.taskId !== messageTaskId) ||
        (cursor && result.catalogHash !== previous.page?.catalogHash)
      )
        throw new Error(t('对话搜索来源已变化，请从头重新搜索。'));
      const items: ResultRow[] = result.items.map((item) => ({
        key:
          item.source.kind === 'ROOT_GOAL'
            ? `message:goal:${item.source.taskId}:${item.source.contentHash}`
            : `message:${item.source.messageId}:${item.source.artifactHash}`,
        label:
          item.source.kind === 'ROOT_GOAL'
            ? t('初始目标')
            : t('{role}消息 · #{sequence}', {
                role: item.role === 'user' ? t('用户') : t('助手'),
                sequence: item.source.sequence,
              }),
        detail: t('{version}（按搜索开始时） · {size}', {
          version: item.historicalAtStart ? t('历史正文') : t('当前版本正文'),
          size: bytes(item.size),
        }),
        excerpt: {
          text: item.excerpt,
          start: item.matchStart - item.excerptStart,
          end: item.matchEnd - item.excerptStart,
        },
        icon: 'message',
        invoke: () => callbacks.current.onMessage(item),
      }));
      setMessageState({
        key: requestKey,
        group: {
          items: cursor ? [...previous.items, ...items] : items,
          page: result,
          loading: false,
          error: '',
        },
      });
    } catch (error) {
      if (valid())
        setMessageState({
          key: requestKey,
          group: { ...emptyMessages(), error: errorText(error) },
        });
    } finally {
      if (valid()) inFlight.current.delete('messages');
    }
  }
  start(context: SearchQueryContext): () => void {
    const { generation, inFlight, setState, setMessageState } = this.ports;
    const epoch = ++generation.current;
    inFlight.current.clear();
    // Command search is synchronous and local. There is no metadata response
    // to wait for and a previous query has already been fenced by its epoch.
    if (context.category === 'commands')
      return () => {
        generation.current++;
      };
    setState({ key: context.requestKey, groups: emptyGroups() });
    setMessageState({ key: context.requestKey, group: emptyMessages() });
    const timer = setTimeout(() => {
      void Promise.all(
        domains
          .filter((domain) => context.category === 'all' || context.category === domain)
          .map((domain) =>
            domain === 'messages'
              ? this.loadMessages(context, epoch)
              : this.load(context, domain, epoch),
          ),
      );
    }, 150);
    return () => {
      clearTimeout(timer);
      generation.current++;
    };
  }
}
