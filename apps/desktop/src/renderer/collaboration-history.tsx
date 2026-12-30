import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { UserCollaborationStagesPage } from '../../../../packages/contracts/src/collaboration.js';
import { readProposal } from './collaboration-history-proposal.js';
import { Button, Dialog } from './design/primitives.js';
import { t } from './i18n.js';
import { Icon } from './icons.js';
import { collaborationPhaseLabels } from './presentation.js';
import type { ReviewHistoryScope } from './collaboration-history-scope.js';
import './collaboration-history.css';

type Stage = UserCollaborationStagesPage['stages'][number];
function stageTitle(stage: Stage) {
  return (
    '#' +
    stage.ordinal +
    ' ' +
    t(collaborationPhaseLabels[stage.phase]) +
    ' · ' +
    t('第 {round} 轮', { round: stage.round })
  );
}

function StageDialog({ stage, close }: { stage: Stage; close: () => void }) {
  const [body, setBody] = useState<Awaited<ReturnType<typeof readProposal>> | 'failed' | null>(
    null,
  );
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setBody(null);
    void readProposal(
      { phase: stage.phase, artifactHash: stage.artifactHash },
      window.horae.getArtifact,
    ).then(
      (result) => {
        if (live) setBody(result);
      },
      () => {
        if (live) setBody('failed');
      },
    );
    return () => {
      live = false;
    };
  }, [stage, retry]);
  return (
    <Dialog
      open
      className="past-review-layer"
      title={stageTitle(stage)}
      onClose={close}
      footer={
        <Button data-initial-focus onClick={close}>
          {t('关闭')}
        </Button>
      }
    >
      <section className="past-review-copy">
        <p className="past-review-note">{t('这是历史模型提案，仅供查阅，未经独立验证。')}</p>
        {!body ? (
          <p role="status">{t('正在读取阶段记录…')}</p>
        ) : body === 'failed' ? (
          <div>
            <p role="alert">{t('无法核对这份历史提案。')}</p>
            <Button onClick={() => setRetry((value) => value + 1)}>{t('重试')}</Button>
          </div>
        ) : (
          <>
            <p dir="auto">{body.message}</p>
            {body.comments.map((item) => (
              <div key={item.id} className="past-review-comment">
                <strong>{t(item.label)}</strong>
                <p dir="auto">{item.text}</p>
              </div>
            ))}
            <details>
              <summary>
                <Icon name="chevron" size={15} />
                {t('核对提案与阶段哈希')}
              </summary>
              <dl>
                <dt>{t('公开提案 SHA-256')}</dt>
                <dd>
                  <code>{stage.artifactHash}</code>
                </dd>
                <dt>{t('阶段回执 SHA-256')}</dt>
                <dd>
                  <code>{stage.stageArtifactHash}</code>
                </dd>
              </dl>
            </details>
          </>
        )}
      </section>
    </Dialog>
  );
}

type Result = { key: string; page: UserCollaborationStagesPage | null };
function useHistoryPage(
  taskId: string,
  planId: string | null,
  afterOrdinal: number,
  generation: string,
) {
  const [result, setResult] = useState<Result | null>(null);
  const [retry, setRetry] = useState(0);
  const value = generation.trim();
  const invalid = !!value && (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value)));
  const key = JSON.stringify([taskId, planId, afterOrdinal, value, retry]);
  useEffect(() => {
    if (invalid) return;
    let live = true;
    void window.horae
      .getUserCollaborationStages({
        taskId,
        afterOrdinal,
        limit: 16,
        ...(planId && { planId }),
        ...(value && { generation: Number(value) }),
      })
      .then(
        (page) => {
          if (!live) return;
          const fits = page.stages.every(
            (item) =>
              item.taskId === taskId &&
              (!planId || item.planId === planId) &&
              (!value || item.generation === Number(value)) &&
              item.ordinal > afterOrdinal,
          );
          setResult({ key, page: fits ? page : null });
        },
        () => {
          if (live) setResult({ key, page: null });
        },
      );
    return () => {
      live = false;
    };
  }, [taskId, planId, afterOrdinal, value, key, invalid]);
  return {
    invalid,
    page: result?.key === key ? result.page : undefined,
    retry: () => setRetry((count) => count + 1),
  };
}

function HistoryPages({ taskId, plans }: ReviewHistoryScope) {
  const [cursors, setCursors] = useState<number[]>([0]);
  const [generation, setGeneration] = useState('');
  const [planId, setPlanId] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const focusFirst = useRef(false);
  const { invalid, page, retry } = useHistoryPage(taskId, planId, cursors.at(-1)!, generation);
  useLayoutEffect(() => {
    if (!focusFirst.current || !page) return;
    focusFirst.current = false;
    list.current?.querySelector('button')?.focus();
  }, [page]);
  const reset = () => {
    focusFirst.current = false;
    setCursors([0]);
  };
  return (
    <section className="past-review-pages" aria-label={t('完整审阅阶段历史')}>
      <div className="past-review-filters">
        {plans.length > 1 && (
          <label>
            {t('配置范围')}
            <select
              value={planId ? String(plans.indexOf(planId) + 1) : ''}
              onChange={(event) => {
                setPlanId(plans[Number(event.currentTarget.value) - 1] ?? null);
                reset();
              }}
            >
              <option value="">{t('全部历史配置')}</option>
              {plans.map((id, index) => (
                <option key={id} value={String(index + 1)}>
                  {t('历史配置 {number}', { number: index + 1 })}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {t('接续编号（可选）')}
          <input
            type="number"
            min={1}
            step={1}
            aria-invalid={invalid}
            value={generation}
            placeholder={t('全部')}
            onChange={(event) => {
              setGeneration(event.currentTarget.value);
              reset();
            }}
          />
        </label>
      </div>
      {invalid ? (
        <p role="alert">{t('接续编号需要是正整数。')}</p>
      ) : page === undefined ? (
        <p role="status">{t('正在读取阶段记录…')}</p>
      ) : !page ? (
        <div>
          <p role="alert">{t('无法读取历史阶段，请重新加载。')}</p>
          <Button onClick={retry}>{t('重试')}</Button>
        </div>
      ) : !page.total ? (
        <p role="status">{t('此范围没有已提交的阶段记录。')}</p>
      ) : (
        <>
          <p className="past-review-note" role="status">
            {t('共 {count} 个阶段 · 按任务执行顺序排列', { count: page.total })}
          </p>
          {(page.hasMore || cursors.length > 1) && (
            <div className="past-review-paging">
              <Button
                size="sm"
                disabled={cursors.length === 1}
                onClick={() => {
                  focusFirst.current = true;
                  setCursors((current) => current.slice(0, -1));
                }}
              >
                {t('上一页阶段')}
              </Button>
              <span>{t('第 {page} 页', { page: cursors.length })}</span>
              <Button
                size="sm"
                disabled={!page.hasMore || page.nextAfterOrdinal === null}
                onClick={() => {
                  if (page.nextAfterOrdinal === null) return;
                  focusFirst.current = true;
                  setCursors([...cursors, page.nextAfterOrdinal]);
                }}
              >
                {t('下一页阶段')}
              </Button>
            </div>
          )}
          <div className="past-review-stages" ref={list}>
            {page.stages.map((entry) => (
              <button type="button" key={entry.id} onClick={() => setStage(entry)}>
                <span>
                  <strong>{stageTitle(entry)}</strong>
                  <small>
                    {plans.length > 1 &&
                      plans.includes(entry.planId) &&
                      t('历史配置 {number}', { number: plans.indexOf(entry.planId) + 1 }) + ' · '}
                    {t('接续 {generation} · 查看提案', { generation: entry.generation })}
                  </small>
                </span>
                <Icon name="chevron" size={15} />
              </button>
            ))}
          </div>
        </>
      )}
      {stage && <StageDialog stage={stage} close={() => setStage(null)} />}
    </section>
  );
}

export function CollaborationHistory(props: ReviewHistoryScope) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details
      className="panel-section past-review"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        <Icon name="chevron" size={15} />
        {props.earlier ? t('查找更早的审阅记录') : t('历史审阅记录')}
        <small>{t('只读')}</small>
      </summary>
      {expanded && <HistoryPages {...props} />}
    </details>
  );
}
