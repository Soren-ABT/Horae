import { t } from './i18n.js';
import { RESEARCH_UNKNOWN_COVERAGE } from '../../../../packages/contracts/src/research.js';
import { KnowledgeDocumentPreview } from './features/library/knowledge-document-preview.js';
import type { ResearchViewModel } from './research-controller.js';
import { ResearchEditor } from './research-editor-view.js';
import { claimTypes, unknownLabels } from './research-labels.js';
import { ClaimAssessment, RecomputedMetrics } from './research-comparison.js';
type ResearchDeliveryReviewProps = Pick<ResearchViewModel, 'acceptedReceipt' | 'terminal' | 'task'>;
export function ResearchDeliveryReview({
  acceptedReceipt,
  terminal,
  task,
}: ResearchDeliveryReviewProps) {
  // The chat now delivers directly. A legacy receipt remains inspectable on a closed task.
  if (!terminal) return null;
  return (
    <>
      <div className="research-review">
        <h4>{t('历史交付记录')}</h4>
        <p className="research-note">{t('证据包保留未检查的范围、假设与未决项。')}</p>
        {acceptedReceipt ? (
          <>
            <p className="research-readonly">
              {t('已由你接受 v')}
              {acceptedReceipt.researchDelivery!.dossier.revision} {t('· 检查范围有限')}
            </p>
            <details>
              <summary>{t('人工接收回执与核验用量')}</summary>
              <dl className="research-summary">
                <div>
                  <dt>{t('人审回执')}</dt>
                  <dd>{acceptedReceipt.id}</dd>
                </div>
                <div>
                  <dt>{t('对应检查')}</dt>
                  <dd>{acceptedReceipt.researchDelivery!.checkId}</dd>
                </div>
                <div>
                  <dt>{t('终审核验读取')}</dt>
                  <dd>
                    {acceptedReceipt.researchDelivery!.verificationUsage.scannedBytes.toLocaleString()}{' '}
                    {t('字节 ·')}{' '}
                    {acceptedReceipt.researchDelivery!.verificationUsage.physicalReads}{' '}
                    {t('次实际读取')}
                    {acceptedReceipt.researchDelivery!.verificationUsage.pdfOriginalBytes !==
                      undefined && (
                      <>
                        {' '}
                        {t('· PDF 原件')}{' '}
                        {acceptedReceipt.researchDelivery!.verificationUsage.pdfOriginalBytes.toLocaleString()}{' '}
                        {t('字节 /')}{' '}
                        {acceptedReceipt.researchDelivery!.verificationUsage.pdfOriginalReads}{' '}
                        {t('次读取')}
                      </>
                    )}
                  </dd>
                </div>
              </dl>
              <p className="research-note">
                {t('用量来自终审时的独立复核，科研结论仍需结合原始证据判断。')}
              </p>
            </details>
          </>
        ) : (
          <p className="research-readonly">
            {task.view.task.status === 'CANCELLED'
              ? t('任务已取消，已保存证据仅供查阅。')
              : t('任务已结束，未找到与当前证据包匹配的科研接收回执。')}
          </p>
        )}
      </div>
    </>
  );
}

type ResearchClaimsSummaryProps = Pick<ResearchViewModel, 'data'> & {
  data: NonNullable<ResearchViewModel['data']>;
};
export function ResearchClaimsSummary(props: ResearchClaimsSummaryProps) {
  const { data } = props;
  if (!data.draft) return null;

  return (
    <>
      <details>
        <summary>{t('主张、假设与未决项')}</summary>
        <ul className="research-claim-list">
          {data.draft.claims.map((claim) => {
            const assessment = data.assessments?.find((item) => item.claimId === claim.id);
            return (
              <li key={claim.id}>
                <strong>
                  {t(claimTypes[claim.type]!)} · {claim.id} v{claim.revision}
                </strong>
                <p>{claim.text}</p>
                <small>
                  {t('适用范围：')}
                  {claim.scope}
                </small>
                {claim.assumptions.length > 0 && (
                  <p>
                    {t('假设：')}
                    {claim.assumptions.join('；')}
                  </p>
                )}
                {assessment && (
                  <ClaimAssessment assessment={assessment} claim={claim} draft={data.draft!} />
                )}
              </li>
            );
          })}
        </ul>
        {data.draft.unresolved.map((item) => (
          <p key={item.id}>
            {item.required ? t('必需义务') : t('残余未知')}：{item.text}
          </p>
        ))}
      </details>
    </>
  );
}

type ResearchCheckCoverageProps = Pick<ResearchViewModel, 'data' | 'onArtifact'> & {
  data: NonNullable<ResearchViewModel['data']>;
};
export function ResearchCheckCoverage(props: ResearchCheckCoverageProps) {
  const { data, onArtifact } = props;
  if (!data.check) return null;

  return (
    <>
      <details>
        <summary>{t('检查覆盖与具体原因')}</summary>
        <ul className="research-source-list">
          {data.check.items.map((item, index) => (
            <li key={index}>
              <strong>
                {item.targetId} · {item.status}
              </strong>
              <p>{item.reason}</p>
              <small>
                {
                  (
                    {
                      SOURCE_BYTES_AND_REGISTRATION: t('覆盖：来源字节与登记关系'),
                      COMPUTATION_CONSISTENCY: t('覆盖：指定指标的计算一致性'),
                      REQUIRED_EVIDENCE_PRESENT: t('覆盖：必需证据是否登记'),
                      DECLARED_DIRECTION: t('覆盖范围为声明方向与重算差值是否一致'),
                    } as const
                  )[item.coverage]
                }
              </small>
              {item.recomputed && <RecomputedMetrics value={item.recomputed} />}
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="research-action"
          onClick={() => onArtifact(data.check!.artifactHash)}
        >
          {t('查看检查回执原件')}
        </button>
      </details>
    </>
  );
}

type ResearchPackageSummaryProps = Pick<
  ResearchViewModel,
  'data' | 'onArtifact' | 'locked' | 'checkResearch' | 'isPending'
> & { data: NonNullable<ResearchViewModel['data']> };
export function ResearchPackageSummary(props: ResearchPackageSummaryProps) {
  const { data, onArtifact, locked, checkResearch, isPending } = props;

  return (
    <>
      <dl className="research-summary">
        <div>
          <dt>{t('当前证据包')}</dt>
          <dd>
            {data.dossier
              ? `v${data.dossier.revision} · ${data.draft?.title ?? t('原件暂不可读')}`
              : t('尚未提交')}
          </dd>
        </div>
        <div>
          <dt>{t('范围')}</dt>
          <dd>
            {data.draft
              ? t('{length} 条主张 · {value2} 份来源 · {value3} 项计算', {
                  length: String(data.draft.claims.length),
                  value2: String(data.draft.sources.length),
                  value3: String(data.draft.analyses.length),
                })
              : t('等待草稿')}
          </dd>
        </div>
        <div>
          <dt>{t('版本适用性')}</dt>
          <dd>
            {
              (
                {
                  NONE: t('尚无证据包'),
                  CURRENT: t('当前版本'),
                  STALE: t('历史版本，需重新提议与检查'),
                  UNAVAILABLE: t('来源或原件不可用'),
                } as const
              )[data.freshness]
            }
          </dd>
        </div>
      </dl>
      <div className="research-actions">
        {data.dossier && (
          <button
            type="button"
            className="research-action"
            onClick={() => onArtifact(data.dossier!.artifactHash)}
          >
            {t('查看证据包原件')}
          </button>
        )}
        <button
          type="button"
          className="research-action"
          disabled={locked || !data.allowedActions.check || !data.dossier}
          onClick={checkResearch}
        >
          {isPending('research-check') ? t('正在检查…') : t('检查当前证据包')}
        </button>
      </div>
      {data.dossier?.previousDossier && (
        <details>
          <summary>{t('上一版本（只读）')}</summary>
          <p className="research-readonly">
            {t('旧证据包保留其原始来源与版本；查看不会把旧检查用于当前交付。')}
          </p>
          <button
            type="button"
            className="research-action"
            onClick={() => onArtifact(data.dossier!.previousDossier!.artifactHash)}
          >
            {t('查看证据包 v')}
            {data.dossier.previousDossier.revision} {t('原件')}
          </button>
        </details>
      )}
    </>
  );
}

type ResearchPackageChecksProps = Pick<ResearchViewModel, 'data' | 'onArtifact'> & {
  data: NonNullable<ResearchViewModel['data']>;
};
export function ResearchPackageChecks(props: ResearchPackageChecksProps) {
  const { data } = props;

  return (
    <>
      {data.claimReview && data.claimReview.total > 0 && (
        <p className="research-note">
          {t('主张中有')} {data.claimReview.conflicts} {t('项冲突、')}
          {data.claimReview.limited} {t('项受限、')}
          {data.claimReview.unassessed} {t('项依据待核。 展开“主张、假设与未决项”查看具体依据。')}
        </p>
      )}
      {data.check ? (
        <>
          <dl className="research-coverage">
            {data.check.items.map((item, index) => (
              <div key={`${item.kind}:${item.targetId}:${index}`}>
                <dt>
                  {item.coverage === 'DECLARED_DIRECTION'
                    ? t('声明方向核对')
                    : item.coverage === 'REQUIRED_EVIDENCE_PRESENT'
                      ? t('证据登记')
                      : item.kind === 'SOURCE_INTEGRITY'
                        ? t('SOURCE_INTEGRITY · 来源完整性')
                        : t('指标重算')}{' '}
                  · {item.targetId}
                </dt>
                <dd>
                  <span className="research-check-status" data-result={item.status}>
                    {item.status}
                  </span>
                </dd>
              </div>
            ))}
          </dl>
          <p className="research-note">
            {t(
              '来源完整性 PASS 表示原文与登记关系通过核对，指标 PASS 表示冻结数据上的计算通过复算。 请结合原始材料判断结论是否成立。HARNESS_ERROR 表示检查本身发生故障。',
            )}
          </p>
          <ResearchCheckCoverage {...props} data={data!} />
        </>
      ) : (
        <p className="research-note">{t('当前证据包尚未检查。')}</p>
      )}
      <div className="research-unchecked">
        <strong>{t('始终未检查的范围')}</strong>
        <ul>
          {RESEARCH_UNKNOWN_COVERAGE.map((item) => (
            <li key={item}>
              {(unknownLabels[item] ? t(unknownLabels[item]!) : undefined) ?? item} · NOT_CHECKED
            </li>
          ))}
        </ul>
      </div>
      {!!data.draft && <ResearchClaimsSummary {...props} data={data!} />}
    </>
  );
}

type ResearchEvidenceViewProps = Pick<
  ResearchViewModel,
  | 'data'
  | 'error'
  | 'loading'
  | 'refresh'
  | 'enableConfirmed'
  | 'locked'
  | 'setEnableConfirmed'
  | 'enableResearch'
  | 'isPending'
  | 'sourceDocument'
  | 'task'
  | 'taskId'
  | 'sourceOpenGeneration'
  | 'setSourceDocument'
  | 'onArtifact'
  | 'checkResearch'
  | 'editorOpen'
  | 'setEditorOpen'
  | 'editorSummary'
  | 'storageError'
  | 'local'
  | 'setLocal'
  | 'baseKey'
  | 'setStorageError'
  | 'importError'
  | 'staleDraft'
  | 'rebaseConfirmed'
  | 'submit'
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
  | 'acceptedReceipt'
  | 'terminal'
>;
export function ResearchEvidenceView(props: ResearchEvidenceViewProps) {
  const {
    data,
    error,
    loading,
    refresh,
    enableConfirmed,
    locked,
    setEnableConfirmed,
    enableResearch,
    isPending,
    sourceDocument,
    task,
    taskId,
    sourceOpenGeneration,
    setSourceDocument,
  } = props;

  return (
    <section className="research-evidence" aria-label={t('科研证据')}>
      <header>
        <h3>{t('科研证据')}</h3>
        <span className="research-note">
          {data?.policy
            ? t('契约 v{revision}', { revision: String(data.policy.revision) })
            : t('按需启用')}
        </span>
      </header>
      {error && (
        <p className="research-error" role="alert">
          {error}
        </p>
      )}
      {!data ? (
        <div className="research-actions">
          <span className="research-note">
            {loading ? t('正在读取科研契约…') : t('科研契约尚未读取。')}
          </span>
          {!loading && (
            <button type="button" className="research-action" onClick={() => void refresh()}>
              {t('重试读取科研证据')}
            </button>
          )}
        </div>
      ) : !data.policy ? (
        <>
          <p className="research-note">
            {t(
              '启用后，后续科研交付需要绑定当前证据包与检查记录。已有任务不会自动启用；历史交付收据保留原保证范围。',
            )}
          </p>
          <label className="research-checkbox">
            <input
              type="checkbox"
              checked={enableConfirmed}
              disabled={locked || !data.allowedActions.enable}
              onChange={(event) => setEnableConfirmed(event.target.checked)}
            />
            {t('我选择为当前任务启用科研证据契约。')}
          </label>
          <button
            type="button"
            className="research-action-primary"
            disabled={locked || !enableConfirmed || !data.allowedActions.enable}
            onClick={enableResearch}
          >
            {isPending('research-enable') ? t('正在启用…') : t('启用科研证据契约')}
          </button>
          {!data.allowedActions.enable && (
            <p className="research-note">{t('当前任务状态不允许启用此契约。')}</p>
          )}
        </>
      ) : (
        <>
          <ResearchPackageSummary {...props} data={data!} />
          <ResearchPackageChecks {...props} data={data!} />
          <ResearchEditor {...props} data={data!} />
          <ResearchDeliveryReview {...props} />
        </>
      )}
      {sourceDocument &&
        sourceDocument.authorizationVersion === task.view.task.authorizationVersion && (
          <KnowledgeDocumentPreview
            document={sourceDocument.document}
            collection={sourceDocument.collection}
            scope={{
              kind: 'TASK',
              taskId,
              expectedAuthorizationVersion: sourceDocument.authorizationVersion,
            }}
            {...(sourceDocument.pageIndex === undefined
              ? {}
              : { initialPageIndex: sourceDocument.pageIndex })}
            returnFocus={sourceDocument.returnFocus}
            onClose={() => {
              sourceOpenGeneration.current++;
              setSourceDocument(null);
            }}
          />
        )}
    </section>
  );
}
