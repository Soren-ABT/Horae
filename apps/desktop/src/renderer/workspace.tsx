import { t } from './i18n.js';
import { useEffect, useId, useRef } from 'react';
import { isFrontReader } from './reader-layer.js';
import { DocumentReader } from './document-reader.js';
import { usePanelResize, PanelResizeHandle } from './panel-resize.js';
import type { StoredEvent, TaskView } from '../shared/types.js';
import {
  budgetAmount,
  checkLabels,
  displayDate,
  latestReceipt,
  statusClass,
} from './presentation.js';

const eventTitles: Record<string, string> = {
  TaskCreated: '任务已建立',
  OwnerClaimed: '执行所有权已确认',
  ContractRevised: '输入与验收契约已更新',
  CheckpointSaved: '工作检查点已保存',
  CancellationRequested: '已请求取消任务',
  AdmissionDenied: '执行准入未通过',
  OperationAdmitted: '操作已获准，额度已预留',
  OperationReleased: '操作已放行执行',
  OperationSettled: '操作结果已记录',
  EvidenceChecked: '独立证据检查已完成',
  ExecutorError: '执行器报告错误',
  OperationPrepared: '准备执行操作',
  OperationDispatched: '操作已派发',
  OperationCompleted: '操作结果已记录',
  OperationSucceeded: '操作执行成功',
  EvidenceRecorded: '验证证据已保存',
  VerificationRecorded: '独立检查已记录',
  TaskAccepted: '当前版本通过验收',
  TaskCancelled: '任务已取消',
  TaskRevised: '任务输入已更新',
  TaskInputRevised: '任务输入已更新',
  FrontierUpdated: '工作检查点已保存',
  TaskBlocked: '任务等待处理',
  BudgetExhausted: '额度已耗尽',
};

export function TaskTimeline({
  view,
  events,
  onArtifact,
}: {
  view: TaskView;
  events: StoredEvent[];
  onArtifact: (hash: string) => void;
}) {
  return (
    <div className="task-timeline">
      <section className="activity-section" aria-label={t('持久活动记录')}>
        <div className="section-heading">
          <h2>{t('推进记录')}</h2>
          <span>{t('{count} 条持久事件', { count: events.length })}</span>
        </div>
        {events.length ? (
          <ol className="activity-list">
            {events.map((event) => (
              <li key={event.seq}>
                <span
                  className={'activity-marker ' + (event.type === 'TaskAccepted' ? 'positive' : '')}
                >
                  {event.type === 'TaskAccepted' ? '✓' : ''}
                </span>
                <details>
                  <summary>
                    <span>{t(eventTitles[event.type] ?? event.type)}</span>
                    <time>{displayDate(event.createdAt)}</time>
                  </summary>
                  <div className="event-detail">
                    <code>
                      {event.type} · #{event.seq}
                    </code>
                    <pre>{JSON.stringify(event.payload, null, 2)}</pre>
                  </div>
                </details>
              </li>
            ))}
          </ol>
        ) : (
          <p className="inline-empty">{t('正在读取任务的持久活动记录…')}</p>
        )}
      </section>
      <section className="frontier-block">
        <div className="block-title">
          {view.task.status === 'ACCEPTED' ? t('验收前检查点') : t('最近持久检查点')}
          <small>{t('已保存')}</small>
        </div>
        <p>{view.task.frontier.summary}</p>
        {view.task.frontier.nextSteps.length > 0 && (
          <div className="frontier-items">
            <h3>{t('下一步')}</h3>
            <ol>
              {view.task.frontier.nextSteps.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
          </div>
        )}
        {view.task.frontier.unresolved.length > 0 && (
          <div className="frontier-items">
            <h3>{t('未决事项')}</h3>
            <ul>
              {view.task.frontier.unresolved.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        )}
      </section>
      <section className="criteria-section">
        <div className="section-heading">
          <h2>{t('验收证据')}</h2>
          <span>
            {t('{count} / {total} 通过', {
              count: view.task.criteria.filter((c) => latestReceipt(view, c.id)?.status === 'PASS')
                .length,
              total: view.task.criteria.length,
            })}
          </span>
        </div>
        {view.task.criteria.map((criterion) => {
          const receipt = latestReceipt(view, criterion.id);
          return (
            <article className="criterion-row" key={criterion.id}>
              <span className={'criterion-icon ' + statusClass(receipt?.status ?? '')}>
                {receipt?.status === 'PASS' ? '✓' : '○'}
              </span>
              <div>
                <h3>{criterion.description}</h3>
                <p>{receipt?.reason ?? t('等待候选产物与独立检查。')}</p>
                <div className="receipt-footer">
                  <span className={'status ' + statusClass(receipt?.status ?? '')}>
                    {receipt ? t(checkLabels[receipt.status] ?? receipt.status) : t('待检查')}
                  </span>
                  {receipt && (
                    <button
                      className="text-button artifact-link"
                      onClick={() => onArtifact(receipt.artifactHash)}
                    >
                      {t('查看原始产物')}
                      <span aria-hidden="true">↗</span>
                    </button>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </section>
      {view.task.stopReason && (
        <p className="stop-reason">
          <span>{t('停止原因')}</span>
          <code>{view.task.stopReason}</code>
        </p>
      )}
    </div>
  );
}

export function EvidencePanel({
  view,
  onArtifact,
}: {
  view: TaskView;
  onArtifact: (hash: string) => void;
}) {
  const calls = view.operations.filter((operation) => operation.capability === 'model.generate');
  return (
    <>
      <section>
        <div className="inspector-label">
          {t('模型调用')}
          <small>{calls.length}</small>
        </div>
        <div className="budget-number">
          {calls.filter((operation) => ['SUCCEEDED', 'FAILED'].includes(operation.status)).length}
          <small> {t(' 次已结束')}</small>
        </div>
        {view.task.budgetUnit === 'modelCalls' && (
          <p className="muted">
            {t('剩余')}
            {budgetAmount(view, view.budget.available)}
          </p>
        )}
        <dl className="budget-breakdown">
          <div>
            <dt>{t('已准备')}</dt>
            <dd>{calls.filter((operation) => operation.status === 'ADMITTED').length}</dd>
          </div>
          <div>
            <dt>{t('执行中')}</dt>
            <dd>{calls.filter((operation) => operation.status === 'DISPATCHED').length}</dd>
          </div>
          <div>
            <dt>{t('待核对')}</dt>
            <dd>{calls.filter((operation) => operation.status === 'UNKNOWN').length}</dd>
          </div>
        </dl>
      </section>
      <section>
        <div className="inspector-label">
          {t('产物与证据')}
          <small>{view.evidence.length}</small>
        </div>
        <div className="artifact-list">
          {view.evidence.length ? (
            view.evidence.toReversed().map((receipt) => (
              <button key={receipt.id} onClick={() => onArtifact(receipt.artifactHash)}>
                <span className={'artifact-status ' + statusClass(receipt.status)}>◇</span>
                <span>
                  <strong>{receipt.criterionId}</strong>
                  <small>
                    {receipt.artifactHash.slice(0, 12)} · v{receipt.inputVersion}
                    {receipt.inputVersion !== view.task.inputVersion ||
                    receipt.contractVersion !== view.task.contractVersion
                      ? t(' · 已过期')
                      : ''}
                  </small>
                </span>
                <span aria-hidden="true">↗</span>
              </button>
            ))
          ) : (
            <p className="muted">{t('尚无验证回执。')}</p>
          )}
        </div>
      </section>
      <section>
        <div className="inspector-label">{t('模型绑定')}</div>
        <strong className="binding-name">{view.task.modelBinding.model}</strong>
        <p className="muted">
          {view.task.modelBinding.provider} · revision {view.task.modelBinding.revision}
        </p>
      </section>
      <section>
        <div className="inspector-label">
          {t('操作账本')}
          <small>{view.operations.length}</small>
        </div>
        {view.operations.map((operation) => (
          <div className="operation-entry" key={operation.id}>
            <strong>{operation.capability}</strong>
            <span>{operation.status}</span>
          </div>
        ))}
      </section>
    </>
  );
}

export function ArtifactDialog({
  artifact,
  onClose,
  title = t('原始产物'),
  path,
  sourceText,
  returnFocus,
  metadata = [],
  selection,
  hashLabel = t('原件 SHA-256'),
  sizeLabel = t('原件大小'),
  returnFocusResolver,
}: {
  artifact: { content: string; hash: string; size: number };
  onClose: () => void;
  title?: string;
  path?: string;
  sourceText?: string;
  returnFocus?: HTMLElement | null;
  metadata?: Array<{ label: string; value: string }>;
  selection?: { start: number; end: number };
  hashLabel?: string;
  sizeLabel?: string;
  returnFocusResolver?: () => HTMLElement | null;
}) {
  const dialog = useRef<HTMLElement>(null);
  const titleId = useId();
  const resize = usePanelResize({
    panelRef: dialog,
    getContainer: (element) => element.closest('.main-pane'),
    storageKey: 'horae.artifact-reader-width.v1',
    edge: 'start',
    min: 300,
    max: 720,
    defaultSize: 520,
    minRemaining: 360,
  });
  const previousFocus = useRef(returnFocus ?? (document.activeElement as HTMLElement | null));
  useEffect(() => {
    const element = dialog.current;
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !document.querySelector('[data-search-palette-open]') &&
        isFrontReader(element)
      ) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('keydown', escape);
      const previous = returnFocusResolver?.() ?? previousFocus.current;
      if (
        previous?.isConnected &&
        !previous.matches(':disabled,[aria-disabled="true"]') &&
        !previous.closest('[inert]') &&
        previous.getClientRects().length &&
        (document.activeElement === document.body ||
          element?.contains(document.activeElement) ||
          !document.activeElement?.isConnected)
      )
        previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <aside
      ref={dialog}
      className="artifact-modal reader-dock"
      aria-labelledby={titleId}
      style={resize.style}
    >
      <PanelResizeHandle resize={resize} label={t('调整原件阅读器宽度')} />
      <header>
        <h2 id={titleId}>{title}</h2>
        <button className="icon-button" autoFocus aria-label={t('关闭产物')} onClick={onClose}>
          ×
        </button>
      </header>
      <DocumentReader
        identity={JSON.stringify([artifact.hash, path ?? title])}
        path={path ?? title}
        text={artifact.content}
        {...(selection ? { selection, initialMode: 'source' as const } : {})}
        {...(sourceText !== undefined ? { sourceText } : {})}
        format={path && /\.(?:md|markdown)$/i.test(path) ? 'markdown' : 'text'}
        complete={
          new TextEncoder().encode(sourceText ?? artifact.content).byteLength === artifact.size
        }
        metadata={[
          { label: hashLabel, value: artifact.hash },
          { label: sizeLabel, value: `${artifact.size.toLocaleString()} bytes` },
          ...metadata,
          ...(sourceText !== undefined
            ? [{ label: t('阅读内容'), value: t('原件的可读投影；原文保留读取到的完整内容。') }]
            : []),
        ]}
      />
    </aside>
  );
}
