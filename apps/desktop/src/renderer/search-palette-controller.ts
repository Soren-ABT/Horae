import { t } from './i18n.js';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { filterCommands } from './command-registry.js';
import { enterTarget } from './search-palette-keyboard.js';
import { searchOrigin, useSearchPaletteInteraction } from './search-palette-interaction.js';
import { SearchQueryDriver } from './search-query-driver.js';
import {
  domains,
  emptyGroups,
  emptyMessages,
  type Category,
  type Cursor,
  type Domain,
  type MetadataDomain,
  type MetadataState,
  type MessageState,
  type ResultRow,
  type SearchPaletteProps,
  type SearchQueryContext,
} from './search-palette-types.js';

function useSearchContext(
  props: SearchPaletteProps,
  query: string,
  category: Category,
  messageRole: SearchQueryContext['role'],
  messageHistory: SearchQueryContext['history'],
) {
  const scopeKey = JSON.stringify(props.fileScope);
  const scope = useMemo(() => props.fileScope, [scopeKey]);
  const search = query.trim();
  const fileScopeStatus = props.fileScopeStatus ?? (scope ? 'ready' : 'unavailable');
  const messageTaskId = props.messageTaskId;
  const role = category === 'messages' ? messageRole : 'all';
  const history = category === 'messages' ? messageHistory : 'all';
  // New runtime messages offer a refresh without restarting this frozen scan.
  const requestKey = JSON.stringify([
    search,
    category,
    scopeKey,
    fileScopeStatus,
    messageTaskId,
    role,
    history,
  ]);
  return useMemo<SearchQueryContext>(
    () => ({ requestKey, search, category, scope, fileScopeStatus, messageTaskId, role, history }),
    [requestKey, search, category, scope, fileScopeStatus, messageTaskId, role, history],
  );
}

function useSearchQueries(
  context: SearchQueryContext,
  callbacks: { current: SearchPaletteProps },
  closed: { current: boolean },
  generation: { current: number },
) {
  const [state, setState] = useState<MetadataState>({ key: '', groups: emptyGroups() });
  const [messageState, setMessageState] = useState<MessageState>({
    key: '',
    group: emptyMessages(),
  });
  const currentKey = useRef(context.requestKey);
  currentKey.current = context.requestKey;
  const messageStateRef = useRef(messageState);
  messageStateRef.current = messageState;
  const serials = useRef<Record<Domain, number>>({
    conversations: 0,
    messages: 0,
    projects: 0,
    knowledge: 0,
    files: 0,
  });
  const inFlight = useRef(new Set<Domain>());
  const [queries] = useState(
    () =>
      new SearchQueryDriver(
        {
          closed,
          generation,
          currentKey,
          serials,
          inFlight,
          callbacks,
          setState,
          setMessageState,
          messageStateRef,
        },
        window.horae,
      ),
  );
  useEffect(() => queries.start(context), [queries, context]);
  return {
    state,
    messageState,
    groups: state.key === context.requestKey ? state.groups : emptyGroups(),
    messages: messageState.key === context.requestKey ? messageState.group : emptyMessages(),
    load: (domain: MetadataDomain, cursor?: Cursor) =>
      void queries.load(context, domain, generation.current, cursor),
    loadMessages: (cursor?: string) =>
      void queries.loadMessages(context, generation.current, cursor),
  };
}

function searchResults(
  props: SearchPaletteProps,
  context: SearchQueryContext,
  reads: ReturnType<typeof useSearchQueries>,
  commandLimit: number,
) {
  const { category, search, messageTaskId } = context;
  const shownDomains = domains.filter(
    (domain) =>
      (category === 'all' || category === domain) && (domain !== 'messages' || !!messageTaskId),
  );
  const commandMatches = filterCommands(props.commands, search);
  const commandRows: ResultRow[] = commandMatches
    .slice(0, category === 'all' ? 6 : commandLimit)
    .map((command) => ({
      key: `command:${command.id}`,
      label: command.label,
      detail:
        command.enabled === false
          ? (command.reason ?? t('当前不可用'))
          : (command.shortcut ?? command.detail ?? ''),
      icon: command.icon ?? 'keyboard',
      chip: !!command.shortcut && command.enabled !== false,
      disabled: command.enabled === false,
      invoke: command.invoke,
    }));
  const commandsVisible = category === 'all' || category === 'commands';
  const rows = [
    ...(commandsVisible ? commandRows : []),
    ...shownDomains.flatMap((domain) =>
      domain === 'messages' ? reads.messages.items : reads.groups[domain].items,
    ),
  ];
  const allEmpty =
    category === 'all' &&
    !!search &&
    commandMatches.length === 0 &&
    shownDomains.every((domain) => {
      if (domain === 'messages')
        return (
          reads.messages.page?.complete && reads.messages.page.total === 0 && !reads.messages.error
        );
      if (domain === 'files' && context.fileScopeStatus === 'unavailable') return true;
      return reads.groups[domain].total === 0 && !reads.groups[domain].error;
    });
  const totalHits =
    shownDomains.reduce(
      (sum, domain) =>
        sum +
        (domain === 'messages'
          ? (reads.messages.page?.total ?? 0)
          : (reads.groups[domain].total ?? 0)),
      0,
    ) + (commandsVisible ? commandMatches.length : 0);
  return {
    shownDomains,
    allEmpty,
    commandRows,
    commandCount: commandMatches.length,
    enabledRows: rows.filter((row) => !row.disabled),
    totalHits,
  };
}

export function useSearchPaletteController(props: SearchPaletteProps) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<Category>(props.initialCategory ?? 'all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [commandLimit, setCommandLimit] = useState(category === 'all' ? 8 : 20);
  const [messageRole, setMessageRole] = useState<SearchQueryContext['role']>('all');
  const [messageHistory, setMessageHistory] = useState<SearchQueryContext['history']>('all');
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [previousFocus] = useState(searchOrigin);
  const closed = useRef(false);
  const generation = useRef(0);
  const callbacks = useRef(props);
  callbacks.current = props;
  const id = useId();
  const context = useSearchContext(props, query, category, messageRole, messageHistory);
  const reads = useSearchQueries(context, callbacks, closed, generation);
  const interaction = useSearchPaletteInteraction({
    panel,
    input,
    previousFocus,
    closed,
    generation,
    callbacks,
    setSelectedKey,
    state: reads.state,
    messageState: reads.messageState,
    category,
  });
  useEffect(() => {
    setSelectedKey(null);
    setCommandLimit(category === 'all' ? 8 : 20);
  }, [context.requestKey, category]);
  const changeQuery = (value: string) => {
    if (value.trim() !== context.search) {
      generation.current++;
      setSelectedKey(null);
    }
    setQuery(value);
  };
  const results = searchResults(props, context, reads, commandLimit);
  return {
    ...context,
    ...reads,
    ...interaction,
    ...results,
    highlighted: enterTarget(results.enabledRows, selectedKey),
    panel,
    input,
    id,
    query,
    selectedKey,
    setSelectedKey,
    messageRole,
    messageHistory,
    messageNextSequence: props.messageNextSequence,
    fileScopeMessage: props.fileScopeMessage,
    onRetryFileScope: props.onRetryFileScope,
    changeQuery,
    clearQuery: () => {
      changeQuery('');
      input.current?.focus();
    },
    changeCategory: (value: Category) => {
      if (category === value) return;
      generation.current++;
      setCategory(value);
      props.onCategory?.(value);
      setSelectedKey(null);
    },
    changeRole: (value: SearchQueryContext['role']) => {
      if (value === messageRole) return;
      generation.current++;
      setMessageRole(value);
    },
    changeHistory: (value: SearchQueryContext['history']) => {
      if (value === messageHistory) return;
      generation.current++;
      setMessageHistory(value);
    },
    moreCommands: () => setCommandLimit((value) => value + 20),
  };
}

export type SearchPaletteModel = ReturnType<typeof useSearchPaletteController>;
