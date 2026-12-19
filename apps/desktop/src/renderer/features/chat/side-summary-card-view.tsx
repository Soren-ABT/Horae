import { navigateMenu } from '../../ui/menu-navigation.js';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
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
            {t('来源')}
          </button>
          <span className="side-summary-source-actions">
            <button
              type="button"
              className="side-summary-plus"
              aria-label={t('添加来源')}
              title={t('添加来源')}
              onClick={onAddSource}
            >
              <Icon name="plus" size={17} />
            </button>
            <button
              type="button"
              className="side-summary-chevron"
              aria-label={sourcesOpen ? t('收起来源') : t('展开来源')}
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
            {sources.length === 0 && <p>{t('尚未绑定项目或资料集。')}</p>}
            <button type="button" className="side-summary-all" onClick={() => onSource(null)}>
              <Icon name="link" size={16} />
              <span>{t('查看全部')}</span>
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
  const dismiss = () => {
    document
      .querySelector<HTMLButtonElement>('[aria-controls="workspace-summary"]')
      ?.focus({ preventScroll: true });
    onHide();
  };
  return (
    <>
      <aside
        id="workspace-summary"
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }}
        className={'side-summary' + (expanded ? ' is-open' : '')}
        aria-label={t('侧栏摘要')}
        aria-hidden={!expanded}
        inert={!expanded}
      >
        <SummaryHeader {...{ dismiss, setRefreshKey }} />
        <div className="side-summary-totals" aria-label={t('会话累计')}>
          <span title={t('会话中的公开记录，不含最初的任务描述')}>
            {t('{count} 条消息', { count: task.totalMessages })}
          </span>
          <span title={t('不含浏览器控制和子智能体委派')}>
            {t('{count} 次工具请求', { count: task.totalTools })}
          </span>
        </div>
        <div className="side-summary-links">
          <button type="button" onClick={() => onOpen('explorer')}>
            <Icon name="file-tree" size={16} />
            {t('文件')}
          </button>
          <button type="button" onClick={() => onOpen('changes')}>
            <Icon name="diff" size={16} />
            {t('变更')}
          </button>
          <button type="button" onClick={() => onOpen('terminal')}>
            <Icon name="terminal" size={16} />
            {t('终端')}
          </button>
          <button type="button" onClick={() => onOpen('sidechat')}>
            <Icon name="side-chat" size={16} />
            {t('侧边聊天')}
          </button>
        </div>
        <button type="button" className="side-summary-plan" onClick={() => onOpen('plan')}>
          <Icon name="plan" size={17} />
          <span>{cluster?.plan ? planLabel : t('计划与待办')}</span>
          <Icon name="chevron" size={13} />
        </button>
        <div className="side-summary-rule" />
        <section className="side-summary-section">
          <div className="side-summary-section-head">
            <button type="button" onClick={() => onOpen('subagents')}>
              {t('子智能体')}
            </button>
            <button
              type="button"
              className="side-summary-chevron"
              aria-label={agentsOpen ? t('收起子智能体') : t('展开子智能体')}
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
              aria-label={t('打开子智能体')}
              onClick={() => onOpen('subagents')}
            >
              <span className="side-summary-agent-marks">
                {agents.map((agent) => (
                  <AgentMark key={agent.key} seed={agent.seed} />
                ))}
                {agents.length === 0 && <Icon name="agent" size={16} />}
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
function SummaryHeader({
  dismiss,
  setRefreshKey,
}: Pick<SideSummaryCardViewProps, 'setRefreshKey'> & { dismiss: () => void }) {
  return (
    <header className="side-summary-head">
      <h2 className="side-summary-title">{t('任务摘要')}</h2>
      <div className="side-summary-head-actions">
        <details
          className="side-summary-menu"
          onToggle={({ currentTarget }) => {
            if (currentTarget.open) currentTarget.querySelector('button')?.focus();
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              event.currentTarget.open = false;
          }}
          onKeyDown={(event) => {
            if (!event.currentTarget.open) {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                event.currentTarget.open = true;
              }
              return;
            }
            if (event.key !== 'Escape') return navigateMenu(event);
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }}
        >
          <summary aria-haspopup="menu" aria-label={t('侧栏操作')} title={t('侧栏操作')}>
            <Icon name="more" size={16} />
          </summary>
          <div role="menu" aria-label={t('侧栏操作')}>
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                event.currentTarget.closest('details')?.querySelector('summary')?.focus();
                setRefreshKey((value) => value + 1);
              }}
            >
              {t('刷新摘要')}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                dismiss();
              }}
            >
              {t('关闭侧栏')}
            </button>
          </div>
        </details>
        <button
          className="icon-button"
          type="button"
          aria-label={t('收起任务摘要')}
          title={t('收起任务摘要')}
          onClick={dismiss}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </header>
  );
}
