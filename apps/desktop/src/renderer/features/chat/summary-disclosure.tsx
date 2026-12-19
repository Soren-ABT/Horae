import { useSummaryReader } from './summary-reader-host.js';
import { useId, useRef, useState } from 'react';
import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import { IconButton } from '../../design/primitives.js';
import { SelectableReply } from './selectable-reply.js';
import { SummaryCopy, SummaryLimit } from './summary-reader.js';
import {
  choiceFor,
  rememberChoice,
  summaryPresentation,
  summaryRevision,
  useSummaryMode,
  type SummaryChoice,
} from './summary-mode.js';
import { useSummaryScroll } from './use-summary-scroll.js';
import './summary-disclosure.css';

export interface SummaryProps {
  text: string;
  thinking?: boolean;
  operationId?: string | null | undefined;
  truncated?: boolean | undefined;
}

/** The live preview is transient until the reader interacts. The explicit choice
 * then wins over both the first answer token and the handoff to a saved row. */
export function SummaryDisclosure({
  text,
  thinking = false,
  truncated,
  operationId,
}: SummaryProps) {
  const id = useId();
  const mode = useSummaryMode();
  const revision = summaryRevision();
  const [selected, setSelected] = useState(() => ({
    id: operationId,
    revision,
    choice: choiceFor(operationId),
  }));
  const choice =
    selected.revision === revision && selected.id === operationId
      ? selected.choice
      : choiceFor(operationId);
  const presentation = summaryPresentation(mode, thinking, choice);
  const open = presentation !== 'closed',
    full = presentation === 'full';
  const { active: reading, openReader } = useSummaryReader({
    operationId,
    text,
    thinking,
    truncated,
  });
  const header = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const scroll = useSummaryScroll(body, open && !full, thinking, thinking);
  const pick = (next: SummaryChoice) => {
    rememberChoice(operationId, next);
    setSelected({ id: operationId, revision, choice: next });
  };
  const keep = () => {
    if (thinking && !choice && mode === 'auto' && open) pick('excerpt');
  };
  const restore = () => {
    header.current?.focus({ preventScroll: true });
    header.current?.scrollIntoView({ block: 'nearest' });
  };
  return (
    <div
      className="summary-disclosure"
      data-thinking={thinking || undefined}
      data-open={open || undefined}
      onKeyDown={(event) => {
        if (
          !open ||
          reading ||
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        pick('closed');
        restore();
      }}
    >
      <div className="summary-heading">
        <button
          type="button"
          className="summary-toggle"
          ref={header}
          aria-label={t('思考摘要')}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => {
            if (!open) scroll.following.current = thinking;
            pick(open ? 'closed' : mode === 'full' ? 'full' : 'excerpt');
          }}
        >
          <Icon name="thinking" size={17} running={thinking} />
          <span>{thinking ? t('正在思考') : t('思考摘要')}</span>
          <Icon name="chevron" size={13} />
        </button>
        {!open && truncated && <small>{t('摘要显示不完整')}</small>}
        <div className="summary-actions" onPointerDown={keep}>
          <SummaryCopy text={text} />
          <IconButton
            label={t('打开摘要阅读器')}
            aria-haspopup="dialog"
            onClick={() => {
              keep();
              openReader();
            }}
          >
            <Icon name="maximize" size={15} />
          </IconButton>
        </div>
      </div>
      <div className="summary-body" id={id} hidden={!open}>
        {open && (
          <>
            <div
              className="summary-prose"
              ref={body}
              id={id + '-text'}
              data-bounded={!full}
              data-overflow={scroll.long}
              tabIndex={scroll.long && !full ? 0 : undefined}
              role={scroll.long && !full ? 'region' : undefined}
              aria-label={scroll.long && !full ? t('思考摘要') : undefined}
              onPointerDown={keep}
              onWheel={keep}
              onKeyDown={keep}
            >
              <SelectableReply id={id + '-prose'} text={text} streaming={thinking} />
            </div>
            {truncated && <SummaryLimit />}
            {(scroll.long || (full && choice === 'full')) && (
              <SummaryTail {...{ full, id, scroll, pick, keep, thinking, restore }} />
            )}
          </>
        )}
      </div>
    </div>
  );
}
function SummaryTail({
  full,
  id,
  scroll,
  pick,
  keep,
  thinking,
  restore,
}: {
  full: boolean;
  id: string;
  scroll: ReturnType<typeof useSummaryScroll>;
  pick: (next: SummaryChoice) => void;
  keep: () => void;
  thinking: boolean;
  restore: () => void;
}) {
  return (
    <div className="summary-tail">
      <button
        type="button"
        className="summary-length"
        aria-expanded={full}
        aria-controls={id + '-text'}
        onClick={() => {
          if (full) {
            restore();
            scroll.following.current = false;
          }
          pick(full ? 'excerpt' : 'full');
        }}
      >
        <Icon name={full ? 'fold' : 'unfold'} size={14} />
        {full ? t('收起长摘要') : t('显示完整摘要')}
      </button>
      {!full && scroll.below && thinking && (
        <button
          type="button"
          className="summary-resume"
          onClick={() => {
            keep();
            scroll.resume();
          }}
        >
          <Icon name="arrow-down" size={13} />
          {t('回到摘要末尾')}
        </button>
      )}
    </div>
  );
}
