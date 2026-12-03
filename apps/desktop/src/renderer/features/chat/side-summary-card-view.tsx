import { Icon } from '../../icons.js';
import { modePresentation } from '../../presentation.js';
import { AgentMark } from './agent-mark.js';
import type { useSideSummaryCardController } from './side-summary-card-controller.js';
export type SideSummaryCardViewProps = ReturnType<typeof useSideSummaryCardController>;

type SideSummaryCardSideSummarySectionProps = Pick<
  SideSummaryCardViewProps,
  'onSource' | 'onAddSource' | 'sourcesOpen' | 'setSourcesOpen' | 'sources'
>;
function SideSummaryCardSideSummarySection({
  onSource,
  onAddSource,
  sourcesOpen,
  setSourcesOpen,
  sources,
}: SideSummaryCardSideSummarySectionProps) {
  return (
    <>
      <section className="side-summary-section">
        <div className="side-summary-section-head">
          <button type="button" onClick={() => onSource(null)}>
            来源
          </button>
          <span className="side-summary-source-actions">
            <button
              type="button"
              className="side-summary-plus"
              aria-label="添加来源"
              title="添加来源"
              onClick={onAddSource}
            >
              <Icon name="plus" size={17} />
            </button>
            <button
              type="button"
              className="side-summary-chevron"
              aria-label={sourcesOpen ? '收起来源' : '展开来源'}
              aria-expanded={sourcesOpen}
              onClick={() => setSourcesOpen((value) => !value)}
            >
              <Icon name={sourcesOpen ? 'chevron-down' : 'chevron'} size={13} />
            </button>
          </span>
        </div>
        {sourcesOpen && (
          <div className="side-summary-sources">
            {sources.slice(0, 3).map((source) => (
              <button
                type="button"
                key={source.id}
                title={source.detail}
                disabled={!source.active}
                onClick={() => onSource(source.id)}
              >
                <Icon name={source.icon} size={17} />
                <span>{source.label}</span>
              </button>
            ))}
            {sources.length === 0 && <p>尚未绑定项目或资料集。</p>}
            <button type="button" className="side-summary-all" onClick={() => onSource(null)}>
              <Icon name="link" size={16} />
              <span>查看全部</span>
            </button>
          </div>
        )}
      </section>
    </>
  );
}

export function SideSummaryCardView({
  task,
  onOpen,
  onAddSource,
  onSource,
  onHide,
  expanded,
  agentsOpen,
  setAgentsOpen,
  sourcesOpen,
  setSourcesOpen,
  setRefreshKey,
  cluster,
  agents,
  agentSummary,
  sources,
  planLabel,
}: SideSummaryCardViewProps) {
  return (
    <>
      <aside
        className={'side-summary' + (expanded ? ' is-open' : '')}
        aria-label="侧栏摘要"
        aria-hidden={!expanded}
        inert={!expanded}
      >
        <header className="side-summary-head">
          <button
            type="button"
            className="side-summary-title"
            aria-label="打开侧栏工具"
            onClick={() => onOpen('plan')}
          >
            <span>
              {task.projectSnapshot?.label || modePresentation(task.view.task.mode).short}
            </span>
            <Icon name="chevron" size={14} />
          </button>
          <div className="side-summary-head-actions">
            <details className="side-summary-menu">
              <summary aria-label="侧栏操作" title="侧栏操作">
                ···
              </summary>
              <div role="menu" aria-label="侧栏操作">
                <button
                  type="button"
                  role="menuitem"
                  onClick={(event) => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    setRefreshKey((value) => value + 1);
                  }}
                >
                  刷新摘要
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={(event) => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    onHide();
                  }}
                >
                  关闭侧栏
                </button>
              </div>
            </details>
          </div>
        </header>
        <button type="button" className="side-summary-change" onClick={() => onOpen('changes')}>
          <span className="side-summary-change-icon">
            <Icon name="file-plus" size={15} />
          </span>
          <span>变更</span>
        </button>
        <div className="side-summary-rule" />
        {cluster?.plan && (
          <>
            <button type="button" className="side-summary-plan" onClick={() => onOpen('plan')}>
              <Icon name="lamp" size={17} />
              <span>{planLabel}</span>
              <Icon name="chevron" size={13} />
            </button>
            <div className="side-summary-rule" />
          </>
        )}
        <section className="side-summary-section">
          <div className="side-summary-section-head">
            <button type="button" onClick={() => onOpen('subagents')}>
              子智能体
            </button>
            <button
              type="button"
              className="side-summary-chevron"
              aria-label={agentsOpen ? '收起子智能体' : '展开子智能体'}
              aria-expanded={agentsOpen}
              onClick={() => setAgentsOpen((value) => !value)}
            >
              <Icon name={agentsOpen ? 'chevron-down' : 'chevron'} size={13} />
            </button>
          </div>
          {agentsOpen && (
            <button
              type="button"
              className="side-summary-agents"
              aria-label="打开子智能体"
              onClick={() => onOpen('subagents')}
            >
              <span className="side-summary-agent-marks">
                {agents.map((agent) => (
                  <AgentMark key={agent.key} seed={agent.seed} />
                ))}
                {agents.length === 0 && <Icon name="cluster" size={16} />}
              </span>
              <span>{agentSummary}</span>
            </button>
          )}
        </section>
        <div className="side-summary-rule" />
        <SideSummaryCardSideSummarySection
          {...{ onSource, onAddSource, sourcesOpen, setSourcesOpen, sources }}
        />
      </aside>
    </>
  );
}
