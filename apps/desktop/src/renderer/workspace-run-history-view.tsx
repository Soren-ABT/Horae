import { Activity } from 'react';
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
      <h3>推进状态</h3>
      <TaskDiagnosticsExport taskId={props.task.view.task.id} />
      <p>{run ? runStates[run.state] : '尚未开始'}</p>
      {run && (
        <p>
          {run.stepsAllocated} / {run.maxSteps} 轮 · {run.id}
        </p>
      )}
      {run?.reason && <p>{stopReasons[run.reason] ?? run.reason}</p>}
      {props.task.runtime?.contextManagement && (
        <details>
          <summary>上下文整理 · {props.task.runtime.contextManagement.calls} 次调用</summary>
          {!!props.task.runtime.contextManagement.auxiliaryCalls && (
            <p>其中检索与视觉处理 {props.task.runtime.contextManagement.auxiliaryCalls} 次。</p>
          )}
          <p>
            已读取 {Math.ceil(props.task.runtime.contextManagement.readBytes / 1024)}{' '}
            KiB，计入任务用量。
          </p>
          {props.task.runtime.contextManagement.jobs.map((job) => (
            <p key={job.id}>
              {job.scopeId ? `工作包 ${job.scopeId}` : '主线'} · {job.state} · {job.sourceCount}{' '}
              个读取片段
              {job.reason ? ` · ${job.reason}` : ''}
            </p>
          ))}
        </details>
      )}
      {!!props.task.runtime?.reading?.length && (
        <details>
          <summary>阅读覆盖</summary>
          {props.task.runtime.reading.map((record) => (
            <p key={record.id}>
              {record.consumer === 'context-manager'
                ? '上下文管理'
                : record.scopeId
                  ? '工作包'
                  : '主线'}{' '}
              · {record.documentId.slice(0, 10)} · 已送达文字 {record.deliveredBytes}/
              {record.totalBytes} B ·
              {record.analysisReportedComplete ? '分析范围已齐' : '分析范围未齐'}
              {!record.allPagesHaveText ? ' · 含缺失文字页' : ''}
            </p>
          ))}
        </details>
      )}
      {!!props.task.runtime?.readingPlans?.length && (
        <details>
          <summary>逐段阅读计划</summary>
          {props.task.runtime.readingPlans.map((plan) => (
            <p key={plan.id}>
              {plan.scopeId ? '工作包' : '主线'} · {plan.documentId.slice(0, 10)} · {plan.analyzed}/
              {plan.total} 段已报告分析 · {plan.state}
              {plan.unresolved ? ` · ${plan.unresolved} 段待解决` : ''}
              {plan.reason ? ` · ${plan.reason}` : ''}
            </p>
          ))}
        </details>
      )}
      {!!props.task.runtime?.semanticIndexes?.length && (
        <details>
          <summary>语义索引</summary>
          {props.task.runtime.semanticIndexes.map((index) => (
            <p key={index.id}>
              {index.state} · {index.blocks} 块 · {Math.ceil(index.indexedBytes / 1024)} KiB ·{' '}
              {index.calls} 次调用 · {(index.elapsedMs / 1000).toFixed(1)} 秒 ·{' '}
              {index.unit === 'microUSD'
                ? `$${(index.spent / 1000000).toFixed(4)}`
                : `${index.spent} 次计费调用`}
            </p>
          ))}
        </details>
      )}
      <label>
        本次新授权轮数
        <input
          aria-label="自动推进步数"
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
        消息投递方式
        <select
          aria-label="消息投递方式"
          value={props.delivery}
          disabled={!!props.pendingSubmission}
          onChange={(event) => props.setDelivery(event.target.value as typeof props.delivery)}
        >
          <option value="advance">
            {props.requiresQueue ? '下个边界应用并推进' : '提交并推进'}
          </option>
          <option value="save">{props.requiresQueue ? '下个边界只保存' : '只保存消息'}</option>
          <option value="interrupt">中断并修改</option>
        </select>
      </label>
      <p className="form-note">
        {props.delivery === 'interrupt'
          ? '先停止当前执行并保存这条修改。若上一次调用的结果尚未确认，修改会留在待发消息里，核对后才能继续。'
          : props.requiresQueue
            ? '当前执行结束这一轮后，按提交顺序处理待发消息。'
            : props.delivery === 'save'
              ? '只把消息存入本次对话。'
              : '发送消息后继续本次对话。'}
      </p>
      <TaskStopControls task={props.task} perform={props.perform} isPending={props.isPending} />
      <QuestionCard task={props.task} />
    </div>
  );
}
type RunHistoryContentProps = {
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
export function RunHistoryContent(props: RunHistoryContentProps) {
  const { inbox } = props;
  return (
    <>
      <ActivityStream task={props.task} />
      <RunDetails {...props} />
      <TaskPlanPanel key={props.task.view.task.id} task={props.task} steps={props.steps} />
      <SubagentRecords
        key={props.task.view.task.id}
        view={props.task.view}
        onArtifact={props.onArtifact}
      />
      <UserExecution task={props.task} busy={props.busy} perform={props.perform} />
      <HostExecution task={props.task} />
      <NetworkPanel task={props.task} />
      <details className="panel-section">
        <summary>消息投递记录 {inbox?.total ?? 0}</summary>
        {props.inboxError && <p role="alert">{props.inboxError}</p>}
        {inbox?.items.map((item) => (
          <article className="inbox-record" key={item.submissionId}>
            <strong>
              #{item.sequence} ·{' '}
              {
                { RECEIVED: '已收到', QUEUED: '等待应用', APPLIED: '已应用', REJECTED: '未应用' }[
                  item.status
                ]
              }
            </strong>
            <p>{item.messageExcerpt}</p>
            {item.reason && (
              <p>{item.reason === 'TASK_STOPPED' ? '任务已停止，这条消息未应用。' : item.reason}</p>
            )}
            <small>{item.submissionId}</small>
            <button
              className="text-button"
              onClick={() => props.onArtifact(item.messageArtifactHash)}
            >
              原消息
            </button>
            {item.status === 'QUEUED' &&
              !props.active &&
              !props.cancelled &&
              !queueNeedsReceipt(props.task.view) && (
                <button
                  className="text-button"
                  disabled={props.isPending('apply-inbox')}
                  onClick={() => props.applyQueued(item)}
                >
                  按原授权应用
                </button>
              )}
          </article>
        ))}
        <button
          className="text-button"
          disabled={props.inboxAfter === 0}
          onClick={() => props.setInboxAfter(0)}
        >
          首批
        </button>
        {inbox?.hasMore && inbox.nextAfterSequence !== null && (
          <button
            className="text-button"
            onClick={() => props.setInboxAfter(inbox.nextAfterSequence!)}
          >
            下一批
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
