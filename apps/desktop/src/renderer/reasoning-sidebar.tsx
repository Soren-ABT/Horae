import { t } from './i18n.js';
import { Activity, useLayoutEffect, useRef, useState } from 'react';
import type { BilateralDialogueState } from '../../../../packages/contracts/src/reasoning-dialogue.js';
import { sameReasoningModel } from '../../../../packages/contracts/src/reasoning-pool.js';
import { ChatContent } from './features/chat/chat-content.js';
import { Icon } from './icons.js';
import type {
  ReasoningDetailsProps,
  ReasoningDetailViewModel,
} from './reasoning-detail-controller.js';
import {
  dialogueDelivery,
  dialoguePurposeLabels,
  dialogueSidebarStatus,
  dialogueStopReason,
  discussionProgressLabel,
  readyDialogueReport,
} from './reasoning-sidebar-model.js';
import { ReasoningSidebarProcess } from './reasoning-sidebar-process.js';
import { ReasoningSidebarReport } from './reasoning-sidebar-report.js';
import './reasoning-sidebar.css';

type SidebarProps = Pick<
  ReasoningDetailViewModel,
  | 'data'
  | 'unit'
  | 'busy'
  | 'allowedActions'
  | 'control'
  | 'onArtifact'
  | 'answer'
  | 'changeAnswer'
  | 'answerPending'
  | 'answerError'
  | 'answerNotice'
  | 'retryAnswer'
  | 'submitAnswer'
> & {
  dialogue: BilateralDialogueState;
  onDeliveredAnswer?: ReasoningDetailsProps['onDeliveredAnswer'];
  focusReport?: ReasoningDetailsProps['focusReport'];
  mainConversation?: ReasoningDetailsProps['mainConversation'];
};
type SidebarPage = 'process' | 'report';
const stageGoals = {
  DECISION: '辅助决策',
  OPTIONS: '比较方案',
  EXPERIMENT: '设计实验',
  EVALUATION: '结果评估',
} as const;

function SidebarSummary({
  data,
  unit,
  dialogue,
  showModels,
  onDeliveredAnswer,
  mainConversation,
}: Pick<SidebarProps, 'data' | 'unit' | 'dialogue' | 'onDeliveredAnswer' | 'mainConversation'> & {
  showModels: boolean;
}) {
  const status = dialogueSidebarStatus(unit);
  const report = readyDialogueReport(unit);
  const delivery = dialogueDelivery(data, unit);
  const answer = data.deliveredAnswer;
  const characters = Array.from(unit.question.replace(/\s+/gu, ' ').trim());
  const fullQuestion = characters.length > 96 || unit.question.includes('\n');
  const goal = dialogue.directed?.intent?.stageGoal;
  const purpose = goal
    ? t(stageGoals[goal]!)
    : dialogue.directed && !dialogue.directed.intent
      ? null
      : t(dialoguePurposeLabels[dialogue.purpose]!);
  return (
    <header className="rd-header">
      <div className="rd-kicker">
        <span>
          <Icon name="reasoning" size={15} /> {t('双助手推理')}
        </span>
        <span className="rd-header-meta">
          {[purpose, unit.origin === 'AUTO' ? t('自动发起') : null].filter(Boolean).join(' · ')}
        </span>
      </div>
      <h2 className="rd-heading">
        {characters.slice(0, 96).join('')}
        {characters.length > 96 ? '…' : ''}
      </h2>
      {fullQuestion && (
        <details className="rd-disclosure rd-question">
          <summary>{t('查看完整问题')}</summary>
          <ChatContent text={unit.question} />
        </details>
      )}
      <div className="rd-status-row" role="status">
        <span className="rd-badge" data-tone={status.tone}>
          {report &&
          !report.report.stage &&
          dialogue.outcome?.kind === 'CONVERGED' &&
          status.tone === 'positive' &&
          (dialogue.discussion || status.label === t('已交回'))
            ? t('已收敛')
            : status.label}
        </span>
        {delivery && (
          <span className="rd-delivery" data-tone={delivery.tone}>
            {delivery.label}
            {delivery.returnToChat && data.run?.state === 'PAUSED' && mainConversation?.canResume
              ? t('。可在主对话恢复任务。')
              : ''}
          </span>
        )}
      </div>
      {answer && report && onDeliveredAnswer && (
        <button
          className="rd-artifact"
          type="button"
          data-report-answer-link
          onClick={() =>
            onDeliveredAnswer({
              source: answer,
              reportWorkUnitId: unit.workUnitId,
              reportArtifactHash: report.hash,
            })
          }
        >
          <Icon name="link" size={14} /> {t('查看主对话答复')}
        </button>
      )}
      {!answer && delivery?.returnToChat && mainConversation && (
        <button
          className="rd-artifact"
          type="button"
          onClick={(event) => mainConversation.open(event.currentTarget)}
        >
          <Icon name="arrow-left" size={14} /> {t('返回主对话')}
        </button>
      )}
      {showModels && <SidebarModels dialogue={dialogue} />}
    </header>
  );
}

function SidebarModels({ dialogue }: Pick<SidebarProps, 'dialogue'>) {
  return (
    <>
      <div className="rd-seats" role="group" aria-label={t('参与模型')}>
        {(['A', 'B'] as const).map((seat) => {
          const model = dialogue.slots[seat].modelBinding.model;
          return (
            <span className="rd-seat-model" data-seat={seat} title={model} key={seat}>
              {model}
            </span>
          );
        })}
      </div>
      {sameReasoningModel(dialogue.slots.A, dialogue.slots.B) && (
        <small>{t('两位助手使用同一模型，分别生成意见。')}</small>
      )}
    </>
  );
}

function SidebarBudget({ data, unit }: Pick<SidebarProps, 'data' | 'unit'>) {
  const dispatched = data.activeOperations.filter(
    (operation) => operation.status === 'DISPATCHED',
  ).length;
  const hasCost = data.usage.spent > 0 || data.usage.unknown > 0 || data.usage.reserved > 0;
  const budgetLabel = data.view.task.budgetUnit === 'modelCalls' ? t('次') : t('微美元');
  const allocated = (amount: number) => `${amount.toLocaleString('zh-CN')} ${budgetLabel}`;
  return (
    <div className="rd-meter">
      <div className="rd-budget-line">
        <span>{t('已分配调用')}</span>
        <strong>
          {unit.callsAllocated} / {unit.maxCalls}
        </strong>
      </div>
      <progress aria-label={t('已分配调用')} value={unit.callsAllocated} max={unit.maxCalls} />
      {(hasCost || dispatched > 0) && (
        <div className="rd-budget-line rd-usage">
          {dispatched > 0 && (
            <span>
              {dispatched} {t('个调用在途')}
            </span>
          )}
          {data.usage.spent > 0 && (
            <span>
              {t('已记账')} {allocated(data.usage.spent)}
            </span>
          )}
          {data.usage.reserved > 0 && (
            <span>
              {t('预留')} {allocated(data.usage.reserved)}
            </span>
          )}
          {data.usage.unknown > 0 && (
            <span>
              {t('待确认')} {allocated(data.usage.unknown)}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function SidebarActions({
  allowedActions,
  busy,
  control,
  unit,
  onArtifact,
  runDetails,
}: Pick<SidebarProps, 'allowedActions' | 'busy' | 'control' | 'unit' | 'onArtifact'> & {
  runDetails?: React.ReactNode;
}) {
  return (
    <div className="rd-actions">
      {allowedActions.pause && (
        <button
          type="button"
          className="rd-action"
          disabled={busy}
          onClick={() => control('PAUSE')}
        >
          {t('暂停')}
        </button>
      )}
      {allowedActions.resume && unit.waitReason !== 'INPUT' && (
        <button
          type="button"
          className="rd-action"
          data-variant="primary"
          disabled={busy}
          onClick={() => control('RESUME')}
        >
          {t('恢复')}
        </button>
      )}
      <details className="rd-more">
        <summary>{t('更多操作')}</summary>
        <div className="rd-actions">
          <button
            type="button"
            className="rd-artifact"
            onClick={() => onArtifact(unit.configArtifactHash)}
          >
            {t('问题与授权')} <Icon name="external" size={13} />
          </button>
          {allowedActions.cancel && (
            <button
              type="button"
              className="rd-action"
              data-variant="danger"
              disabled={busy}
              onClick={() => control('CANCEL')}
            >
              {t('取消推理')}
            </button>
          )}
        </div>
        {runDetails}
      </details>
    </div>
  );
}

function SidebarNotice({ unit, data }: Pick<SidebarProps, 'unit' | 'data'>) {
  const stop = dialogueStopReason(unit, data.stages.at(-1));
  if (!stop) return null;
  return (
    <div
      className="rd-callout"
      role="status"
      data-tone={unit.state === 'FAILED' ? 'danger' : 'warning'}
    >
      {'text' in stop ? (
        <ChatContent text={stop.text} />
      ) : (
        <details className="rd-disclosure">
          <summary>{t('查看运行原因')}</summary>
          <code>{stop.code}</code>
        </details>
      )}
    </div>
  );
}

export function ReasoningSidebar(props: SidebarProps) {
  const { unit, dialogue, onArtifact } = props;
  const report = readyDialogueReport(unit);
  const [selected, setSelected] = useState<SidebarPage | null>(null);
  const hasDraft = !!(props.answer.trim() || props.answerPending || props.answerNotice);
  const page = report ? (selected ?? (hasDraft ? 'process' : 'report')) : 'process';
  const needsInput = unit.state === 'WAITING' && unit.waitReason === 'INPUT';
  const panel = useRef<HTMLElement>(null);
  const positions = useRef({ process: 0, report: 0 });
  const hasReport = !!report;
  useLayoutEffect(() => {
    const dock = panel.current?.closest<HTMLElement>('.dock-panel-body');
    if (!dock) return;
    dock.scrollTo({ top: positions.current[page] });
    const remember = () => {
      if (!dock.clientHeight) return;
      const previous = positions.current[page];
      positions.current[page] = dock.scrollTop;
      if (
        !hasReport &&
        dock.scrollTop < previous - 2 &&
        dock.scrollHeight - dock.clientHeight - dock.scrollTop > 48
      )
        setSelected('process');
    };
    dock.addEventListener('scroll', remember, { passive: true });
    return () => dock.removeEventListener('scroll', remember);
  }, [page, hasReport]);
  useLayoutEffect(() => {
    if (!props.focusReport) return;
    if (page !== 'report') {
      positions.current.report = 0;
      setSelected('report');
      return;
    }
    panel.current?.querySelector<HTMLButtonElement>('[data-report-answer-link]')?.focus();
    props.focusReport();
  }, [props.focusReport, page]);
  const changePage = (next: SidebarPage) => {
    const dock = panel.current?.closest('.dock-panel-body');
    if (dock) positions.current[page] = dock.scrollTop;
    setSelected(next);
  };
  return (
    <section
      className="rd-panel"
      aria-label={t('双助手推理')}
      data-view={page}
      ref={panel}
      onClickCapture={(event) => {
        if (
          !hasReport &&
          event.target instanceof Element &&
          event.target.closest('.rd-message-toggle, .rd-round-result > summary')
        )
          setSelected('process');
      }}
    >
      <SidebarSummary {...props} showModels={page === 'process' && !dialogue.discussion} />
      {page === 'process' && (
        <div className="rd-runtime">
          {dialogue.discussion ? (
            <span className="rd-discussion-progress">
              {discussionProgressLabel(unit)} ·{' '}
              {dialogue.discussion.maximumRounds !== undefined
                ? t('上限 {maximumRounds} 轮', {
                    maximumRounds: String(dialogue.discussion.maximumRounds),
                  })
                : t('原最低 {minimumRounds} 轮', {
                    minimumRounds: String(dialogue.discussion.minimumRounds),
                  })}
            </span>
          ) : (
            <SidebarBudget {...props} />
          )}
          <SidebarActions
            {...props}
            runDetails={
              dialogue.discussion && (
                <>
                  <SidebarModels dialogue={dialogue} />
                  <SidebarBudget {...props} />
                </>
              )
            }
          />
        </div>
      )}
      {!needsInput && <SidebarNotice unit={unit} data={props.data} />}
      {report && (
        <nav className="rd-panel-nav" aria-label={t('推理视图')}>
          <button
            type="button"
            className="rd-tab"
            aria-pressed={page === 'report'}
            onClick={() => changePage('report')}
          >
            {t('报告')}
          </button>
          <button
            type="button"
            className="rd-tab"
            aria-pressed={page === 'process'}
            onClick={() => changePage('process')}
          >
            {t('对话')}
          </button>
        </nav>
      )}
      {report && (
        <Activity mode={page === 'report' ? 'visible' : 'hidden'}>
          <ReasoningSidebarReport
            report={report.report}
            reportHash={report.hash}
            rounds={dialogue.rounds}
            onArtifact={onArtifact}
          />
          <details className="rd-disclosure rd-run-info">
            <summary>{t('模型、调用与授权')}</summary>
            <div>
              <SidebarModels dialogue={dialogue} />
              <SidebarBudget {...props} />
              <SidebarActions {...props} />
            </div>
          </details>
        </Activity>
      )}
      <Activity mode={page === 'process' ? 'visible' : 'hidden'}>
        <ReasoningSidebarProcess
          {...props}
          submitAnswer={() => {
            setSelected('process');
            props.submitAnswer();
          }}
          notice={needsInput ? <SidebarNotice unit={unit} data={props.data} /> : null}
        />
      </Activity>
    </section>
  );
}
