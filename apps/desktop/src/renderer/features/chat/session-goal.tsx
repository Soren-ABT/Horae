import { createContext, useContext, useId, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { SessionGoal } from '../../../../../../packages/contracts/src/session-goal.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Dialog } from '../../design/primitives.js';
import { Icon } from '../../icons.js';
import { locale, t } from '../../i18n.js';
import { guardChatPaste } from '../../composer-paste.js';
import type { ComposerEntry } from './composer-controls.js';
import {
  goalStatus,
  goalEnded,
  goalDetail,
  goalFields,
  goalSetCommand,
  useSessionGoal,
  type GoalChange,
} from './session-goal-state.js';
import './session-goal.css';

const GoalMenu = createContext<ComposerEntry[]>([]);
export function useGoalMenu() {
  return useContext(GoalMenu);
}
const number = (value: number) => value.toLocaleString(locale());
function continuationCount(goal: SessionGoal) {
  return t('已接续 {used}/{limit} 次', { used: goal.continuations, limit: goal.continuationLimit });
}

export function GoalProgress({
  goal,
  awaitingApproval,
}: {
  goal: SessionGoal;
  awaitingApproval: boolean;
}) {
  const reason = goalDetail(goal);
  return (
    <div className="session-goal-progress">
      <strong>{goalStatus(goal, awaitingApproval)}</strong>
      <div>
        {continuationCount(goal)} · {t('每次最多 {count} 步', { count: goal.maxSteps })}
      </div>
      <div>
        {t('已用 {used}，预留 {reserved} token', {
          used: number(goal.tokensUsed),
          reserved: number(goal.tokensReserved),
        })}
        {goal.tokenBudget !== null && (
          <> · {t('上限 {count}', { count: number(goal.tokenBudget) })}</>
        )}
      </div>
      {reason && <p>{reason}</p>}
    </div>
  );
}

type GoalEditorProps = {
  taskId: string;
  base: SessionGoal | null;
  current: SessionGoal | null;
  busy: boolean;
  submit: (input: GoalChange) => void;
  back: () => void;
};
export function GoalEditor({ taskId, base, current, busy, submit, back }: GoalEditorProps) {
  const form = useId();
  const fresh = !base || goalEnded(base);
  const [draft, update] = useState(() => goalFields(fresh ? null : base));
  const stale = base?.revision !== current?.revision;
  const consumed = fresh || !current ? 0 : current.tokensUsed + current.tokensReserved;
  const minimum = fresh || !current ? 1 : Math.max(1, current.continuations);
  const lowLimit =
    !!current &&
    !fresh &&
    current.reason === 'CONTINUATION_LIMIT' &&
    Number(draft.continuationLimit) <= current.continuations;
  const budgetTooSmall = !draft.useTaskBudget && Number(draft.tokenBudget) < Math.max(1, consumed);
  return (
    <form
      id={form}
      className="session-goal-editor"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !stale && !lowLimit && !budgetTooSmall && draft.objective.trim())
          submit(goalSetCommand(taskId, base, draft));
      }}
    >
      <label>
        {t('目标与验收条件')}
        <textarea
          data-initial-focus
          rows={4}
          required
          maxLength={8192}
          onPaste={guardChatPaste}
          value={draft.objective}
          placeholder={t('写清要交付什么、如何验证，以及何时需要停下来询问。')}
          onChange={(e) => update({ ...draft, objective: e.target.value })}
        />
      </label>
      <div className="session-goal-limits">
        <label>
          {t('接续次数上限')}
          <input
            type="number"
            required
            min={minimum}
            max={100}
            value={draft.continuationLimit}
            onChange={(e) => update({ ...draft, continuationLimit: e.target.value })}
          />
        </label>
        <label>
          {t('每次最多步数')}
          <input
            type="number"
            required
            min={1}
            max={200}
            value={draft.maxSteps}
            onChange={(e) => update({ ...draft, maxSteps: e.target.value })}
          />
        </label>
        <label>
          {t('目标总预算（token）')}
          <input
            type="number"
            required
            disabled={draft.useTaskBudget}
            min={Math.max(1, consumed)}
            max={Number.MAX_SAFE_INTEGER}
            value={draft.tokenBudget}
            onChange={(e) => update({ ...draft, tokenBudget: e.target.value })}
          />
        </label>
      </div>
      <label className="session-goal-check">
        <input
          type="checkbox"
          checked={draft.useTaskBudget}
          onChange={(e) => update({ ...draft, useTaskBudget: e.target.checked })}
        />
        {t('只使用会话预算，不另设目标 token 上限')}
      </label>
      <p>{t('启动后会自动接续并消耗模型额度。预算含输入及输出预留，原有权限和审批仍然有效。')}</p>
      {!fresh && <p>{t('修改会保留累计用量和接续次数。暂停或受阻的目标需要手动恢复。')}</p>}
      {lowLimit && <p role="alert">{t('接续次数上限须高于已接续次数。')}</p>}
      {budgetTooSmall && <p role="alert">{t('预算不能低于已用和预留的总量。')}</p>}
      {stale && <p role="alert">{t('目标已变化。请保留需要的文字，返回核对后重新编辑。')}</p>}
      <div className="session-goal-actions">
        <button type="button" className="text-button" disabled={busy} onClick={back}>
          {t('返回')}
        </button>
        <button
          type="submit"
          className="primary-button"
          disabled={busy || stale || lowLimit || budgetTooSmall || !draft.objective.trim()}
        >
          {fresh ? t('启动持续目标') : t('保存目标')}
        </button>
      </div>
    </form>
  );
}

type GoalAction = (action: 'pause' | 'resume' | 'cancel', goal: SessionGoal) => void;
export function GoalDetails({
  task,
  goal,
  awaitingApproval,
  busy,
  closed,
  edit,
  act,
}: {
  task: UserTaskView;
  goal: SessionGoal;
  awaitingApproval: boolean;
  busy: boolean;
  closed: boolean;
  edit: () => void;
  act: GoalAction;
}) {
  const [confirm, setConfirm] = useState<SessionGoal>();
  const managed = goal.managedRunId && task.run?.id === goal.managedRunId;
  const waitingOther =
    task.run && ['ACTIVE', 'PAUSING', 'PAUSED'].includes(task.run.state) && !managed;
  const blocked =
    (goal.reason === 'CONTINUATION_LIMIT' && goal.continuations >= goal.continuationLimit) ||
    (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget);
  return (
    <>
      <p className="session-goal-objective">{goal.objective}</p>
      <GoalProgress goal={goal} awaitingApproval={awaitingApproval} />
      {!closed &&
        (goalEnded(goal) ? (
          <div className="session-goal-actions">
            <button type="button" className="primary-button" disabled={busy} onClick={edit}>
              {t('新建目标')}
            </button>
          </div>
        ) : (
          <>
            {waitingOther && <p>{t('当前运行由你单独启动。暂停或取消目标不会停止这次运行。')}</p>}
            {confirm && confirm.revision === goal.revision ? (
              <>
                <p>{t('取消后不再自动接续，已发生的修改和费用会保留。')}</p>
                <div className="session-goal-actions">
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => setConfirm(undefined)}
                  >
                    {t('返回')}
                  </button>
                  <button
                    type="button"
                    className="primary-button"
                    disabled={busy}
                    onClick={() => act('cancel', confirm)}
                  >
                    {t('确认取消目标')}
                  </button>
                </div>
              </>
            ) : (
              <div className="session-goal-actions">
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => setConfirm(goal)}
                >
                  {t('取消目标')}
                </button>
                <button type="button" className="text-button" disabled={busy} onClick={edit}>
                  {t('编辑目标')}
                </button>
                {goal.state === 'ACTIVE' ? (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={busy}
                    onClick={() => act('pause', goal)}
                  >
                    {t('暂停目标')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={busy || blocked}
                    onClick={() => act('resume', goal)}
                  >
                    {t('恢复目标')}
                  </button>
                )}
              </div>
            )}
          </>
        ))}
    </>
  );
}

function GoalStrip({
  goal,
  awaitingApproval,
  busy,
  show,
  act,
}: {
  goal: SessionGoal;
  awaitingApproval: boolean;
  busy: boolean;
  show: () => void;
  act: GoalAction;
}) {
  const [hidden, hide] = useState(false);
  if (hidden && goalEnded(goal)) return null;
  return (
    <div className="session-goal-strip">
      <button
        type="button"
        className="session-goal-summary"
        onClick={show}
        aria-haspopup="dialog"
        title={goal.objective}
      >
        <Icon name="target" size={15} />
        <strong>{goalStatus(goal, awaitingApproval)}</strong>
        <span>{goal.objective}</span>
        <small>{continuationCount(goal)}</small>
        <Icon name="chevron" size={13} />
      </button>
      {goalEnded(goal) ? (
        <button type="button" className="text-button" onClick={() => hide(true)}>
          {t('收起')}
        </button>
      ) : goal.state === 'ACTIVE' ? (
        <button
          type="button"
          disabled={busy}
          className="text-button"
          onClick={() => act('pause', goal)}
        >
          {t('暂停目标')}
        </button>
      ) : (
        <button type="button" disabled={busy} className="text-button" onClick={show}>
          {t('查看目标')}
        </button>
      )}
    </div>
  );
}

export function SessionGoalComposer({
  task,
  awaitingApproval,
  children,
}: {
  task: UserTaskView;
  awaitingApproval: boolean;
  children: ReactNode;
}) {
  const { id: taskId, status } = task.view.task;
  const closed = status === 'CANCELLED' || status === 'ACCEPTED';
  const { goal, busy, error, read, change } = useSessionGoal(taskId);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<SessionGoal | null>();
  const dismiss = () => {
    if (!busy) {
      setOpen(false);
      setEditing(undefined);
    }
  };
  const show = () => {
    setOpen(true);
    if (goal === null && !closed) setEditing(null);
    void read();
  };
  const submit = async (input: GoalChange) => {
    if (!(await change(input))) {
      setOpen(true);
      return;
    }
    setEditing(undefined);
    if (input.action !== 'set' || !goal || goalEnded(goal) || goal.state === 'ACTIVE')
      setOpen(false);
  };
  const menu: ComposerEntry[] = [
    {
      label: t('持续目标'),
      description: goal
        ? goalStatus(goal, awaitingApproval)
        : t('设置验收条件、自动接续次数和预算'),
      icon: 'target',
      action: show,
      disabled: closed && !goal,
    },
  ];
  const act: GoalAction = (action, target) =>
    void submit({ action, taskId, expectedRevision: target.revision });
  return (
    <GoalMenu.Provider value={menu}>
      {goal && !closed && (
        <GoalStrip key={goal.id} {...{ goal, awaitingApproval, busy, show, act }} />
      )}
      {children}
      {open &&
        createPortal(
          <Dialog open title={t('持续目标')} onClose={dismiss}>
            {error && (
              <div className="session-goal-error" role="alert">
                {error}{' '}
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => void read()}
                >
                  {t('重新读取')}
                </button>
              </div>
            )}
            {goal === undefined && !error && <p>{t('正在读取…')}</p>}
            {goal !== undefined &&
              (editing !== undefined || !goal ? (
                <GoalEditor
                  taskId={taskId}
                  base={editing ?? null}
                  current={goal}
                  busy={busy || closed || !!error}
                  submit={submit}
                  back={() => (goal ? setEditing(undefined) : dismiss())}
                />
              ) : (
                <GoalDetails
                  {...{ task, goal, awaitingApproval, closed, act }}
                  busy={busy || !!error}
                  edit={() => setEditing(goal)}
                />
              ))}
          </Dialog>,
          document.body,
        )}
    </GoalMenu.Provider>
  );
}
