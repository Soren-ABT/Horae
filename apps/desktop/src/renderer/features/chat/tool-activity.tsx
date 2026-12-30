import { t } from '../../i18n.js';
import { useEffect, useState } from 'react';
import {
  WorkProposalSchema,
  type WorkProposal,
  type UserTaskView,
} from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import { activityIcon, activityNote, type ActivityGroup } from './activity-format.js';
import { ActivityBurst } from './activity-burst.js';
import { ChatContent } from './chat-content.js';
import { projectToolCards, type ToolCard } from './tool-card.js';
const clusterNames = {
  revise_work: '修订工单',
  share_evidence: '分配研究材料',
  accept_evidence_patch: '接纳研究修改',
  spawn: '派发工作包',
  send: '发送 Agent 消息',
  status: '查询工作包状态',
  wait: '等待工作包',
  interrupt: '中断工作包',
  resume_member: '恢复工作包',
  cancel: '取消工作包',
  handoff: '交接工作包',
  close: '收束工作包',
  merge: '汇合工作包结果',
};
const riskNames: Record<string, string> = {
  READ: '只读',
  WRITE: '写入',
  EXECUTE: '执行',
  NETWORK: '网络',
};
function CallFacts({ card }: { card: ToolCard }) {
  if (card.facts.length === 0) return null;
  return (
    <dl className="tool-card-facts">
      {card.facts.map((fact) => (
        <div key={fact.label}>
          <dt>{fact.label}</dt>
          <dd>{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}
function CallHead({ card }: { card: ToolCard }) {
  return (
    <span className="tool-card-call-head">
      <Icon name={activityIcon(card)} size={15} />
      <strong>{card.known ? card.label : t('未知工具')}</strong>
      {card.target && (
        <code className="tool-card-target" title={card.target}>
          {card.target}
        </code>
      )}
      {card.risk && (
        <span className={'tool-card-risk is-' + card.risk.toLowerCase()}>
          {riskNames[card.risk] ? t(riskNames[card.risk]!) : card.risk}
        </span>
      )}
    </span>
  );
}
function useToolProposal(hash: string | null, needed: boolean) {
  const [result, setResult] = useState<{ hash: string; proposal?: WorkProposal; error?: string }>();
  useEffect(() => {
    if (!hash || !needed || result?.hash === hash) return;
    let active = true;
    void window.horae
      .getArtifact(hash)
      .then((artifact) => {
        const parsed = WorkProposalSchema.parse(JSON.parse(artifact.content));
        if (active) setResult({ hash, proposal: parsed });
      })
      .catch(() => {
        if (active) setResult({ hash, error: t('暂时无法读取这次操作的详情。') });
      });
    return () => {
      active = false;
    };
  }, [hash, needed, result?.hash]);
  if (!needed || !hash) return { error: undefined, proposal: undefined };
  return hash === result?.hash ? result : { proposal: undefined, error: undefined };
}

function clusterActionDetail(action: NonNullable<WorkProposal['cluster']>) {
  if ('packet' in action) return action.packet.goal;
  if ('reason' in action) return action.reason;
  if ('message' in action) return action.message;
  if ('scopeIds' in action) return action.scopeIds.join(t('、'));
  if ('target' in action) return action.target;
  return action.scopeId;
}

export function ToolActivity({
  group,
  hash,
  proposalHash,
  kind,
  excerpt,
  task,
}: {
  group?: ActivityGroup | undefined;
  hash: string;
  proposalHash: string | null;
  kind: string;
  excerpt: string;
  task: UserTaskView;
}) {
  const [expanded, setExpanded] = useState(false);
  const { proposal, error } = useToolProposal(proposalHash, !group);
  const note = activityNote(excerpt);
  if (group)
    return (
      <ActivityBurst
        parts={[{ group, note: note ? excerpt : null }]}
        task={task}
        hash={hash}
        proposalHash={proposalHash}
      />
    );
  const action = proposal?.cluster;
  const cards = proposal ? projectToolCards(proposal) : [];
  const primary = cards[0];
  const icon = kind === 'cluster' ? 'cluster' : activityIcon(primary);
  const isTool = !!proposal && proposal.kind === 'tool';
  const showExcerpt = !!note && (kind === 'tool' || excerpt.trim() !== note);
  const clusterDetail = action && clusterActionDetail(action);
  const title = action
    ? t('提议{action}', { action: t(clusterNames[action.kind]) })
    : isTool && cards.length === 0
      ? t('提议未知工具')
      : primary
        ? cards.length > 1
          ? t('提议 {count} 个工具调用', { count: cards.length })
          : t('提议{action}', { action: primary.known ? primary.label : t('未知工具') })
        : kind === 'recall'
          ? t('回顾已保存的上下文')
          : kind === 'cluster'
            ? t('协作请求')
            : kind === 'progress'
              ? excerpt.startsWith('Native tool batch rejected:')
                ? t('工具请求待修正')
                : t('进度更新')
              : t('工具请求');
  const displayTitle = kind === 'tool' ? title : (note ?? title);
  const proposalDetails = expanded && (
    <>
      {showExcerpt && <ChatContent text={excerpt} />}
      {clusterDetail && clusterDetail !== excerpt && <ChatContent text={clusterDetail} />}
      {isTool && cards.length > 0 && (
        <div className="tool-card-calls">
          {cards.length === 1 ? (
            <div className="tool-card-call">
              <CallHead card={cards[0]!} />
              <CallFacts card={cards[0]!} />
            </div>
          ) : (
            <ol className="tool-card-call-list">
              {cards.map((card, index) => (
                <li className="tool-card-call" key={card.tool + ':' + index}>
                  <CallHead card={card} />
                  <CallFacts card={card} />
                </li>
              ))}
            </ol>
          )}
          {cards
            .filter((card) => !card.known)
            .map((card) => (
              <p className="model-reason" role="alert" key={card.tool + ':unknown'}>
                {t('工具 {name} 不可用。', { name: card.tool })}
              </p>
            ))}
        </div>
      )}
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {!error && !proposal && proposalHash && !excerpt && <p role="status">{t('正在读取…')}</p>}
    </>
  );
  if (!showExcerpt && !clusterDetail && !cards.length && !error && (proposal || !proposalHash)) {
    return (
      <div className="flow-head flow-note" data-message-hash={hash}>
        <Icon name={icon} size={15} />
        <span>{displayTitle}</span>
        {kind === 'tool' && <small>{t('暂无执行记录')}</small>}
      </div>
    );
  }
  return (
    <details
      className="tool-activity flow-single"
      data-message-hash={hash}
      data-proposal-hash={proposalHash ?? undefined}
      onKeyDown={(event) => {
        if (
          !expanded ||
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setExpanded(event.currentTarget.open);
      }}
    >
      <summary className="tool-card-head" title={displayTitle}>
        <span className="tool-card-tile">
          <Icon name={icon} size={15} />
        </span>
        <span className="tool-card-title">
          {displayTitle}
          {kind === 'tool' && <small>{t('暂无执行记录')}</small>}
          {primary?.target && (
            <small>
              {primary.target}
              {cards.length > 1 ? ' ' + t('等 {count} 次', { count: cards.length }) : ''}
            </small>
          )}
        </span>
        <Icon name="chevron" size={14} />
      </summary>
      {expanded && <div className="tool-card-body">{proposalDetails}</div>}
    </details>
  );
}
