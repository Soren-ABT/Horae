import { useRef, useState } from 'react';
import type { ResearchDraft } from '../../../../packages/contracts/src/research.js';
import { useResearchDelivery } from './research-delivery.js';
import { useResearchDraft } from './research-editor-controller.js';
import { errorMessage, relationLabels } from './research-labels.js';
import { createResearchPackageCommands, createResearchProposal } from './research-proposal.js';
import {
  useResearchData,
  useResearchSourcePreview,
  useResearchSourceRoster,
} from './research-read-controller.js';
import type { ResearchEvidenceProps } from './research-ui.js';
export function useResearchEvidenceController({
  task,
  busy,
  isPending,
  perform,
  onArtifact,
  reviewAck,
  onReviewAck,
  onViewChange,
}: ResearchEvidenceProps) {
  const taskId = task.view.task.id;
  const {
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
  } = useResearchData(task, onReviewAck, onViewChange);
  const sourceState = useResearchSourcePreview(task, perform, onArtifact, alive);

  const draftState = useResearchDraft(task, data);
  const { local, setLocal, localRef, rebaseConfirmed, staleDraft } = draftState;

  const [enableConfirmed, setEnableConfirmed] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [importError, setImportError] = useState('');

  const [selectedClaim, setSelectedClaim] = useState('');
  const [selectedSource, setSelectedSource] = useState('');
  const [relation, setRelation] = useState<keyof typeof relationLabels>('SUPPORTS');
  const [rationale, setRationale] = useState('');
  const [sourceQuery, setSourceQuery] = useState('');

  const editorSummary = useRef<HTMLElement>(null);

  const rosterState = useResearchSourceRoster(
    taskId,
    sourceQuery,
    editorOpen,
    !!data?.policy,
    task.view.task.revision,
    alive,
    scopeIdentity,
  );

  const mutateDraft = (update: (draft: ResearchDraft) => ResearchDraft) => {
    setLocal((old) => (old ? { ...old, dirty: true, draft: update(old.draft) } : old));
    setImportError('');
  };
  const action = (label: string, job: () => Promise<unknown>) => {
    void perform(label, async () => {
      try {
        await job();
        if (alive.current) {
          generation.current++;
          setError('');
          await refresh();
        }
      } catch (failure) {
        if (alive.current) {
          setError(errorMessage(failure));
          ackCallback.current?.(null);
        }
        throw failure;
      }
    });
  };
  const locked = !!busy || loading;
  const submit = createResearchProposal({
    task,
    data,
    local,
    localRef,
    staleDraft,
    rebaseConfirmed,
    setImportError,
    action,
    generation,
    setData,
    setLocal,
    setEditorOpen,
    editorSummary,
    viewCallback,
    ackCallback,
    alive,
  });
  const deliveryState = useResearchDelivery(task, data, loading, reviewAck, ackCallback);
  const draft = local?.draft;
  const packageCommands = createResearchPackageCommands(task, data, action);
  return {
    ...packageCommands,
    ...draftState,
    ...sourceState,
    ...rosterState,
    ...deliveryState,
    mutateDraft,
    sourceQuery,
    setSourceQuery,
    draft,
    selectedClaim,
    setSelectedClaim,
    selectedSource,
    setSelectedSource,
    relation,
    setRelation,
    rationale,
    setRationale,
    setImportError,
    data,
    taskId,
    editorOpen,
    setEditorOpen,
    editorSummary,
    importError,
    locked,
    submit,
    isPending,
    task,
    onReviewAck,
    onArtifact,
    action,
    error,
    loading,
    refresh,
    enableConfirmed,
    setEnableConfirmed,
  };
}
export type ResearchViewModel = ReturnType<typeof useResearchEvidenceController>;
