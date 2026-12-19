import { t } from './i18n.js';
import { createResearchStateReader } from './research-read-driver.js';
import { createResearchSourceReader } from './research-source-driver.js';
import { taskReadIdentity } from './task-read-identity.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  KnowledgeDocument,
  KnowledgeSummary,
} from '../../../../packages/contracts/src/knowledge.js';
import type { UserResearchSourcesPage as SourceRoster } from '../../../../packages/contracts/src/research-source-query.js';
import type {
  ResearchSource,
  UserResearchView,
} from '../../../../packages/contracts/src/research.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { ResearchEvidenceProps } from './research-ui.js';
export function useResearchData(
  task: UserTaskView,
  onReviewAck: ResearchEvidenceProps['onReviewAck'],
  onViewChange: ResearchEvidenceProps['onViewChange'],
) {
  const taskId = task.view.task.id;
  const [data, setData] = useState<UserResearchView | null>(null),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true);
  const generation = useRef(0),
    alive = useRef(true),
    ackCallback = useRef(onReviewAck),
    viewCallback = useRef(onViewChange);
  ackCallback.current = onReviewAck;
  viewCallback.current = onViewChange;
  const scopeIdentity = taskReadIdentity(task.view.task);
  const identity = useRef(scopeIdentity);
  if (identity.current !== scopeIdentity) {
    identity.current = scopeIdentity;
    generation.current++;
  }
  const reader = useRef<ReturnType<typeof createResearchStateReader> | null>(null);
  const refresh = useCallback(() => reader.current?.refresh() ?? Promise.resolve(), [taskId]);
  useEffect(() => {
    alive.current = true;
    const current = createResearchStateReader({
      taskId,
      identity: () => identity.current,
      generation,
      alive,
      read: () => window.horae.getUserResearch({ taskId }),
      loading: setLoading,
      publish: (next) => {
        setData(next);
        viewCallback.current?.(next);
        setError('');
      },
      failed: (message) => {
        setError(message);
        setData(null);
        ackCallback.current?.(null);
      },
    });
    reader.current = current;
    const unsubscribe = window.horae.onChange(() => void current.refresh());
    return () => {
      alive.current = false;
      generation.current++;
      current.dispose();
      if (reader.current === current) reader.current = null;
      unsubscribe();
    };
  }, [taskId]);
  useEffect(() => {
    void refresh();
  }, [task.view.task.revision, scopeIdentity, refresh]);
  return {
    data,
    setData,
    error,
    setError,
    loading,
    refresh,
    generation,
    alive,
    ackCallback,
    viewCallback,
    scopeIdentity,
  };
}
export function useResearchSourcePreview(
  task: UserTaskView,
  perform: ResearchEvidenceProps['perform'],
  onArtifact: ResearchEvidenceProps['onArtifact'],
  alive: { current: boolean },
) {
  const taskId = task.view.task.id;
  const sourceOpenGeneration = useRef(0);
  const scopeIdentity = taskReadIdentity(task.view.task);
  const sourceIdentity = useRef(scopeIdentity);
  const [sourceDocument, setSourceDocument] = useState<{
    document: KnowledgeDocument;
    collection: KnowledgeSummary;
    pageIndex?: number;
    returnFocus: HTMLElement | null;
    authorizationVersion: number;
  } | null>(null);
  sourceIdentity.current = scopeIdentity;
  const openSource = (source: ResearchSource) => {
    const version = ++sourceOpenGeneration.current;
    if (source.kind === 'PROJECT') {
      setSourceDocument(null);
      onArtifact(source.artifactHash);
      return;
    }
    const returnFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void perform('research-source:' + source.id, async () => {
      const scope = {
        kind: 'TASK' as const,
        taskId,
        expectedAuthorizationVersion: task.view.task.authorizationVersion,
      };
      const identity = { ...source.knowledge, scope };
      const registered = await window.horae.getKnowledgeDocument(identity);
      if (
        registered.artifactHash !== source.artifactHash ||
        task.knowledgeCollection?.id !== source.knowledge.collectionId ||
        task.knowledgeCollection.generationHash !== source.knowledge.generationHash
      )
        throw new Error(t('来源已不属于当前资料授权，请重新核对。'));
      const page =
        registered.mediaType === 'application/pdf'
          ? await window.horae.getKnowledgeDocumentTextPage({
              ...identity,
              offsetBytes: source.offsetBytes,
              maxBytes: Math.min(16384, Math.max(4, source.bytesLength)),
            })
          : null;
      if (
        !alive.current ||
        sourceOpenGeneration.current !== version ||
        sourceIdentity.current !== scopeIdentity
      )
        return;
      setSourceDocument({
        document: registered,
        collection: task.knowledgeCollection,
        ...(page?.pdfSpans?.[0] ? { pageIndex: page.pdfSpans[0].pageIndex } : {}),
        authorizationVersion: scope.expectedAuthorizationVersion,
        returnFocus,
      });
    });
  };
  useEffect(() => {
    sourceOpenGeneration.current++;
    setSourceDocument(null);
  }, [scopeIdentity]);

  return { sourceDocument, setSourceDocument, sourceOpenGeneration, openSource };
}
export function useResearchSourceRoster(
  taskId: string,
  sourceQuery: string,
  editorOpen: boolean,
  policyEnabled: boolean,
  revision: number,
  alive: { current: boolean },
  authorityIdentity: string,
) {
  const [roster, setRoster] = useState<SourceRoster | null>(null),
    [rosterError, setRosterError] = useState(''),
    [rosterLoading, setRosterLoading] = useState(false);
  const rosterRef = useRef(roster);
  rosterRef.current = roster;
  const rosterGeneration = useRef(0),
    rosterBusy = useRef(false);
  const key = JSON.stringify([taskId, sourceQuery.trim(), authorityIdentity]),
    identity = useRef(key);
  identity.current = key;
  const query = useRef(sourceQuery.trim());
  query.current = sourceQuery.trim();
  const reader = useRef<ReturnType<typeof createResearchSourceReader> | null>(null);
  const startedKey = useRef<string | null>(null);
  const loadSources = useCallback(
    (cursor?: NonNullable<SourceRoster['nextCursor']>) =>
      reader.current?.load(cursor) ?? Promise.resolve(),
    [taskId],
  );
  useEffect(() => {
    const current = createResearchSourceReader({
      taskId,
      identity: () => identity.current,
      query: () => query.current,
      generation: rosterGeneration,
      alive,
      roster: () => rosterRef.current,
      read: (input) => window.horae.getUserResearchSources(input),
      publish: (update) => {
        setRoster(update);
        setRosterError('');
      },
      loading: (value) => {
        rosterBusy.current = value;
        setRosterLoading(value);
      },
      failed: setRosterError,
    });
    reader.current = current;
    return () => {
      current.dispose();
      rosterGeneration.current++;
      rosterBusy.current = false;
      if (reader.current === current) reader.current = null;
    };
  }, [taskId]);
  useEffect(() => {
    startedKey.current = null;
    rosterGeneration.current++;
    reader.current?.clear();
    rosterBusy.current = false;
    setRoster(null);
    setRosterError('');
    setRosterLoading(false);
    if (!editorOpen || !policyEnabled) return;
    const timer = setTimeout(() => {
      startedKey.current = key;
      void loadSources();
    }, 150);
    return () => {
      clearTimeout(timer);
      rosterGeneration.current++;
      reader.current?.clear();
      rosterBusy.current = false;
    };
  }, [key, editorOpen, policyEnabled, loadSources]);
  useEffect(() => {
    if (editorOpen && policyEnabled && startedKey.current === key)
      void reader.current?.invalidate();
  }, [revision]);
  return {
    roster,
    setRoster,
    rosterError,
    rosterLoading,
    rosterGeneration,
    rosterBusy,
    loadSources,
  };
}
