import { t } from './i18n.js';
import { RESEARCH_LIMITS } from '../../../../packages/contracts/src/research.js';
import type { ResearchViewModel } from './research-controller.js';
import { blankDraft } from './research-draft.js';
import {
  ResearchAdvancedDraft,
  ResearchClaimEditor,
  ResearchSourceRelations,
  ResearchSourceRoster,
} from './research-source-views.js';
type ResearchDraftRevisionControlsProps = Pick<
  ResearchViewModel,
  | 'staleDraft'
  | 'rebaseConfirmed'
  | 'setRebaseConfirmed'
  | 'data'
  | 'setLocal'
  | 'taskId'
  | 'baseKey'
  | 'setImportError'
> & { data: NonNullable<ResearchViewModel['data']> };
export function ResearchDraftRevisionControls(props: ResearchDraftRevisionControlsProps) {
  const {
    staleDraft,
    rebaseConfirmed,
    setRebaseConfirmed,
    data,
    setLocal,
    taskId,
    baseKey,
    setImportError,
  } = props;

  return (
    <>
      {staleDraft && (
        <label className="research-checkbox">
          <input
            type="checkbox"
            checked={rebaseConfirmed}
            onChange={(event) => setRebaseConfirmed(event.target.checked)}
          />
          {t('已保存版本发生变化；保留本机草稿。我已核对，准备以当前版本重新提交。')}
        </label>
      )}
      {staleDraft && data.draft && (
        <button
          type="button"
          className="research-action"
          onClick={() => {
            setLocal({
              version: 1,
              taskId,
              dossierId: data.dossier!.id,
              baseKey,
              dirty: false,
              draft: data.draft!,
              advanced: '',
              advancedEdited: false,
            });
            setImportError('');
          }}
        >
          {t('用当前证据包替换本机草稿')}
        </button>
      )}
    </>
  );
}

type ResearchClaimsEditorProps = Pick<ResearchViewModel, 'draft' | 'mutateDraft'>;
export function ResearchClaimsEditor(props: ResearchClaimsEditorProps) {
  const { draft, mutateDraft } = props;

  return (
    <>
      <label>
        {t('证据包标题')}
        <input
          value={draft!.title}
          maxLength={256}
          onChange={(event) => mutateDraft((old) => ({ ...old, title: event.target.value }))}
        />
      </label>
      {draft!.claims.map((claim, index) => (
        <ResearchClaimEditor key={claim.id} {...{ claim, index, mutateDraft }} />
      ))}
      <button
        type="button"
        className="research-action"
        disabled={draft!.claims.length >= RESEARCH_LIMITS.claims}
        onClick={() =>
          mutateDraft((old) => ({
            ...old,
            claims: [
              ...old.claims,
              {
                id: crypto.randomUUID(),
                revision: 1,
                text: '',
                type: 'HYPOTHESIS',
                scope: '',
                assumptions: [],
                dependsOn: [],
                required: false,
              },
            ],
          }))
        }
      >
        {t('添加主张')}
      </button>
    </>
  );
}

type ResearchEditorProps = Pick<
  ResearchViewModel,
  | 'editorOpen'
  | 'setEditorOpen'
  | 'editorSummary'
  | 'storageError'
  | 'local'
  | 'setLocal'
  | 'taskId'
  | 'data'
  | 'baseKey'
  | 'setStorageError'
  | 'importError'
  | 'locked'
  | 'staleDraft'
  | 'rebaseConfirmed'
  | 'submit'
  | 'isPending'
  | 'setRebaseConfirmed'
  | 'setImportError'
  | 'draft'
  | 'mutateDraft'
  | 'sourceQuery'
  | 'rosterGeneration'
  | 'rosterBusy'
  | 'setRoster'
  | 'setSourceQuery'
  | 'rosterError'
  | 'roster'
  | 'openSource'
  | 'rosterLoading'
  | 'loadSources'
  | 'selectedClaim'
  | 'setSelectedClaim'
  | 'selectedSource'
  | 'setSelectedSource'
  | 'relation'
  | 'setRelation'
  | 'rationale'
  | 'setRationale'
> & { data: NonNullable<ResearchViewModel['data']> };
export function ResearchEditor(props: ResearchEditorProps) {
  const {
    editorOpen,
    setEditorOpen,
    editorSummary,
    storageError,
    local,
    setLocal,
    taskId,
    data,
    baseKey,
    setStorageError,
    importError,
    locked,
    staleDraft,
    rebaseConfirmed,
    submit,
    isPending,
  } = props;

  return (
    <>
      <details open={editorOpen} onToggle={(event) => setEditorOpen(event.currentTarget.open)}>
        <summary ref={editorSummary}>{t('编辑与提交草稿')}</summary>
        <p className="research-note">
          {t('草稿和证据关系是提交者的解释。来源检查与计算检查不会自动证明这些解释。')}
        </p>
        {storageError && (
          <p className="research-error" role="alert">
            {storageError}
          </p>
        )}
        {!local ? (
          <button
            type="button"
            className="research-action"
            onClick={() => {
              setLocal({
                version: 1,
                taskId,
                dossierId: data.dossier?.id ?? crypto.randomUUID(),
                baseKey,
                dirty: false,
                draft: data.draft ?? blankDraft(),
                advanced: '',
                advancedEdited: false,
              });
              setStorageError('');
            }}
          >
            {t('从当前证据包建立本机草稿')}
          </button>
        ) : (
          <div className="research-form">
            <ResearchDraftRevisionControls {...props} data={data!} />
            <ResearchClaimsEditor {...props} />
            <ResearchSourceRoster {...props} />
            <ResearchSourceRelations {...props} />
            <ResearchAdvancedDraft {...props} />
            {importError && (
              <p className="research-error" role="alert">
                {importError}
              </p>
            )}
            <button
              type="button"
              className="research-action-primary"
              disabled={locked || !data.allowedActions.propose || (staleDraft && !rebaseConfirmed)}
              onClick={submit}
            >
              {isPending('research-propose') ? t('正在保存…') : t('提交为新证据包版本')}
            </button>
            <small>{t('保存与检查不会启动模型、增加推进轮次或自动执行实验。')}</small>
          </div>
        )}
      </details>
    </>
  );
}
