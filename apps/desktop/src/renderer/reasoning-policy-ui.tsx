import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import type {
  UserReasoningPolicyView,
  UserReasoningTriggersPage,
  ReasoningAutoAdvisory,
} from '../../../../packages/contracts/src/reasoning-assist.js';

export function useReasoningPolicy(taskId: string, revision: number) {
  const [data, setData] = useState<UserReasoningPolicyView | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    window.horae.getUserReasoningPolicy({ taskId }).then(
      (next) => {
        if (current) {
          setData(next);
          setError('');
        }
      },
      (reason: unknown) => {
        if (current) setError(reason instanceof Error ? reason.message : t('推理设置读取失败'));
      },
    );
    return () => {
      current = false;
    };
  }, [taskId, revision]);
  return { data: data?.policy.taskId === taskId ? data : null, error };
}
const triggerStates = {
  STARTED: '已启动',
  SKIPPED: '未触发',
  REJECTED: '未准入',
  ADVISORY_RETURNED: '建议已返回',
  DISPOSITIONED: '主线已回应',
  CANCELLED: '已取消',
  FAILED: '失败',
  DIALOGUE_NEEDS_INPUT: '双助手等待补充',
  DIALOGUE_CONVERGED: '讨论报告已就绪',
  DIALOGUE_LIMITED: '已给出条件性结果',
  DIALOGUE_DELIVERED: '双助手报告已交回',
};
const triggerReasons: Record<string, string> = {
  EXISTING_RUN_ALLOWANCE_REQUIRED: '已授权步数不足',
  AUTO_BUDGET_PROTECTED: '可用额度不足',
  REASONING_POOL_EMPTY: '没有可用的推理模型',
  RUN_AUTO_LIMIT: '本次推进已有自动讨论',
  EVIDENCE_ALREADY_CONSUMED: '相同问题已处理',
};

export function ReasoningTriggerHistory({
  taskId,
  onOpenUnit,
  onArtifact,
}: {
  taskId: string;
  onOpenUnit: (workUnitId: string) => void;
  onArtifact: (hash: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<UserReasoningTriggersPage | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!open) return;
    let version = 0;
    const read = () => {
      const issued = ++version;
      window.horae.getUserReasoningTriggers({ taskId, offset, limit: 16 }).then(
        (next) => {
          if (issued === version) {
            setPage(next);
            setError(false);
          }
        },
        () => {
          if (issued === version) setError(true);
        },
      );
    };
    read();
    const unsubscribe = window.horae.onChange(read);
    return () => {
      version++;
      unsubscribe();
    };
  }, [offset, open, taskId]);

  return (
    <details
      className="rd-disclosure rd-history"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{t('自动触发记录')}</summary>
      {open &&
        (error ? (
          <p role="alert">{t('读取失败')}</p>
        ) : !page ? (
          <p role="status">{t('读取中…')}</p>
        ) : page.total === 0 ? (
          <p>{t('暂无记录')}</p>
        ) : (
          <>
            <div className="rd-history-list">
              {page.triggers.map((trigger) => (
                <div className="rd-history-item" key={trigger.id} data-reason={trigger.reason}>
                  {trigger.workUnitId ? (
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => onOpenUnit(trigger.workUnitId!)}
                    >
                      {t(triggerStates[trigger.status]!)}
                    </button>
                  ) : (
                    <span>{t(triggerStates[trigger.status]!)}</span>
                  )}
                  {(triggerReasons[trigger.reason]
                    ? t(triggerReasons[trigger.reason]!)
                    : undefined) && (
                    <small>
                      {triggerReasons[trigger.reason]
                        ? t(triggerReasons[trigger.reason]!)
                        : undefined}
                    </small>
                  )}
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => onArtifact(trigger.artifactHash)}
                  >
                    {t('触发依据')}
                  </button>
                </div>
              ))}
            </div>
            {(offset > 0 || page.nextOffset !== null) && (
              <div className="row-actions">
                <button
                  className="text-button"
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - 16))}
                >
                  {t('上一页')}
                </button>
                <button
                  className="text-button"
                  disabled={page.nextOffset === null}
                  onClick={() => setOffset(page.nextOffset!)}
                >
                  {t('下一页')}
                </button>
              </div>
            )}
          </>
        ))}
    </details>
  );
}
export const advisoryDispositions = {
  USE_AS_HYPOTHESIS: '作为待验证假设使用',
  RETAIN: '保留主线判断',
  REJECT: '未采用建议',
  NEEDS_INPUT: '仍需更多信息',
};
export function AdvisoryDisclosure({
  advisories,
  onOpen,
  onArtifact,
}: {
  advisories: ReasoningAutoAdvisory[];
  onOpen: (id: string) => void;
  onArtifact: (hash: string) => void;
}) {
  if (!advisories.length) return null;
  return (
    <details className="reasoning-advisory-disclosure">
      <summary>
        {t('包含')} {advisories.length} {t('条未独立验证的自动建议')}
      </summary>
      <p>
        {t(
          '这些是模型诊断建议，检查覆盖为空。主线回应不构成独立证明；接受当前结果前请检查其适用范围。',
        )}
      </p>
      {advisories.map((advisory) => (
        <article key={advisory.triggerId}>
          <strong>{t('未验证建议 · 无独立检查覆盖')}</strong>
          {advisory.status === 'STALE' && <small>{t('来源已变化，仅供历史查看')}</small>}
          {advisory.disposition && (
            <>
              <p>
                {t(advisoryDispositions[advisory.disposition.decision]!)}：
                {advisory.disposition.reason}
              </p>
              <button
                className="text-button"
                onClick={() => onArtifact(advisory.disposition!.artifactHash)}
              >
                {t('查看主线回应原件 ↗')}
              </button>
            </>
          )}
          <button className="text-button" onClick={() => onOpen(advisory.workUnitId)}>
            {t('查看自动建议与报告')}
          </button>
        </article>
      ))}
    </details>
  );
}
