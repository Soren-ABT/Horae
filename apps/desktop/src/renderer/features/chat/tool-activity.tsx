import { useEffect, useState } from 'react';
import {
  WorkProposalSchema,
  type WorkProposal,
  type UserTaskView,
} from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import { activityHeadline, activityIcon, rowsOf, type ActivityGroup } from './activity-format.js';
import { ActivityRows } from './activity-inline.js';
import { ChatContent } from './chat-ui.js';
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
      <Icon name={activityIcon(card)} size={13} />
      <strong>{card.known ? card.label : '未知工具'}</strong>
      {card.target && (
        <code className="tool-card-target" title={card.target}>
          {card.target}
        </code>
      )}
      {card.risk && (
        <span className={'tool-card-risk is-' + card.risk.toLowerCase()}>
          {riskNames[card.risk] ?? card.risk}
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
      .catch((error) => {
        if (active)
          setResult({ hash, error: error instanceof Error ? error.message : '提议原件读取失败' });
      });
    return () => {
      active = false;
    };
  }, [hash, needed, result?.hash]);
  if (!hash) return { error: '本页未提供结构化提议原件。', proposal: undefined };
  return hash === result?.hash ? result : { proposal: undefined, error: undefined };
}

export function ToolActivity({
  group,
  hash,
  proposalHash,
  kind,
  excerpt,
  onOriginal,
  task,
}: {
  group?: ActivityGroup | undefined;
  hash: string;
  proposalHash: string | null;
  kind: string;
  excerpt: string;
  onOriginal: (() => void) | undefined;
  task: UserTaskView;
}) {
  const [expanded, setExpanded] = useState(false);
  const { proposal, error } = useToolProposal(proposalHash, !group || expanded);
  const action = proposal?.cluster;
  const cards = proposal ? projectToolCards(proposal) : [];
  const primary = cards[0];
  const firstIcon = activityIcon(group?.entries[0] ?? primary);
  const icon =
    kind === 'cluster'
      ? 'cluster'
      : group?.entries.some((entry) => activityIcon(entry) !== firstIcon)
        ? 'activity'
        : firstIcon;
  const isTool = !!proposal && proposal.kind === 'tool';
  const title = action
    ? '提议' + clusterNames[action.kind]
    : isTool && cards.length === 0
      ? '提议未知工具'
      : primary
        ? cards.length > 1
          ? '提议 ' + cards.length + ' 个工具调用'
          : '提议' + (primary.known ? primary.label : '未知工具')
        : kind === 'recall'
          ? '回顾已保存的上下文'
          : '读取活动提议';
  const proposalDetails = expanded && (
    <>
      {onOriginal && <ChatContent text={excerpt} />}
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
                本构建没有 {card.tool} 这个工具；这条提议不会被释放执行。
              </p>
            ))}
        </div>
      )}
      {proposal && (onOriginal || action || proposal.tool) && (
        <details className="activity-proposal">
          <summary>
            结构化提议{action ? ' · ' + action.kind : primary ? ' · ' + primary.tool : ''}
          </summary>
          <pre>
            {JSON.stringify(
              action ??
                (proposal.tool
                  ? {
                      tool: proposal.tool,
                      ...(proposal.toolBatch ? { toolBatch: proposal.toolBatch } : {}),
                    }
                  : proposal),
              null,
              2,
            )}
          </pre>
        </details>
      )}
      {error && (
        <p className="model-reason" role="alert">
          {error}
        </p>
      )}
      {onOriginal && (
        <button className="text-button" onClick={onOriginal}>
          查看公开原件 ↗
        </button>
      )}
    </>
  );
  return (
    <details
      className={'tool-activity' + (group ? ' has-records' : '')}
      data-activity-turn-id={group?.turnId}
      data-message-hash={hash}
      data-proposal-hash={proposalHash ?? undefined}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setExpanded(event.currentTarget.open);
      }}
    >
      <summary className="tool-card-head">
        <span className="tool-card-tile">
          <Icon name={icon} size={16} />
        </span>
        <span className="tool-card-title">
          {group ? activityHeadline(group) : title}
          {!group && primary && (
            <small>
              {primary.target ?? primary.tool}
              {cards.length > 1 ? ' 等 ' + cards.length + ' 次' : ''}
            </small>
          )}
        </span>
        <Icon name="chevron" size={14} />
      </summary>
      {expanded && (
        <div className="tool-card-body">
          {group ? (
            <>
              <ActivityRows task={task} rows={group.entries.flatMap(rowsOf)} />
              <details className="activity-proposal">
                <summary>查看最初提议</summary>
                <div className="tool-proposal-content">{proposalDetails}</div>
              </details>
            </>
          ) : (
            proposalDetails
          )}
        </div>
      )}
    </details>
  );
}
