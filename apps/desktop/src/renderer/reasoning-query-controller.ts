import { useCallback, useEffect, useRef } from 'react';
import { createReasoningQueryReader } from './reasoning-query-driver.js';
import type { Dispatch, SetStateAction } from 'react';
import type {
  StartUserReasoningInput,
  UserReasoningView,
} from '../../../../packages/contracts/src/reasoning-assist.js';
import type { UserReasoningHistory } from '../../../../packages/contracts/src/reasoning-history-index.js';
import type { ReasoningRequestScope } from './reasoning-request-scope.js';
type Setter<T> = Dispatch<SetStateAction<T>>;
export type QueryPorts = {
  /** Task + frozen authority identity; changes retire the old read scope. */
  authorityIdentity: string;
  taskId: string;
  offset: number;
  selectedId: string | null;
  generation: { current: number };
  selectedRef: { current: string | null };
  pendingRef: { current: StartUserReasoningInput | null };
  setOffset: Setter<number>;
  setList: Setter<UserReasoningHistory | null>;
  setDetail: Setter<UserReasoningView | null>;
  setCurrent: Setter<UserReasoningView | null>;
  setSelectedId: Setter<string | null>;
  storedPending: { error: string };
  setError: Setter<string>;
  rejectedRef: { current: string | null };
  acknowledge: (result: UserReasoningView, input: StartUserReasoningInput) => Promise<void>;
  revision: number;
  scope: ReasoningRequestScope;
};
export function useReasoningQueries(ports: QueryPorts) {
  const {
    authorityIdentity,
    taskId,
    offset,
    selectedId,
    acknowledge,
    revision,
    scope,
    generation,
  } = ports;
  const key = JSON.stringify([taskId, authorityIdentity, offset, selectedId]);
  const selected = useRef(key);
  selected.current = key;
  const reader = useRef<ReturnType<typeof createReasoningQueryReader> | null>(null);
  const refresh = useCallback(
    () => reader.current?.refresh() ?? Promise.resolve(),
    [key, acknowledge, scope],
  );
  useEffect(() => {
    const current = createReasoningQueryReader({
      ...ports,
      api: window.horae,
      isSelected: () => selected.current === key,
    });
    reader.current = current;
    void current.refresh();
    const unsubscribe = window.horae.onChange(() => void current.refresh());
    const timer = setInterval(() => void current.refresh(), 3000);
    return () => {
      current.dispose();
      generation.current++;
      if (reader.current === current) reader.current = null;
      unsubscribe();
      clearInterval(timer);
    };
  }, [refresh]);
  useEffect(() => {
    void refresh();
  }, [revision, refresh]);
  return refresh;
}
