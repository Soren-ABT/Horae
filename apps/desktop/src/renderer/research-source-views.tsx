import { t } from './i18n.js';
import { canonicalJson } from '../../../../packages/contracts/src/index.js';
import {
  RESEARCH_LIMITS,
  ResearchDraftSchema,
  type ResearchDraft,
} from '../../../../packages/contracts/src/research.js';
import type { ResearchViewModel } from './research-controller.js';
import { claimTypes, errorMessage, relationLabels, sourceLabel } from './research-labels.js';
import { ComparisonEditor } from './research-comparison.js';
type ResearchClaimEditorProps = Pick<ResearchViewModel, 'mutateDraft'> & {
  claim: ResearchDraft['claims'][number];
  index: number;
};
export function ResearchClaimEditor(props: ResearchClaimEditorProps) {
  const { mutateDraft, claim, index } = props;

  return (
    <>
      <div className="research-claim-editor" key={claim.id}>
        <div className="research-section-heading">
          <h4>
            {t('主张')} {index + 1}
          </h4>
          <button
            type="button"
            className="research-action"
            onClick={() =>
              mutateDraft((old) => ({
                ...old,
                claims: old.claims
                  .filter((item) => item.id !== claim.id)
                  .map((item) => ({
                    ...item,
                    dependsOn: item.dependsOn.filter((id) => id !== claim.id),
                  })),
                links: old.links.filter((item) => item.claimId !== claim.id),
              }))
            }
          >
            {t('移除主张')} {index + 1}
          </button>
        </div>
        <label>
          {t('类型')}
          <select
            value={claim.type}
            onChange={(event) =>
              mutateDraft((old) => ({
                ...old,
                claims: old.claims.map((item) =>
                  item.id === claim.id
                    ? { ...item, type: event.target.value as typeof claim.type }
                    : item,
                ),
              }))
            }
          >
            {Object.entries(claimTypes).map(([value, label]) => (
              <option key={value} value={value}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('主张正文')}
          <textarea
            value={claim.text}
            maxLength={8192}
            onChange={(event) =>
              mutateDraft((old) => ({
                ...old,
                claims: old.claims.map((item) =>
                  item.id === claim.id ? { ...item, text: event.target.value } : item,
                ),
              }))
            }
          />
        </label>
        <label>
          {t('适用条件')}
          <textarea
            value={claim.scope}
            maxLength={4096}
            onChange={(event) =>
              mutateDraft((old) => ({
                ...old,
                claims: old.claims.map((item) =>
                  item.id === claim.id ? { ...item, scope: event.target.value } : item,
                ),
              }))
            }
          />
        </label>
        <label className="research-checkbox">
          <input
            type="checkbox"
            checked={claim.required}
            onChange={(event) =>
              mutateDraft((old) => ({
                ...old,
                claims: old.claims.map((item) =>
                  item.id === claim.id ? { ...item, required: event.target.checked } : item,
                ),
              }))
            }
          />
          {t('此主张是交付中的必需义务')}
        </label>
        <ComparisonEditor claim={claim} mutateDraft={mutateDraft} />
        <small>
          {t('稳定 ID：')}
          {claim.id} {t('· 假设与依赖可在高级 JSON 中编辑。')}
        </small>
      </div>
    </>
  );
}

type ResearchSourceRosterProps = Pick<
  ResearchViewModel,
  | 'sourceQuery'
  | 'rosterGeneration'
  | 'rosterBusy'
  | 'setRoster'
  | 'setSourceQuery'
  | 'rosterError'
  | 'roster'
  | 'draft'
  | 'mutateDraft'
  | 'openSource'
  | 'rosterLoading'
  | 'loadSources'
>;
export function ResearchSourceRoster(props: ResearchSourceRosterProps) {
  const {
    sourceQuery,
    rosterError,
    roster,
    draft,
    mutateDraft,
    openSource,
    rosterLoading,
    loadSources,
  } = props;

  return (
    <>
      <details>
        <summary>{t('从真实读取记录选择来源')}</summary>
        <p className="research-note">
          {t(
            '这里只列出当前根任务已经成功读取的来源。加入草稿不会新增权限；保存和检查时会重新核对读取回执与当前授权。',
          )}
        </p>
        <label>
          {t('筛选已读取来源')}
          <input
            value={sourceQuery}
            maxLength={256}
            onChange={(event) => {
              props.rosterGeneration.current++;
              props.rosterBusy.current = false;
              props.setRoster(null);
              props.setSourceQuery(event.target.value);
            }}
          />
        </label>
        {rosterError && (
          <p className="research-error" role="alert">
            {rosterError}
          </p>
        )}
        {roster && (
          <p className="research-note">
            {roster.complete
              ? t('已显示 {length} / {total} 项真实来源', {
                  length: String(roster.items.length),
                  total: String(roster.total),
                })
              : t('已找到 {length} 项来源，扫描尚未完成', {
                  length: String(roster.items.length),
                })}{' '}
            {t('· 已核对')} {roster.scannedBytes.toLocaleString()} {t('字节')}
          </p>
        )}
        {!!roster?.unavailableCount && (
          <details>
            <summary>
              {t('本批')} {roster.unavailableCount} {t('条读取记录不可列入核验')}
            </summary>
            <p className="research-note">
              {t('这些是读取身份或原件核验问题，不是科研结论的反证。')}
            </p>
            <ul className="research-source-list">
              {roster.unavailable.map((item) => (
                <li key={item.toolRequestId}>
                  <strong>
                    {item.toolRequestId} · {item.status}
                  </strong>
                  <p>{item.reason}</p>
                </li>
              ))}
            </ul>
          </details>
        )}
        <ul className="research-source-list">
          {roster?.items.map((item) => (
            <li key={item.source.id}>
              <strong>{item.label}</strong>
              <p>
                {item.readSpan.startBytes}–{item.readSpan.endBytes} / {item.readSpan.totalBytes}{' '}
                {t('字节 ·')} {item.readSpan.wholeFile ? t('完整文件已读取') : t('已读取片段')}
              </p>
              <small>{item.source.id}</small>
              <div className="research-actions">
                <button
                  type="button"
                  className="research-action"
                  disabled={
                    draft!.sources.some((source) => source.id === item.source.id) ||
                    draft!.sources.length >= RESEARCH_LIMITS.sources
                  }
                  onClick={() =>
                    mutateDraft((old) => {
                      if (old.sources.some((source) => source.id === item.source.id)) return old;
                      return { ...old, sources: [...old.sources, item.source] };
                    })
                  }
                >
                  {draft!.sources.some((source) => source.id === item.source.id)
                    ? t('已加入草稿')
                    : t('加入草稿')}
                </button>
                <button
                  type="button"
                  className="research-action"
                  onClick={() => openSource(item.source)}
                >
                  {t('查看已保存原件')}
                </button>
              </div>
            </li>
          ))}
        </ul>
        {rosterLoading && (
          <p className="research-note" role="status">
            {t('正在读取来源目录…')}
          </p>
        )}
        {roster?.complete && roster.total === 0 && !rosterLoading && (
          <p className="research-note">
            {t(
              '当前没有可选择的成功读取来源。先在已授权的任务推进中实际读取资料或项目文本，再刷新列表。',
            )}
          </p>
        )}
        <div className="research-actions">
          <button
            type="button"
            className="research-action"
            disabled={rosterLoading}
            onClick={() => void loadSources()}
          >
            {t('刷新读取来源')}
          </button>
          {roster?.nextCursor && (
            <button
              type="button"
              className="research-action"
              disabled={rosterLoading}
              onClick={() => void loadSources(roster.nextCursor!)}
            >
              {roster.complete ? t('更多读取来源') : t('继续扫描已读来源')}
            </button>
          )}
        </div>
      </details>
    </>
  );
}

type ResearchSourceRelationsProps = Pick<
  ResearchViewModel,
  | 'draft'
  | 'openSource'
  | 'selectedClaim'
  | 'setSelectedClaim'
  | 'selectedSource'
  | 'setSelectedSource'
  | 'relation'
  | 'setRelation'
  | 'rationale'
  | 'setRationale'
  | 'mutateDraft'
>;
export function ResearchSourceRelations(props: ResearchSourceRelationsProps) {
  const {
    draft,
    openSource,
    selectedClaim,
    setSelectedClaim,
    selectedSource,
    setSelectedSource,
    relation,
    setRelation,
    rationale,
    setRationale,
    mutateDraft,
  } = props;

  return (
    <>
      <details>
        <summary>{t('已选择来源与证据关系')}</summary>
        <ul className="research-source-list">
          {draft!.sources.map((source) => (
            <li key={source.id}>
              <strong>{sourceLabel(source)}</strong>
              <p>
                {source.offsetBytes}–{source.offsetBytes + source.bytesLength} {t('字节 ·')}{' '}
                {source.id}
              </p>
              <button type="button" className="research-action" onClick={() => openSource(source)}>
                {t('查看来源原件')}
              </button>
            </li>
          ))}
        </ul>
        {draft!.sources.length > 0 && draft!.claims.length > 0 && (
          <>
            <label>
              {t('关联主张')}
              <select
                value={selectedClaim}
                onChange={(event) => setSelectedClaim(event.target.value)}
              >
                <option value="">{t('选择主张')}</option>
                {draft!.claims.map((claim, index) => (
                  <option key={claim.id} value={claim.id}>
                    {t('主张')} {index + 1} · {claim.text.slice(0, 30) || t('待填写')}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('关联来源')}
              <select
                value={selectedSource}
                onChange={(event) => setSelectedSource(event.target.value)}
              >
                <option value="">{t('选择来源')}</option>
                {draft!.sources.map((source) => (
                  <option key={source.id} value={source.id}>
                    {sourceLabel(source)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('关系')}
              <select
                value={relation}
                onChange={(event) => setRelation(event.target.value as typeof relation)}
              >
                {Object.entries(relationLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('解释理由')}
              <textarea
                value={rationale}
                maxLength={2048}
                onChange={(event) => setRationale(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="research-action"
              disabled={
                !draft!.claims.some((item) => item.id === selectedClaim) ||
                !draft!.sources.some((item) => item.id === selectedSource) ||
                !rationale.trim() ||
                draft!.links.length >= RESEARCH_LIMITS.links
              }
              onClick={() => {
                mutateDraft((old) => ({
                  ...old,
                  links: [
                    ...old.links,
                    {
                      id: crypto.randomUUID(),
                      claimId: selectedClaim,
                      evidence: { kind: 'SOURCE', sourceId: selectedSource },
                      relation,
                      rationale: rationale.trim(),
                    },
                  ],
                }));
                setRationale('');
              }}
            >
              {t('登记这条解释关系')}
            </button>
          </>
        )}
        {draft!.links.map((link, index) => (
          <p key={index}>
            {link.claimId} · {t(relationLabels[link.relation]!)} ·{' '}
            {link.evidence.kind === 'SOURCE' ? link.evidence.sourceId : link.evidence.analysisId}
            <br />
            {link.rationale}
          </p>
        ))}
      </details>
    </>
  );
}

type ResearchAdvancedDraftProps = Pick<
  ResearchViewModel,
  'local' | 'setLocal' | 'draft' | 'mutateDraft' | 'setImportError'
>;
export function ResearchAdvancedDraft(props: ResearchAdvancedDraftProps) {
  const { local, setLocal, draft, mutateDraft, setImportError } = props;
  if (!local) return null;

  return (
    <>
      <details>
        <summary>{t('高级 JSON：数据重算、依赖与未知项')}</summary>
        <p className="research-note">
          {t(
            '可编辑 analyses、links、assumptions、dependsOn 和 unresolved。配对差使用 paired-metrics-v1，缺失值拒绝。reported 必须填写 n、baselineMean、candidateMean、meanDifference。来源必须来自实际读取记录。',
          )}
        </p>
        <p className="research-note">
          {t(
            '配对数据须为完整 UTF-8 JSON，version 为 1，kind 为 paired-observations，rows 为含唯一 id、baseline、candidate 的记录数组（1–1024 行）。数值须有限且绝对值不超过 10¹²，不允许缺失值、额外字段或重复 JSON 键。数据来源必须覆盖完整文件（≤64 KiB）， 单个未完整读取的片段不能用来重算整份数据。',
          )}
        </p>
        <p className="research-note">
          {t(
            '分组准确率使用 grouped-accuracy-v1，数据 kind 为 grouped-accuracy，version 为 1。 每行提供唯一 id、样本量 n、baselineCorrect 和 candidateCorrect。 protocol.metric 选 EQUAL_GROUP_ACCURACY 或 POOLED_ACCURACY，missing 为 REJECT。 reported.n 填分组数，准确率用百分数，差值用百分点。检查会同时给出两种口径。',
          )}
        </p>
        <button
          type="button"
          className="research-action"
          onClick={() =>
            setLocal((old) =>
              old
                ? {
                    ...old,
                    advanced: JSON.stringify(old.draft, null, 2),
                    advancedEdited: false,
                  }
                : old,
            )
          }
        >
          {t('载入当前草稿到 JSON')}
        </button>
        <label>
          {t('科研证据草稿 JSON')}
          <textarea
            className="research-json"
            aria-label={t('科研证据草稿 JSON')}
            value={local.advanced}
            maxLength={524288}
            onChange={(event) =>
              setLocal((old) =>
                old
                  ? {
                      ...old,
                      dirty: true,
                      advanced: event.target.value,
                      advancedEdited: true,
                    }
                  : old,
              )
            }
          />
        </label>
        <button
          type="button"
          className="research-action"
          onClick={() => {
            try {
              const imported = ResearchDraftSchema.parse(JSON.parse(local.advanced));
              const known = new Map(
                draft!.sources.map((source) => [source.id, canonicalJson(source)]),
              );
              if (imported.sources.some((source) => known.get(source.id) !== canonicalJson(source)))
                throw new Error(t('JSON 不能创建或改写来源身份；请先从真实读取来源中选择。'));
              mutateDraft(() => imported);
              setLocal((old) => (old ? { ...old, advancedEdited: false } : old));
              setImportError('');
            } catch (failure) {
              setImportError(errorMessage(failure));
            }
          }}
        >
          {t('校验并应用 JSON 到本机草稿')}
        </button>
      </details>
    </>
  );
}
