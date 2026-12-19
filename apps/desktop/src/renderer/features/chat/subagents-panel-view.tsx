import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { displayDate } from '../../presentation.js';
import { relativeTime } from '../../relative-time.js';
import { AgentMark } from './agent-mark.js';
import { DelegateDetail } from './delegate-detail.js';
import { agentGroupLabels, type AgentGroup } from './side-agent-list.js';
import { SubagentDetail } from './subagent-detail.js';
import type { useSubagentsPanelController } from './subagents-panel-controller.js';

type Props = ReturnType<typeof useSubagentsPanelController>;
const groups: AgentGroup[] = ['opened', 'completed', 'stopped'];

function AgentRows({ entries, complete, open }: Pick<Props, 'entries' | 'complete' | 'open'>) {
  return groups.map((group) => {
    const rows = entries.filter((entry) => entry.group === group);
    if (!rows.length && (group === 'stopped' || !complete)) return null;
    return (
      <section className="side-agent-group" key={group} aria-label={t(agentGroupLabels[group])}>
        <h2>
          {t(agentGroupLabels[group])}
          {complete && ' · ' + rows.length}
        </h2>
        {!rows.length && (
          <p className="side-muted">
            {group === 'opened' ? t('没有已开启的子代理') : t('还没有完成的子代理')}
          </p>
        )}
        {rows.map((entry) => (
          <button
            type="button"
            className="side-agent-row"
            data-agent-key={entry.key}
            key={entry.key}
            title={entry.title}
            onClick={() => open(entry.key)}
          >
            <AgentMark seed={entry.seed} size={18} />
            <strong>{entry.title}</strong>
            {(group !== 'completed' || !entry.date) && <small>{t(entry.status)}</small>}
            {entry.date && (
              <time dateTime={entry.date} title={displayDate(entry.date)}>
                {relativeTime(entry.date)}
              </time>
            )}
          </button>
        ))}
      </section>
    );
  });
}

export function SubagentsPanelView({
  view,
  entries,
  complete,
  errors,
  cluster,
  entry,
  selected,
  open,
  back,
  list,
  backButton,
  refresh,
  onArtifact,
  onAgents,
}: Props) {
  const feedback = errors.length ? (
    <div className="side-agent-feedback">
      {errors.map((error) => (
        <p role="alert" key={error}>
          {error}
        </p>
      ))}
      <button type="button" className="text-button" onClick={refresh}>
        {t('重新读取')}
      </button>
    </div>
  ) : !complete ? (
    <p className="side-muted" role="status">
      {t('正在读取子智能体…')}
    </p>
  ) : null;
  return (
    <>
      <section className="side-agents" hidden={selected !== null} aria-label={t('子智能体列表')}>
        <div className="side-agents-scroll" ref={list} tabIndex={-1}>
          {feedback}
          <AgentRows {...{ entries, complete, open }} />
        </div>
        <button type="button" className="side-agents-link" onClick={onAgents}>
          {t('打开 Agent 集群控制台')} <Icon name="chevron" size={13} />
        </button>
      </section>
      {selected && (
        <section className="side-subagent-detail" aria-label={t('子智能体详情')}>
          <header>
            <button
              type="button"
              className="side-back"
              aria-label={t('返回子智能体列表')}
              title={t('返回子智能体列表')}
              ref={backButton}
              data-dock-back
              onClick={back}
            >
              <Icon name="arrow-left" size={16} />
            </button>
            {entry && <AgentMark seed={entry.seed} size={20} />}
            <strong title={entry?.title}>{entry?.title ?? t('子智能体')}</strong>
            {entry && (
              <span>
                {entry.kind === 'scope' ? entry.scope.slot.modelBinding.model : t('单次委派')}
              </span>
            )}
          </header>
          <div className="side-subagent-scroll" key={selected}>
            {entry?.kind === 'delegate' && (
              <DelegateDetail record={entry.record} view={view} onArtifact={onArtifact} />
            )}
            {entry?.kind === 'scope' && cluster && (
              <SubagentDetail
                scope={entry.scope}
                cluster={cluster}
                onArtifact={onArtifact}
                onAgents={onAgents}
              />
            )}
            {!entry && (feedback ?? <p className="side-muted">{t('这条记录已移出当前会话。')}</p>)}
          </div>
        </section>
      )}
    </>
  );
}
