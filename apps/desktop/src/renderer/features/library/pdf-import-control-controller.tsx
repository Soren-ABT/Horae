import { t } from '../../i18n.js';
import { usePdfImportHistory, usePendingPdfImport } from './pdf-import-reading.js';
import { importRequestKey, pendingImportId, finishedImport } from './pdf-import-protocol.js';
import { useEffect, useRef, useState } from 'react';
import type { KnowledgeSummary } from '../../../../../../packages/contracts/src/knowledge.js';
import {
  KnowledgePdfImportSchema,
  type KnowledgePdfImport,
} from '../../../../../../packages/contracts/src/pdf-api.js';
import { failureText } from './knowledge-reader-types.js';
export type PdfImportControlProps = {
  disabled?: boolean;
  onImported?: (summary: KnowledgeSummary) => void;
  onSelectCollection?: (summary: KnowledgeSummary) => void;
};
export function usePdfImportControlController({
  disabled = false,
  onImported,
  onSelectCollection,
}: PdfImportControlProps) {
  const [pendingId, setPendingId] = useState(pendingImportId);
  const [job, setJob] = useState<KnowledgePdfImport | null>(null);
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyRetry, setHistoryRetry] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(Boolean(pendingId));
  const alive = useRef(true);
  const currentId = useRef(pendingId);
  const serial = useRef(0);
  const delivered = useRef(new Set<string>());
  const importedCallback = useRef(onImported);
  importedCallback.current = onImported;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      serial.current++;
    };
  }, []);
  const forgetPending = (requestId: string) => {
    if (pendingImportId() === requestId) localStorage.removeItem(importRequestKey);
    if (currentId.current === requestId) {
      currentId.current = null;
      setPendingId(null);
    }
  };
  const acceptJob = (raw: KnowledgePdfImport, requestId: string) => {
    const next = KnowledgePdfImportSchema.parse(raw);
    if (next.requestId !== requestId) throw new Error(t('PDF 导入回执身份不匹配。'));
    setJob((prior) =>
      prior?.requestId === next.requestId && prior.revision > next.revision ? prior : next,
    );
    if (finishedImport(next)) forgetPending(requestId);
    if (
      next.state === 'READY' &&
      next.collection &&
      !delivered.current.has(next.collection.generationHash)
    ) {
      delivered.current.add(next.collection.generationHash);
      importedCallback.current?.(next.collection);
    }
  };
  const { history, historyError, historyLoading } = usePdfImportHistory(
    historyOffset,
    historyRetry,
    expanded,
  );
  usePendingPdfImport(pendingId, historyRetry, currentId, acceptJob, setError);
  const startImport = async () => {
    if (busy || disabled) return;
    const request = ++serial.current;
    setError('');
    setExpanded(true);
    setBusy(true);
    try {
      const stored = pendingImportId();
      if (stored && currentId.current && stored !== currentId.current)
        throw new Error(t('另一个资料入口仍有未确认的导入，请先核对该导入记录。'));
      let requestId = currentId.current ?? stored;
      if (!requestId) {
        requestId = crypto.randomUUID();
        localStorage.setItem(importRequestKey, JSON.stringify({ requestId }));
        currentId.current = requestId;
        setPendingId(requestId);
      } else {
        currentId.current = requestId;
        setPendingId(requestId);
      }
      const result = await window.horae.importKnowledgePdfs({ requestId });
      if (!alive.current || request !== serial.current) return;
      if (result) acceptJob(result, requestId);
      else forgetPending(requestId); // Only a confirmed native picker cancellation releases this identity.
      setHistoryRetry((value) => value + 1);
    } catch (failure) {
      if (alive.current && request === serial.current) setError(failureText(failure));
    } finally {
      if (alive.current && request === serial.current) setBusy(false);
    }
  };
  const controlImport = async (target: KnowledgePdfImport, action: 'cancel' | 'resume') => {
    if (busy || disabled || (currentId.current && currentId.current !== target.requestId)) return;
    const request = ++serial.current;
    setBusy(true);
    setError('');
    try {
      const stored = pendingImportId();
      if (stored && stored !== target.requestId)
        throw new Error(t('另一个资料入口仍有未确认的导入，请先核对该导入记录。'));
      localStorage.setItem(importRequestKey, JSON.stringify({ requestId: target.requestId }));
      currentId.current = target.requestId;
      setPendingId(target.requestId);
      const result = await window.horae[
        action === 'cancel' ? 'cancelKnowledgePdfImport' : 'resumeKnowledgePdfImport'
      ]({ requestId: target.requestId, expectedRevision: target.revision });
      if (!alive.current || request !== serial.current) return;
      acceptJob(result, target.requestId);
      setHistoryRetry((value) => value + 1);
    } catch (failure) {
      if (alive.current && request === serial.current) setError(failureText(failure));
    } finally {
      if (alive.current && request === serial.current) setBusy(false);
    }
  };
  const jobs = [
    ...(job
      ? [
          history?.items.find(
            (item) => item.requestId === job.requestId && item.revision > job.revision,
          ) ?? job,
        ]
      : []),
    ...(history?.items ?? []).filter((item) => item.requestId !== job?.requestId),
  ];
  return {
    disabled,
    onSelectCollection,
    pendingId,
    job,
    historyOffset,
    setHistoryOffset,
    setHistoryRetry,
    error,
    busy,
    expanded,
    setExpanded,
    history,
    historyError,
    historyLoading,
    startImport,
    controlImport,
    jobs,
  };
}
