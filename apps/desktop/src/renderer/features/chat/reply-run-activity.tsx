import { PathLoader } from '../../design/path-loader.js';
import { WordLoader } from '../../design/word-loader.js';

const labels = {
  waiting: '正在等待首段回复',
  answering: '正在回答',
  working: '正在推进',
  context: '正在整理上下文',
  stopping: '正在收束当前执行',
};

export function ReplyRunActivity({
  phase,
  onOpen,
}: {
  phase: keyof typeof labels;
  onOpen: () => void;
}) {
  return (
    <div className="live-activity">
      {phase === 'waiting' ? (
        <WordLoader label="正在等待" words={['首段回复', '模型响应', '助手回答', '回复正文']} />
      ) : phase !== 'stopping' ? (
        <PathLoader compact shape={phase === 'context' ? 'square' : 'circle'} />
      ) : null}
      <span role="status" className={phase === 'waiting' ? 'sr-only' : undefined}>
        {labels[phase]}
      </span>
      <button className="text-button" type="button" onClick={onOpen}>
        查看活动
      </button>
    </div>
  );
}
