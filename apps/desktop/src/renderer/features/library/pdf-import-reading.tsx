import { finishedImport } from './pdf-import-protocol.js';
import type { RefObject } from 'react';
import { useEffect, useState } from 'react';

import {
  type KnowledgePdfImport,
  type KnowledgePdfImportsPage,
} from '../../../../../../packages/contracts/src/pdf-api.js';
import { failureText } from './knowledge-reader-types.js';
export function usePdfImportHistory(
  historyOffset: number,
  historyRetry: number,
  expanded: boolean,
) {
  const [history, setHistory] = useState<KnowledgePdfImportsPage | null>(null);
  const [historyError, setHistoryError] = useState('');
  const [historyLoading, setHistoryLoading] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    let active = true;
    setHistoryLoading(true);
    setHistoryError('');
    setHistory(null);
    void window.horae
      .listKnowledgePdfImports({ offset: historyOffset, limit: 5 })
      .then((result) => {
        if (active) setHistory(result);
      })
      .catch((failure: unknown) => {
        if (active) setHistoryError(failureText(failure));
      })
      .finally(() => {
        if (active) setHistoryLoading(false);
      });
    return () => {
      active = false;
    };
  }, [historyOffset, historyRetry, expanded]);
  return { history, historyError, historyLoading };
}
export function usePendingPdfImport(
  pendingId: string | null,
  historyRetry: number,
  currentId: RefObject<string | null>,
  acceptJob: (job: KnowledgePdfImport, requestId: string) => void,
  setError: (value: string) => void,
) {
  useEffect(() => {
    if (!pendingId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const found = await window.horae.getKnowledgePdfImport({ requestId: pendingId });
        if (!active || currentId.current !== pendingId) return;
        if (found) {
          acceptJob(found, pendingId);
          if (!finishedImport(found) && found.state !== 'RECOVERY_REQUIRED')
            timer = setTimeout(() => void read(), 1200);
        }
      } catch (failure) {
        if (active) setError(failureText(failure));
      }
    };
    void read();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [pendingId, historyRetry]);
}
