import { t } from '../../i18n.js';
import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import { states } from '../../reasoning-labels.js';
import { openTranscriptReasoning } from '../../reasoning-ui.js';

type Message = UserTaskView['messages'][number];

export function ReasoningRequestActivity({
  item,
  openUnit,
  openOriginal,
  highlighted,
}: {
  item: Message;
  openUnit: (id: string) => void;
  openOriginal: () => void;
  highlighted: boolean;
}) {
  const activity = item.reasoningRequestActivity;
  const admitted = activity?.admitted ? activity : undefined;
  const outcome = admitted
    ? admitted.state === 'FAILED' && admitted.bilateral && !admitted.hasReport
      ? t('已停止，未生成报告')
      : t(states[admitted.state])
    : activity?.admitted === false
      ? t('未受理')
      : t('尚无确认记录');
  return (
    <div
      className={'reasoning-request-activity' + (highlighted ? ' search-message-target' : '')}
      data-message-id={item.id}
      data-message-sequence={item.sequence}
      data-message-hash={item.artifactHash}
      data-reasoning-request={admitted?.workUnitId ?? ''}
      data-reasoning-state={admitted?.state}
      tabIndex={-1}
    >
      <button
        type="button"
        className="reasoning-status-line"
        onClick={(event) =>
          admitted
            ? openTranscriptReasoning(event, () => openUnit(admitted.workUnitId))
            : openOriginal()
        }
      >
        <Icon name="reasoning" size={17} running={admitted?.state === 'ACTIVE'} />
        <span className="reasoning-request-label">
          {admitted ? (admitted.bilateral ? t('双助手讨论') : t('自动推理')) : t('推理请求')} ·{' '}
          {outcome}
        </span>
        <Icon name="chevron" size={12} />
      </button>
    </div>
  );
}
