import { useEffect, useState } from 'react';
import type { UserCollaborationStagesPage } from '../../../../packages/contracts/src/collaboration.js';
import { collaborationPhaseLabels } from './presentation.js';

export function CollaborationHistory({
  taskId,
  currentPlanId,
  revision,
  onArtifact,
}: {
  taskId: string;
  currentPlanId: string | null;
  revision: number;
  onArtifact: (hash: string) => void;
}) {
  const [page, setPage] = useState<UserCollaborationStagesPage | null>(null);
  const [afterOrdinal, setAfterOrdinal] = useState(0);
  const [previous, setPrevious] = useState<number[]>([]);
  const [generation, setGeneration] = useState('');
  const [scope, setScope] = useState('all');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const value = generation.trim();
    if (value && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      setError('接续编号需要是正整数。');
      setPage(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    void window.horae
      .getUserCollaborationStages({
        taskId,
        afterOrdinal,
        limit: 16,
        ...(scope === 'current' && currentPlanId ? { planId: currentPlanId } : {}),
        ...(value ? { generation: Number(value) } : {}),
      })
      .then((result) => {
        if (active) setPage(result);
      })
      .catch((failure: Error) => {
        if (active) setError(failure.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [taskId, currentPlanId, revision, afterOrdinal, generation, scope]);
  const reset = () => {
    setAfterOrdinal(0);
    setPrevious([]);
  };
  return (
    <section className="collaboration-full-history" aria-label="完整审阅阶段历史">
      <div className="collaboration-history-filters">
        <label>
          配置范围
          <select
            value={scope}
            onChange={(event) => {
              setScope(event.target.value);
              reset();
            }}
          >
            <option value="all">全部配置</option>
            <option value="current" disabled={!currentPlanId}>
              当前配置
            </option>
          </select>
        </label>
        <label>
          接续编号（可选）
          <input
            type="number"
            min={1}
            value={generation}
            placeholder="全部"
            onChange={(event) => {
              setGeneration(event.target.value);
              reset();
            }}
          />
        </label>
      </div>
      {loading && <p role="status">正在读取阶段记录…</p>}
      {error && (
        <p role="alert" className="model-reason">
          无法读取阶段历史：{error}
        </p>
      )}
      {page && !error && (
        <>
          <p className="form-note">共 {page.total} 个阶段 · 按任务执行顺序排列</p>
          {page.stages.length ? (
            <div className="collaboration-history">
              {page.stages.map((stage) => (
                <button
                  type="button"
                  key={stage.id}
                  onClick={() => onArtifact(stage.stageArtifactHash)}
                >
                  <span>
                    #{stage.ordinal} {collaborationPhaseLabels[stage.phase]} · 第 {stage.round} 轮
                  </span>
                  <small>
                    {stage.planId === currentPlanId ? '当前配置' : '先前配置'} · 接续{' '}
                    {stage.generation} · 查看原件 ↗
                  </small>
                </button>
              ))}
            </div>
          ) : (
            <p className="form-note">此范围没有已提交的阶段记录。</p>
          )}
          <div className="collaboration-history-pages">
            <button
              type="button"
              disabled={loading || !previous.length}
              onClick={() => {
                setAfterOrdinal(previous.at(-1)!);
                setPrevious((items) => items.slice(0, -1));
              }}
            >
              上一页阶段
            </button>
            <button
              type="button"
              disabled={loading || !page.hasMore || page.nextAfterOrdinal === null}
              onClick={() => {
                if (page.nextAfterOrdinal !== null) {
                  setPrevious((items) => [...items, afterOrdinal]);
                  setAfterOrdinal(page.nextAfterOrdinal);
                }
              }}
            >
              下一页阶段
            </button>
          </div>
        </>
      )}
    </section>
  );
}
