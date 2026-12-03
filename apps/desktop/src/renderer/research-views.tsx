import { RESEARCH_UNKNOWN_COVERAGE } from '../../../../packages/contracts/src/research.js';
import { KnowledgeDocumentPreview } from './features/library/knowledge-library.js';
import type { ResearchViewModel } from './research-controller.js';
import { ResearchEditor } from './research-editor-view.js';
import { claimTypes, unknownLabels } from './research-labels.js';
type ResearchDeliveryReviewProps = Pick<
  ResearchViewModel,
  | 'acceptedReceipt'
  | 'terminal'
  | 'task'
  | 'onReviewAck'
  | 'acknowledgeChecked'
  | 'locked'
  | 'expectedAck'
>;
export function ResearchDeliveryReview(props: ResearchDeliveryReviewProps) {
  const { acceptedReceipt, terminal, task, onReviewAck, acknowledgeChecked, locked, expectedAck } =
    props;

  return (
    <>
      <div className="research-review">
        <h4>交付审阅范围</h4>
        <p className="research-note">
          人工确认的是交付范围。上述未检查范围会随证据包保留，不能由此视为已验证。
        </p>
        {acceptedReceipt ? (
          <>
            <p className="research-readonly">
              已由你接受 v{acceptedReceipt.researchDelivery!.dossier.revision} · 检查范围有限
            </p>
            <details>
              <summary>人工接收回执与核验用量</summary>
              <dl className="research-summary">
                <div>
                  <dt>人审回执</dt>
                  <dd>{acceptedReceipt.id}</dd>
                </div>
                <div>
                  <dt>对应检查</dt>
                  <dd>{acceptedReceipt.researchDelivery!.checkId}</dd>
                </div>
                <div>
                  <dt>终审核验读取</dt>
                  <dd>
                    {acceptedReceipt.researchDelivery!.verificationUsage.scannedBytes.toLocaleString()}{' '}
                    字节 · {acceptedReceipt.researchDelivery!.verificationUsage.physicalReads}{' '}
                    次实际读取
                    {acceptedReceipt.researchDelivery!.verificationUsage.pdfOriginalBytes !==
                      undefined && (
                      <>
                        {' '}
                        · PDF 原件{' '}
                        {acceptedReceipt.researchDelivery!.verificationUsage.pdfOriginalBytes.toLocaleString()}{' '}
                        字节 /{' '}
                        {acceptedReceipt.researchDelivery!.verificationUsage.pdfOriginalReads}{' '}
                        次读取
                      </>
                    )}
                  </dd>
                </div>
              </dl>
              <p className="research-note">
                这是终审时独立重核的读取用量；不代表新增模型调用或科研正确性证明。
              </p>
            </details>
          </>
        ) : terminal ? (
          <p className="research-readonly">
            {task.view.task.status === 'CANCELLED'
              ? '任务已取消，已保存证据仅供查阅，不能继续提交交付审阅。'
              : '任务已结束；未找到与当前证据包匹配的科研接收回执，已保存记录仅供查阅。'}
          </p>
        ) : (
          onReviewAck && (
            <label className="research-checkbox">
              <input
                type="checkbox"
                checked={acknowledgeChecked}
                disabled={locked || !expectedAck}
                onChange={(event) => onReviewAck(event.target.checked ? expectedAck : null)}
              />
              我已阅读当前证据包与检查回执，并确认上述未检查范围、包内未决项和假设将随本次交付保留。
            </label>
          )
        )}
        {!terminal && !expectedAck && (
          <p className="research-note">当前包、检查与候选尚未满足交付绑定条件。</p>
        )}
        {!terminal && acknowledgeChecked && (
          <p className="research-note">
            范围确认已记录到本次审阅；请在任务中使用“确认完成此版本”完成最终判断。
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
        <summary>主张、假设与未决项</summary>
        <ul className="research-claim-list">
          {data.draft.claims.map((claim) => (
            <li key={claim.id}>
              <strong>
                {claimTypes[claim.type]} · {claim.id} v{claim.revision}
              </strong>
              <p>{claim.text}</p>
              <small>适用范围：{claim.scope}</small>
              {claim.assumptions.length > 0 && <p>假设：{claim.assumptions.join('；')}</p>}
            </li>
          ))}
        </ul>
        {data.draft.unresolved.map((item) => (
          <p key={item.id}>
            {item.required ? '必需义务' : '残余未知'}：{item.text}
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
        <summary>检查覆盖与具体原因</summary>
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
                      SOURCE_BYTES_AND_REGISTRATION: '覆盖：来源字节与登记关系',
                      COMPUTATION_CONSISTENCY: '覆盖：指定指标的计算一致性',
                      REQUIRED_EVIDENCE_PRESENT: '覆盖：必需证据是否登记',
                    } as const
                  )[item.coverage]
                }
              </small>
              {item.recomputed && (
                <p>
                  重算 n={item.recomputed.n}；基线均值 {item.recomputed.baselineMean}
                  ；候选均值 {item.recomputed.candidateMean}；平均配对差{' '}
                  {item.recomputed.meanDifference}
                </p>
              )}
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="research-action"
          onClick={() => onArtifact(data.check!.artifactHash)}
        >
          查看检查回执原件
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
          <dt>当前证据包</dt>
          <dd>
            {data.dossier
              ? `v${data.dossier.revision} · ${data.draft?.title ?? '原件暂不可读'}`
              : '尚未提交'}
          </dd>
        </div>
        <div>
          <dt>范围</dt>
          <dd>
            {data.draft
              ? `${data.draft.claims.length} 条主张 · ${data.draft.sources.length} 份来源 · ${data.draft.analyses.length} 项计算`
              : '等待草稿'}
          </dd>
        </div>
        <div>
          <dt>版本适用性</dt>
          <dd>
            {
              (
                {
                  NONE: '尚无证据包',
                  CURRENT: '当前版本',
                  STALE: '历史版本，需重新提议与检查',
                  UNAVAILABLE: '来源或原件不可用',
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
            查看证据包原件
          </button>
        )}
        <button
          type="button"
          className="research-action"
          disabled={locked || !data.allowedActions.check || !data.dossier}
          onClick={checkResearch}
        >
          {isPending('research-check') ? '正在检查…' : '检查当前证据包'}
        </button>
      </div>
      {data.dossier?.previousDossier && (
        <details>
          <summary>上一版本（只读）</summary>
          <p className="research-readonly">
            旧证据包保留其原始来源与版本；查看不会把旧检查用于当前交付。
          </p>
          <button
            type="button"
            className="research-action"
            onClick={() => onArtifact(data.dossier!.previousDossier!.artifactHash)}
          >
            查看证据包 v{data.dossier.previousDossier.revision} 原件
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
      {data.check ? (
        <>
          <dl className="research-coverage">
            {data.check.items.map((item, index) => (
              <div key={`${item.kind}:${item.targetId}:${index}`}>
                <dt>
                  {item.kind === 'SOURCE_INTEGRITY' ? 'SOURCE_INTEGRITY · 来源完整性' : '指标重算'}{' '}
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
            来源完整性 PASS 仅核对原文与登记关系；指标 PASS
            仅核对冻结数据上的计算。两者均不是科研结论的验证。HARNESS_ERROR
            是检查故障，不能作为科研反证。
          </p>
          <ResearchCheckCoverage {...props} data={data!} />
        </>
      ) : (
        <p className="research-note">当前证据包尚未检查。</p>
      )}
      <div className="research-unchecked">
        <strong>始终未检查的范围</strong>
        <ul>
          {RESEARCH_UNKNOWN_COVERAGE.map((item) => (
            <li key={item}>{unknownLabels[item] ?? item} · NOT_CHECKED</li>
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
  | 'onReviewAck'
  | 'acknowledgeChecked'
  | 'expectedAck'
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
    <section className="research-evidence" aria-label="科研证据">
      <header>
        <h3>科研证据</h3>
        <span className="research-note">
          {data?.policy ? `契约 v${data.policy.revision}` : '按需启用'}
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
            {loading ? '正在读取科研契约…' : '科研契约尚未读取。'}
          </span>
          {!loading && (
            <button type="button" className="research-action" onClick={() => void refresh()}>
              重试读取科研证据
            </button>
          )}
        </div>
      ) : !data.policy ? (
        <>
          <p className="research-note">
            启用后，后续科研交付需要绑定当前证据包与检查记录。已有任务不会自动启用；历史交付收据保留原保证范围。
          </p>
          <label className="research-checkbox">
            <input
              type="checkbox"
              checked={enableConfirmed}
              disabled={locked || !data.allowedActions.enable}
              onChange={(event) => setEnableConfirmed(event.target.checked)}
            />
            我选择为当前任务启用科研证据契约。
          </label>
          <button
            type="button"
            className="research-action-primary"
            disabled={locked || !enableConfirmed || !data.allowedActions.enable}
            onClick={enableResearch}
          >
            {isPending('research-enable') ? '正在启用…' : '启用科研证据契约'}
          </button>
          {!data.allowedActions.enable && (
            <p className="research-note">当前任务状态不允许启用此契约。</p>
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
