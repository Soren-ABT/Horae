import type {
  ClusterScope,
  UserClusterView,
} from '../../../../../../packages/contracts/src/cluster.js';
import { Icon } from '../../icons.js';
import { statusCopy } from './side-panel-types.js';
export function SubagentDetail({
  scope,
  cluster,
  onArtifact,
  onAgents,
}: {
  scope: ClusterScope;
  cluster: UserClusterView;
  onArtifact: (hash: string) => void;
  onAgents: () => void;
}) {
  const messages = cluster.messages.filter(
    (item) => item.from === scope.id || item.to === scope.id,
  );
  return (
    <>
      <details className="side-agent-run">
        <summary>
          <span>{statusCopy[scope.state]}</span>
          <span>
            {scope.turnsAllocated} / {scope.maxTurns} 轮
          </span>
          <Icon name="chevron" size={13} />
        </summary>
        <dl>
          <dt>工作包编号</dt>
          <dd>{scope.id}</dd>
        </dl>
        {scope.packet.acceptance.length > 0 && (
          <>
            <h3>验收要求</h3>
            <ul className="side-list">
              {scope.packet.acceptance.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </>
        )}
      </details>
      {scope.reason && <p className="side-prose">{scope.reason}</p>}
      <h3>工作包</h3>
      <p className="side-prose">{scope.packet.goal}</p>
      {scope.frontier && (
        <>
          <h3>当前进展</h3>
          <p className="side-prose">{scope.frontier.summary}</p>
          {scope.frontier.nextSteps.length > 0 && (
            <ul className="side-list">
              {scope.frontier.nextSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {scope.resolution && (
        <>
          <h3>汇合结果</h3>
          <p className="side-prose">{scope.resolution.reason}</p>
        </>
      )}
      {messages.length > 0 && (
        <>
          <h3>通信记录</h3>
          {messages.map((message) => (
            <article className="side-message" key={message.id}>
              <small>
                {message.from} → {message.to} · {message.type}
              </small>
              <p>{message.message}</p>
            </article>
          ))}
        </>
      )}
      {scope.candidate && (
        <button
          type="button"
          className="side-secondary"
          onClick={() => onArtifact(scope.candidate!.artifactHash)}
        >
          查看候选产物
        </button>
      )}
      <button type="button" className="side-secondary" onClick={onAgents}>
        打开 Agent 集群控制台
      </button>
    </>
  );
}
