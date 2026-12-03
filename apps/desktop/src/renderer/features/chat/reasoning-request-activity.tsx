import type { UserTaskView } from '../../../../../../packages/contracts/src/user-task.js';
import { Icon } from '../../icons.js';
import { states } from '../../reasoning-labels.js';
import { openTranscriptReasoning } from '../../reasoning-ui.js';
import { PathLoader } from '../../design/path-loader.js';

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
      ? '已停止，未生成报告'
      : states[admitted.state]
    : activity?.admitted === false
      ? '未受理'
      : '尚无确认记录';
  return (
    <div
      className={'reasoning-request-activity' + (highlighted ? ' search-message-target' : '')}
      data-message-id={item.id}
      data-message-sequence={item.sequence}
      data-message-hash={item.artifactHash}
      data-reasoning-request={admitted?.workUnitId ?? ''}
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
        {admitted?.state === 'ACTIVE' ? (
          <PathLoader compact shape="triangle" />
        ) : (
          <Icon name="reasoning" size={15} />
        )}
        <span>
          {admitted ? (admitted.bilateral ? '双助手讨论' : '自动推理') : '推理请求'} · {outcome}
        </span>
        <Icon name="chevron" size={12} />
      </button>
      {admitted && (
        <button type="button" className="reasoning-request-original" onClick={openOriginal}>
          请求原文
        </button>
      )}
    </div>
  );
}
