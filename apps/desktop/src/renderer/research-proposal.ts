import { t } from './i18n.js';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { canonicalJson } from '../../../../packages/contracts/src/index.js';
import {
  ResearchDraftSchema,
  type UserResearchView,
} from '../../../../packages/contracts/src/research.js';
import type { UserTaskView } from '../../../../packages/contracts/src/user-task.js';
import type { useResearchDraft } from './research-editor-controller.js';
import type { useResearchData } from './research-read-controller.js';
type ProposalPorts = Pick<
  ReturnType<typeof useResearchData>,
  'data' | 'generation' | 'setData' | 'viewCallback' | 'ackCallback' | 'alive'
> &
  Pick<
    ReturnType<typeof useResearchDraft>,
    'local' | 'localRef' | 'staleDraft' | 'rebaseConfirmed' | 'setLocal'
  > & {
    task: UserTaskView;
    setImportError: Dispatch<SetStateAction<string>>;
    action: (label: string, job: () => Promise<unknown>) => void;
    setEditorOpen: Dispatch<SetStateAction<boolean>>;
    editorSummary: RefObject<HTMLElement | null>;
  };
export function createResearchProposal({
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
}: ProposalPorts) {
  const taskId = task.view.task.id;
  const submit = () => {
    if (!local || !data?.policy || !data.allowedActions.propose || (staleDraft && !rebaseConfirmed))
      return;
    if (local.advancedEdited) {
      setImportError(t('JSON 修改尚未应用。请先校验并应用，或重新载入当前草稿后提交。'));
      return;
    }
    const draft = ResearchDraftSchema.safeParse({
      ...local.draft,
      claims: local.draft.claims.map((claim) => {
        const current = data.draft?.claims.find((item) => item.id === claim.id);
        if (!current) return claim;
        const { revision: _old, ...oldContent } = current;
        const { revision: _next, ...nextContent } = claim;
        return {
          ...claim,
          revision:
            canonicalJson(oldContent) === canonicalJson(nextContent)
              ? current.revision
              : current.revision + 1,
        };
      }),
    });
    if (!draft.success) {
      setImportError(
        draft.error.issues
          .map((item) => item.message)
          .slice(0, 4)
          .join('；'),
      );
      return;
    }
    const submittedText = canonicalJson(local);
    const issuedGeneration = generation.current;
    action('research-propose', async () => {
      const next: UserResearchView = await window.horae.proposeUserResearch({
        taskId,
        expectedRevision: task.view.task.revision,
        expectedPolicyRevision: data.policy!.revision,
        dossierId: data.dossier?.id ?? local.dossierId,
        expectedDossierRevision: data.dossier?.revision ?? 0,
        draft: draft.data,
      });
      if (!alive.current || issuedGeneration !== generation.current) return;
      if (alive.current && localRef.current && canonicalJson(localRef.current) === submittedText) {
        // Commit the authoritative response alongside the pristine draft, so
        // its sync effect cannot replace the new draft with the prior dossier.
        generation.current++;
        setData(next);
        viewCallback.current?.(next);
        setLocal({
          ...localRef.current,
          draft: next.draft ?? draft.data,
          dirty: false,
          baseKey: JSON.stringify([
            next.policy?.revision,
            next.dossier?.id,
            next.dossier?.revision,
            task.view.task.inputVersion,
            task.view.task.contractVersion,
            task.view.task.authorizationVersion,
            task.view.task.ownerEpoch,
          ]),
        });
        setEditorOpen(false);
        editorSummary.current?.focus();
      }
      ackCallback.current?.(null);
    });
  };
  return submit;
}

export function createResearchPackageCommands(
  task: UserTaskView,
  data: UserResearchView | null,
  action: (label: string, job: () => Promise<unknown>) => void,
) {
  const taskId = task.view.task.id;
  const enableResearch = () =>
    action('research-enable', () =>
      window.horae.enableUserResearch({
        taskId,
        expectedRevision: task.view.task.revision,
        reason: '用户显式启用科研证据契约；后续交付绑定当前证据包、有限检查和未验证范围。',
      }),
    );
  const checkResearch = () =>
    action('research-check', () =>
      window.horae.checkUserResearch({
        taskId,
        expectedRevision: task.view.task.revision,
        expectedPolicyRevision: data!.policy!.revision,
        dossier: {
          id: data!.dossier!.id,
          revision: data!.dossier!.revision,
          artifactHash: data!.dossier!.artifactHash,
        },
      }),
    );
  return { enableResearch, checkResearch };
}
