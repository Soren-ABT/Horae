import { memo } from 'react';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Keep distinguishing endings in view when the available width clips a chat title. */
export const ConversationLabel = memo(function ConversationLabel({
  title,
  nativeTooltip = true,
}: {
  title: string;
  nativeTooltip?: boolean;
}) {
  const splitAt = Array.from(graphemes.segment(title)).at(-6)?.index ?? 0;
  return (
    <span className="conversation-label" title={nativeTooltip ? title : undefined}>
      <span className="conversation-label-start">{title.slice(0, splitAt)}</span>
      <span className="conversation-label-tail">{title.slice(splitAt)}</span>
    </span>
  );
});
