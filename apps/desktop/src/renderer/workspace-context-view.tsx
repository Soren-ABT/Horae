import { t } from './i18n.js';
import { Activity, useEffect } from 'react';
import { reportReturnState } from './message-navigation.js';
import { ChatContent } from './features/chat/chat-content.js';
import { ReasoningTriggerHistory } from './reasoning-policy-ui.js';
import { ReasoningDetails, reasoningQuestionLabel } from './reasoning-ui.js';
import { canResumeReportRun, reasoningHistoryStatus } from './reasoning-sidebar-model.js';
import type { UserWorkspaceController } from './user-workspace.js';
type ResourceConsumerStatusProps = {
  reasoning: UserWorkspaceController['reasoning'];
  candidate: UserWorkspaceController['candidate'];
  currentCandidate: UserWorkspaceController['currentCandidate'];
  reasoningTargetStale: UserWorkspaceController['reasoningTargetStale'];
};
export function ResourceConsumerStatus(props: ResourceConsumerStatusProps) {
  const { candidate } = props;
  return (
    <>
      {props.reasoning.selection.consumer ? (
        <div className="resource-consumer">
          <strong>
            {t('工作包：')}
            {props.reasoning.selection.consumerLabel ?? props.reasoning.selection.consumer.scopeId}
          </strong>
          <small>
            {props.reasoning.selection.consumer.scopeId} · {t('结果仅返回此工作包')}
          </small>
          <button
            type="button"
            className="text-button"
            disabled={!!props.reasoning.pending}
            onClick={() =>
              props.reasoning.setSelection({
                ...props.reasoning.selection,
                consumer: undefined,
                consumerLabel: undefined,
                target: { kind: 'ROOT' },
              })
            }
          >
            {t('切回主任务')}
          </button>
        </div>
      ) : (
        <label>
          {t('推理关联范围')}
          <select
            aria-label={t('推理关联范围')}
            value={props.reasoning.selection.target.kind}
            disabled={!!props.reasoning.pending}
            onChange={(e) =>
              props.reasoning.setSelection({
                ...props.reasoning.selection,
                target:
                  e.target.value === 'CANDIDATE' && candidate
                    ? {
                        kind: 'CANDIDATE',
                        turnId: candidate.turnId,
                        artifactHash: candidate.artifactHash,
                      }
                    : { kind: 'ROOT' },
              })
            }
          >
            <option value="ROOT">{t('当前任务目标')}</option>
            {props.currentCandidate && <option value="CANDIDATE">{t('当前答复')}</option>}
            {props.reasoningTargetStale && (
              <option value="CANDIDATE" disabled>
                {t('先前候选 · 已变化，请重新选择')}
              </option>
            )}
          </select>
        </label>
      )}
    </>
  );
}
function ReasoningLaunchContent(
  props: ResourceConsumerStatusProps & {
    reasoningDraft: UserWorkspaceController['reasoningDraft'];
  },
) {
  if (!props.reasoningDraft) return null;
  return (
    <section className="reasoning-launch" aria-label={t('推理问题与边界')}>
      <ResourceConsumerStatus {...props} />
      {props.reasoning.pending && (
        <details>
          <summary>{t('待提交的问题')}</summary>
          <ChatContent text={props.reasoning.pending.question} />
        </details>
      )}
    </section>
  );
}
type ContextToolsProps = ResourceConsumerStatusProps &
  Pick<
    UserWorkspaceController,
    | 'isPending'
    | 'openPublic'
    | 'openDeliveredAnswer'
    | 'reasoningDraft'
    | 'view'
    | 'task'
    | 'hideWorkspace'
  >;
export function ContextTools(props: ContextToolsProps) {
  const {
    detail: selected,
    current,
    list,
    offset,
    setOffset,
    select,
    reportReturn,
    setReportReturn,
  } = props.reasoning;
  const restoring = reportReturnState(selected, reportReturn);
  const detail = restoring === 'opening' || restoring === 'unavailable' ? null : selected;
  const bilateral = !!detail?.unit.dialogue;
  const browsingHistory =
    !!detail && !!current && detail.unit.workUnitId !== current.unit.workUnitId;
  const content = (
    <>
      {browsingHistory && (
        <div className="rd-history-notice">
          <span>{t('正在查看历史推理')}</span>
          <button
            type="button"
            className="rd-action"
            onClick={() => select(current.unit.workUnitId)}
          >
            {t('查看最新推理')}
          </button>
        </div>
      )}
      {<ReasoningLaunchContent {...props} />}
      {restoring === 'opening' && !props.reasoning.error && (
        <p role="status">{t('正在打开对应报告…')}</p>
      )}
      {restoring === 'unavailable' && <p role="status">{t('对应的报告版本已不可用。')}</p>}
      {detail && (
        <ReasoningDetails
          key={detail.unit.workUnitId}
          data={detail}
          busy={props.isPending('reasoning-' + detail.unit.workUnitId)}
          onMutate={props.reasoning.mutate}
          onArtifact={props.openPublic}
          onDeliveredAnswer={props.openDeliveredAnswer}
          focusReport={restoring === 'ready' ? () => setReportReturn(null) : undefined}
          mainConversation={{
            canResume: canResumeReportRun(detail.unit, props.task),
            open(trigger) {
              const messages = trigger
                .closest('.chat-workspace')
                ?.querySelector<HTMLElement>('.chat-scroll');
              props.hideWorkspace();
              requestAnimationFrame(() => messages?.focus({ preventScroll: true }));
            },
          }}
        />
      )}
      {props.reasoning.error && (
        <p className="model-reason" role="alert">
          {props.reasoning.error}
        </p>
      )}
      {list && (list.total > 1 || (list.total === 1 && !detail)) && (
        <details className={bilateral ? 'rd-disclosure rd-history' : 'panel-section'}>
          <summary>
            {t('推理记录')} <small>{t('{count} 次', { count: list.total })}</small>
          </summary>
          <div className={bilateral ? 'rd-history-list' : 'reasoning-history'}>
            {list.units.map((unit) => {
              const status = reasoningHistoryStatus(unit);
              return (
                <button
                  type="button"
                  className={bilateral ? 'rd-history-item' : 'text-button'}
                  key={unit.workUnitId}
                  aria-current={unit.workUnitId === detail?.unit.workUnitId ? 'true' : undefined}
                  onClick={() => select(unit.workUnitId)}
                >
                  <span>{reasoningQuestionLabel(unit)}</span>
                  <small data-tone={status.tone}>{status.label}</small>
                </button>
              );
            })}
          </div>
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
              disabled={list.nextOffset === null}
              onClick={() => {
                if (list.nextOffset !== null) setOffset(list.nextOffset);
              }}
            >
              {t('下一页')}
            </button>
          </div>
        </details>
      )}
      {list && list.hasAutomaticTriggers !== false && (
        <ReasoningTriggerHistory
          taskId={props.view.task.id}
          onOpenUnit={select}
          onArtifact={props.openPublic}
        />
      )}
    </>
  );
  return bilateral ? <div className="rd-workspace">{content}</div> : content;
}
type ContextActivityProps = ContextToolsProps & Pick<UserWorkspaceController, 'panel'>;
export function ContextActivity(props: ContextActivityProps) {
  const { setReportReturn } = props.reasoning;
  useEffect(() => {
    if (props.panel === 'reasoning') return () => setReportReturn(null);
  }, [props.panel, setReportReturn]);
  return (
    <Activity mode={props.panel === 'reasoning' ? 'visible' : 'hidden'}>
      <ContextTools {...props} />
    </Activity>
  );
}
type ContextPanelProps = ContextActivityProps & Pick<UserWorkspaceController, 'openedTabs'>;
export function ContextPanel(props: ContextPanelProps) {
  return <>{props.openedTabs.includes('reasoning') && <ContextActivity {...props} />}</>;
}
