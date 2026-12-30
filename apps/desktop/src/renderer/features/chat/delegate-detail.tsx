import { t } from '../../i18n.js';
import { useEffect, useState } from 'react';
import type { UserSubagentView } from '../../../../../../packages/contracts/src/subagent.js';
import type { TaskView } from '../../../../../../packages/contracts/src/task-view.js';
import { Icon } from '../../icons.js';
import { budgetAmount, displayDate } from '../../presentation.js';
import { delegateStatus } from '../../subagent-history.js';
import { formatDuration } from './activity-format.js';
import { ChatContent } from './chat-content.js';

function DelegateAnswer({
  hash,
  agentId,
  onArtifact,
}: {
  hash: string;
  agentId: string;
  onArtifact?: ((hash: string) => void) | undefined;
}) {
  const [answer, setAnswer] = useState<string | null>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setError('');
    void window.horae
      .getArtifact(hash)
      .then(({ content }) => {
        if (!active) return;
        const result = JSON.parse(content);
        if (
          result?.subagentId !== agentId ||
          (result.answer !== null && typeof result.answer !== 'string')
        )
          throw new Error(t('这份原件无法显示为委派报告。'));
        setAnswer(result.answer);
      })
      .catch((failure: unknown) => {
        if (active)
          setError(
            failure instanceof SyntaxError
              ? t('这份原件无法显示为委派报告。')
              : failure instanceof Error
                ? failure.message
                : t('无法读取委派结果。'),
          );
      });
    return () => {
      active = false;
    };
  }, [hash, agentId, retry]);
  return (
    <article className="side-delegate-answer" aria-label={t('委派结果')}>
      {error ? (
        <div className="side-agent-feedback">
          <p role="alert">{error}</p>
          <button type="button" className="text-button" onClick={() => setRetry((n) => n + 1)}>
            {t('重新读取')}
          </button>
        </div>
      ) : answer === undefined ? (
        <p className="side-muted" role="status">
          {t('正在读取委派结果…')}
        </p>
      ) : answer ? (
        <ChatContent text={answer} />
      ) : (
        <p className="side-muted">{t('此次委派没有返回正文。')}</p>
      )}
      {onArtifact && (
        <button type="button" className="side-result-link" onClick={() => onArtifact(hash)}>
          {t('查看结果原件')} <Icon name="external" size={13} />
        </button>
      )}
    </article>
  );
}

export function DelegateDetail({
  record,
  view,
  onArtifact,
}: {
  record: UserSubagentView;
  view: TaskView;
  onArtifact?: ((hash: string) => void) | undefined;
}) {
  const duration = record.settledAt
    ? Date.parse(record.settledAt) - Date.parse(record.createdAt)
    : null;
  return (
    <>
      <details className="side-agent-run">
        <summary>
          <span>{t(delegateStatus[record.state])}</span>
          {duration !== null && duration >= 0 && (
            <span>{t('用时 {duration}', { duration: formatDuration(duration) })}</span>
          )}
          <Icon name="chevron" size={13} />
        </summary>
        <dl>
          <dt>{t('开始')}</dt>
          <dd>{displayDate(record.createdAt)}</dd>
          <dt>{t('截止')}</dt>
          <dd>{displayDate(record.deadline)}</dd>
          {record.settledAt && (
            <>
              <dt>{t('结束')}</dt>
              <dd>{displayDate(record.settledAt)}</dd>
            </>
          )}
          <dt>{t('分配额度')}</dt>
          <dd>{budgetAmount(view, record.budgetLimit)}</dd>
          <dt>{t('轮数上限')}</dt>
          <dd>{t('{count} 轮', { count: record.maxSteps })}</dd>
          <dt>{t('委派编号')}</dt>
          <dd>{record.id}</dd>
        </dl>
      </details>
      {record.reason && <p className="side-prose">{record.reason}</p>}
      {record.resultArtifactHash ? (
        <DelegateAnswer
          key={record.resultArtifactHash}
          hash={record.resultArtifactHash}
          agentId={record.id}
          onArtifact={onArtifact}
        />
      ) : (
        <>
          {record.goal && (
            <>
              <h3>{t('委派目标')}</h3>
              <p className="side-prose">{record.goal}</p>
            </>
          )}
          {record.state === 'RUNNING' && (
            <p className="side-muted" role="status">
              {t('完成后，结果会显示在这里。')}
            </p>
          )}
        </>
      )}
      {record.resultArtifactHash && record.goal && (
        <details className="side-agent-goal">
          <summary>{t('委派目标')}</summary>
          <p className="side-prose">{record.goal}</p>
        </details>
      )}
    </>
  );
}
