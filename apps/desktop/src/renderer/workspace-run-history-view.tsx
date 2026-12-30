import { t } from './i18n.js';
import { Activity, lazy, Suspense, useMemo } from 'react';
import { reviewHistoryScope } from './collaboration-history-scope.js';
import { UserExecution } from './execution.js';
import { ActivityStream } from './features/chat/activity-stream.js';
import { HostExecution } from './host-exec.js';
import { NetworkPanel } from './network.js';
import { QuestionCard } from './question-card.js';
import { queueNeedsReceipt } from './queued-input.js';
import { TaskStopControls } from './task-stop-controls.js';
import { SubagentRecords } from './subagent-records.js';
import { TaskDiagnosticsExport } from './task-diagnostics.js';
import { TaskPlanPanel } from './task-plan-panel.js';
import type { UserWorkspaceController } from './user-workspace.js';
import { EventLog } from './views.js';
import { runStates, stopReasons } from './workspace-presentation.js';
const CollaborationHistory = lazy(() =>
  import('./collaboration-history.js').then(({ CollaborationHistory }) => ({
    default: CollaborationHistory,
  })),
);
type RunDetailsProps = {
  run: UserWorkspaceController['run'];
  task: UserWorkspaceController['task'];
  steps: UserWorkspaceController['steps'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  setSteps: UserWorkspaceController['setSteps'];
  setAutomatic: UserWorkspaceController['setAutomatic'];
  delivery: UserWorkspaceController['delivery'];
  setDelivery: UserWorkspaceController['setDelivery'];
  requiresQueue: UserWorkspaceController['requiresQueue'];
  perform: UserWorkspaceController['perform'];
  isPending: UserWorkspaceController['isPending'];
};
export function RunDetails(props: RunDetailsProps) {
  const { run } = props;
  return (
    <div className="run-details">
      <header className="run-details-head">
        <h3>{t('推进状态')}</h3>
        <TaskDiagnosticsExport taskId={props.task.view.task.id} />
      </header>
      <div className="run-state-line">
        <strong>{run ? t(runStates[run.state]) : t('尚未开始')}</strong>
        {run && (
          <span>{t('{used} / {limit} 轮', { used: run.stepsAllocated, limit: run.maxSteps })}</span>
        )}
      </div>
      {run?.reason && <p>{t(stopReasons[run.reason] ?? run.reason)}</p>}
      {run && (
        <details>
          <summary>{t('运行标识')}</summary>
          <code>{run.id}</code>
        </details>
      )}
      {props.task.runtime?.contextManagement && (
        <details>
          <summary>
            {t('上下文整理 · {count} 次调用', {
              count: props.task.runtime.contextManagement.calls,
            })}
          </summary>
          {!!props.task.runtime.contextManagement.auxiliaryCalls && (
            <p>
              {t('其中检索与视觉处理 {count} 次。', {
                count: props.task.runtime.contextManagement.auxiliaryCalls,
              })}
            </p>
          )}
          <p>
            {t('已读取 {size} KiB，计入任务用量。', {
              size: Math.ceil(props.task.runtime.contextManagement.readBytes / 1024),
            })}
          </p>
          {props.task.runtime.contextManagement.jobs.map((job) => (
            <p key={job.id}>
              {job.scopeId ? t('工作包 {id}', { id: job.scopeId }) : t('主线')} · {job.state} ·{' '}
              {t('{count} 个读取片段', { count: job.sourceCount })}
              {job.reason ? ` · ${job.reason}` : ''}
            </p>
          ))}
        </details>
      )}
      {!!props.task.runtime?.reading?.length && (
        <details>
          <summary>{t('阅读覆盖')}</summary>
          {props.task.runtime.reading.map((record) => (
            <p key={record.id}>
              {record.consumer === 'context-manager'
                ? t('上下文管理')
                : record.scopeId
                  ? t('工作包')
                  : t('主线')}{' '}
              · {record.documentId.slice(0, 10)} · {t('已送达文字')} {record.deliveredBytes}/
              {record.totalBytes} B ·
              {record.analysisReportedComplete ? t('分析范围已齐') : t('分析范围未齐')}
              {!record.allPagesHaveText ? t(' · 含缺失文字页') : ''}
            </p>
          ))}
        </details>
      )}
      {!!props.task.runtime?.readingPlans?.length && (
        <details>
          <summary>{t('逐段阅读计划')}</summary>
          {props.task.runtime.readingPlans.map((plan) => (
            <p key={plan.id}>
              {plan.scopeId ? t('工作包') : t('主线')} · {plan.documentId.slice(0, 10)} ·{' '}
              {plan.analyzed}/{plan.total} {t('段已报告分析')} · {plan.state}
              {plan.unresolved ? ' · ' + t('{count} 段待解决', { count: plan.unresolved }) : ''}
              {plan.reason ? ` · ${plan.reason}` : ''}
            </p>
          ))}
        </details>
      )}
      {!!props.task.runtime?.semanticIndexes?.length && (
        <details>
          <summary>{t('语义索引')}</summary>
          {props.task.runtime.semanticIndexes.map((index) => (
            <p key={index.id}>
              {index.state} · {t('{count} 块', { count: index.blocks })} ·{' '}
              {Math.ceil(index.indexedBytes / 1024)} KiB ·{' '}
              {t('{count} 次调用 · {time} 秒', {
                count: index.calls,
                time: (index.elapsedMs / 1000).toFixed(1),
              })}{' '}
              ·{' '}
              {index.unit === 'microUSD'
                ? `$${(index.spent / 1000000).toFixed(4)}`
                : t('{count} 次计费调用', { count: index.spent })}
            </p>
          ))}
        </details>
      )}
      <label>
        {t('本次新授权轮数')}
        <input
          aria-label={t('自动推进步数')}
          type="number"
          min={1}
          max={200}
          value={props.steps}
          disabled={!!props.pendingSubmission}
          onChange={(event) => {
            props.setSteps(event.target.value);
            props.setAutomatic(true);
          }}
        />
      </label>
      <label>
        {t('消息投递方式')}
        <select
          aria-label={t('消息投递方式')}
          value={props.delivery}
          disabled={!!props.pendingSubmission}
          onChange={(event) => props.setDelivery(event.target.value as typeof props.delivery)}
        >
          <option value="advance">
            {props.requiresQueue ? t('下个边界应用并推进') : t('提交并推进')}
          </option>
          <option value="save">
            {props.requiresQueue ? t('下个边界只保存') : t('只保存消息')}
          </option>
          <option value="interrupt">{t('中断并修改')}</option>
        </select>
      </label>
      <p className="form-note">
        {props.delivery === 'interrupt'
          ? t(
              '先停止当前执行并保存这条修改。若上一次调用的结果尚未确认，修改会留在待发消息里，核对后才能继续。',
            )
          : props.requiresQueue
            ? t('当前执行结束这一轮后，按输入框上方的队列顺序处理待发消息。')
            : props.delivery === 'save'
              ? t('只把消息存入本次对话。')
              : t('发送消息后继续本次对话。')}
      </p>
      <TaskStopControls task={props.task} perform={props.perform} isPending={props.isPending} />
      <QuestionCard task={props.task} />
    </div>
  );
}
type RunHistoryContentProps = {
  approvals: UserWorkspaceController['approvals'];
  task: UserWorkspaceController['task'];
  run: UserWorkspaceController['run'];
  steps: UserWorkspaceController['steps'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  setSteps: UserWorkspaceController['setSteps'];
  setAutomatic: UserWorkspaceController['setAutomatic'];
  delivery: UserWorkspaceController['delivery'];
  setDelivery: UserWorkspaceController['setDelivery'];
  requiresQueue: UserWorkspaceController['requiresQueue'];
  perform: UserWorkspaceController['perform'];
  isPending: UserWorkspaceController['isPending'];
  busy: UserWorkspaceController['busy'];
  inbox: UserWorkspaceController['inbox'];
  inboxError: UserWorkspaceController['inboxError'];
  onArtifact: UserWorkspaceController['onArtifact'];
  active: UserWorkspaceController['active'];
  cancelled: UserWorkspaceController['cancelled'];
  applyQueued: UserWorkspaceController['applyQueued'];
  inboxAfter: UserWorkspaceController['inboxAfter'];
  setInboxAfter: UserWorkspaceController['setInboxAfter'];
  runEventsError: UserWorkspaceController['runEventsError'];
  runEvents: UserWorkspaceController['runEvents'];
};
function PastReviews({ task, runEvents }: Pick<RunHistoryContentProps, 'task' | 'runEvents'>) {
  const scope = useMemo(() => reviewHistoryScope(task, runEvents), [task, runEvents]);
  return scope ? (
    <Suspense fallback={null}>
      <CollaborationHistory key={scope.taskId} {...scope} />
    </Suspense>
  ) : null;
}
export function RunHistoryContent(props: RunHistoryContentProps) {
  const { inbox } = props;
  const head =
    inbox?.pending?.[0] ??
    (inbox?.pending === undefined
      ? inbox?.items.find((item) => item.status === 'QUEUED')
      : undefined);
  return (
    <>
      <ActivityStream task={props.task} approvals={props.approvals.view?.requests} />
      <PastReviews task={props.task} runEvents={props.runEvents} />
      <RunDetails {...props} />
      <TaskPlanPanel key={props.task.view.task.id} task={props.task} steps={props.steps} />
      <SubagentRecords
        key={props.task.view.task.id}
        view={props.task.view}
        onArtifact={props.onArtifact}
      />
      <UserExecution task={props.task} busy={props.busy} perform={props.perform} />
      <HostExecution key={props.task.view.task.id} task={props.task} />
      <NetworkPanel task={props.task} />
      <details className="panel-section">
        <summary>
          {t('消息投递记录')} {inbox?.total ?? 0}
        </summary>
        {props.inboxError && <p role="alert">{props.inboxError}</p>}
        {inbox?.items.map((item) => (
          <article className="inbox-record" key={item.submissionId}>
            <strong>
              #{item.sequence} ·{' '}
              {
                {
                  RECEIVED: t('已收到'),
                  QUEUED: t('等待应用'),
                  APPLIED: t('已应用'),
                  REJECTED: t('未应用'),
                }[item.status]
              }
            </strong>
            <p>{item.messageExcerpt}</p>
            {item.reason && (
              <p>
                {item.reason === 'TASK_STOPPED'
                  ? t('任务已停止，这条消息未应用。')
                  : item.reason === 'USER_REMOVED_FROM_QUEUE'
                    ? t('已移出待发队列。')
                    : item.reason}
              </p>
            )}
            <small>{item.submissionId}</small>
            <button
              className="text-button"
              onClick={() => props.onArtifact(item.messageArtifactHash)}
            >
              {t('原消息')}
            </button>
            {item.status === 'QUEUED' &&
              item.submissionId === head?.submissionId &&
              !props.active &&
              !props.cancelled &&
              !queueNeedsReceipt(props.task.view) && (
                <button
                  className="text-button"
                  disabled={props.isPending('apply-inbox')}
                  onClick={() => props.applyQueued(item)}
                >
                  {t('按原授权应用')}
                </button>
              )}
          </article>
        ))}
        <button
          className="text-button"
          disabled={props.inboxAfter === 0}
          onClick={() => props.setInboxAfter(0)}
        >
          {t('首批')}
        </button>
        {inbox?.hasMore && inbox.nextAfterSequence !== null && (
          <button
            className="text-button"
            onClick={() => props.setInboxAfter(inbox.nextAfterSequence!)}
          >
            {t('下一批')}
          </button>
        )}
      </details>
      {props.runEventsError && (
        <p className="model-reason" role="alert">
          {props.runEventsError}
        </p>
      )}
      <EventLog events={props.runEvents} />
    </>
  );
}
type RunHistoryActivityProps = {
  approvals: UserWorkspaceController['approvals'];
  panel: UserWorkspaceController['panel'];
  task: UserWorkspaceController['task'];
  run: UserWorkspaceController['run'];
  steps: UserWorkspaceController['steps'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  setSteps: UserWorkspaceController['setSteps'];
  setAutomatic: UserWorkspaceController['setAutomatic'];
  delivery: UserWorkspaceController['delivery'];
  setDelivery: UserWorkspaceController['setDelivery'];
  requiresQueue: UserWorkspaceController['requiresQueue'];
  perform: UserWorkspaceController['perform'];
  isPending: UserWorkspaceController['isPending'];
  busy: UserWorkspaceController['busy'];
  inbox: UserWorkspaceController['inbox'];
  inboxError: UserWorkspaceController['inboxError'];
  onArtifact: UserWorkspaceController['onArtifact'];
  active: UserWorkspaceController['active'];
  cancelled: UserWorkspaceController['cancelled'];
  applyQueued: UserWorkspaceController['applyQueued'];
  inboxAfter: UserWorkspaceController['inboxAfter'];
  setInboxAfter: UserWorkspaceController['setInboxAfter'];
  runEventsError: UserWorkspaceController['runEventsError'];
  runEvents: UserWorkspaceController['runEvents'];
};
export function RunHistoryActivity(props: RunHistoryActivityProps) {
  return (
    <Activity mode={props.panel === 'run' ? 'visible' : 'hidden'}>
      <RunHistoryContent {...props} />
    </Activity>
  );
}
type RunHistoryPanelProps = {
  approvals: UserWorkspaceController['approvals'];
  openedTabs: UserWorkspaceController['openedTabs'];
  panel: UserWorkspaceController['panel'];
  task: UserWorkspaceController['task'];
  run: UserWorkspaceController['run'];
  steps: UserWorkspaceController['steps'];
  pendingSubmission: UserWorkspaceController['pendingSubmission'];
  setSteps: UserWorkspaceController['setSteps'];
  setAutomatic: UserWorkspaceController['setAutomatic'];
  delivery: UserWorkspaceController['delivery'];
  setDelivery: UserWorkspaceController['setDelivery'];
  requiresQueue: UserWorkspaceController['requiresQueue'];
  perform: UserWorkspaceController['perform'];
  isPending: UserWorkspaceController['isPending'];
  busy: UserWorkspaceController['busy'];
  inbox: UserWorkspaceController['inbox'];
  inboxError: UserWorkspaceController['inboxError'];
  onArtifact: UserWorkspaceController['onArtifact'];
  active: UserWorkspaceController['active'];
  cancelled: UserWorkspaceController['cancelled'];
  applyQueued: UserWorkspaceController['applyQueued'];
  inboxAfter: UserWorkspaceController['inboxAfter'];
  setInboxAfter: UserWorkspaceController['setInboxAfter'];
  runEventsError: UserWorkspaceController['runEventsError'];
  runEvents: UserWorkspaceController['runEvents'];
};
export function RunHistoryPanel(props: RunHistoryPanelProps) {
  return <>{props.openedTabs.includes('run') && <RunHistoryActivity {...props} />}</>;
}
