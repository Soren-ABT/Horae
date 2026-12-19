import { t } from '../../i18n.js';
import { useEffect, useMemo, useState } from 'react';
import { isMarkdownPath } from '../../document-format.js';
import type { WorkspaceFilePage } from '../../../../../../packages/contracts/src/workspace.js';
import type { DiffRow, LineDiff } from '../../document-diff.js';
import { readWorkspaceDiff, readWorkspaceFilePair } from '../../workspace-file-read.js';
import type { WorkspaceFileTab } from '../../workspace-presentation.js';

export function useFilePreview(taskId: string, file: WorkspaceFileTab, visible: boolean) {
  const [pair, setPair] = useState<Awaited<ReturnType<typeof readWorkspaceFilePair>> | null>(null);
  const [diff, setDiff] = useState<LineDiff | null>(null);
  const [error, setError] = useState('');
  const [diffError, setDiffError] = useState('');
  const [diffPreference, setShowDiff] = useState<boolean | null>(null);
  const head = pair?.[0];
  const base = pair?.[1];
  const canCompare = !!base && !!head && base.artifactHash !== head.artifactHash;
  const showDiff =
    canCompare &&
    (diffPreference ?? (!base.missing && (head.missing || !isMarkdownPath(file.path))));
  useEffect(() => {
    if (!visible || pair || error) return;
    let live = true;
    void readWorkspaceFilePair(taskId, file)
      .then((pages) => {
        if (live) setPair(pages);
      })
      .catch((failure: unknown) => {
        if (live) setError(failure instanceof Error ? failure.message : t('无法读取文件'));
      });
    return () => {
      live = false;
    };
  }, [taskId, file, visible, pair, error]);
  useEffect(() => {
    if (!visible || !pair || !showDiff || diff || diffError) return;
    const request = new AbortController();
    void readWorkspaceDiff(taskId, file, request.signal, pair)
      .then((result) => {
        if (!request.signal.aborted) setDiff(result);
      })
      .catch((failure: unknown) => {
        if (!request.signal.aborted)
          setDiffError(failure instanceof Error ? failure.message : t('无法读取差异'));
      });
    return () => request.abort();
  }, [taskId, file, visible, pair, showDiff, diff, diffError]);
  const source = useFilePages(taskId, file.path, (head?.missing ? base : head) ?? null);
  const rows = useMemo(() => {
    if (showDiff && diff?.status === 'ready')
      return diff.rows.map((row) => ({
        kind: row.kind,
        line: row.newLine ?? row.oldLine,
        text: row.text.replace(/\r?\n$/, ''),
      }));
    if (!source.text) return [];
    return source.text
      .replace(/\r?\n$/, '')
      .split(/\r?\n/)
      .map((text, index) => ({ kind: 'context' as DiffRow['kind'], line: index + 1, text }));
  }, [showDiff, diff, source.text]);
  const retry = () => {
    if (pair && diffError) {
      setDiffError('');
      return;
    }
    setError('');
    setPair(null);
    setDiff(null);
  };
  return {
    head,
    initialTruncated: (head?.missing ? base : head)?.truncated ?? false,
    rows,
    source,
    error: error || (showDiff ? diffError : ''),
    retry,
    showDiff,
    setShowDiff,
    canCompare,
    limited: showDiff && diff?.status === 'limit',
    sourceVisible: !showDiff || diff?.status === 'limit',
    loading: !pair || (showDiff && !diff),
  };
}

function useFilePages(taskId: string, path: string, first: WorkspaceFilePage | null) {
  const [extra, setExtra] = useState<{ text: string; page: WorkspaceFilePage } | null>(null);
  const [offset, setOffset] = useState<number | null>(null);
  const [error, setError] = useState('');
  const page = extra?.page ?? first;
  useEffect(() => {
    if (offset === null || !first) return;
    let live = true;
    void window.horae
      .getRevisionFile({ taskId, path, revisionHash: first.revisionHash, offsetBytes: offset })
      .then((next) => {
        if (!live) return;
        setExtra((old) => ({ page: next, text: (old?.text ?? '') + next.text }));
      })
      .catch((failure: unknown) => {
        if (live) setError(failure instanceof Error ? failure.message : t('无法读取后续内容'));
      })
      .finally(() => {
        if (live) setOffset(null);
      });
    return () => {
      live = false;
    };
  }, [taskId, path, first, offset]);
  return {
    page,
    text: (first?.text ?? '') + (extra?.text ?? ''),
    error,
    busy: offset !== null,
    loadMore: () => {
      setError('');
      setOffset(page?.nextOffsetBytes ?? null);
    },
  };
}
