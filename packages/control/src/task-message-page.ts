import type { UserTaskView } from '../../contracts/src/user-task.js';
import { MAX_AUTHENTICATED_RESPONSE_BYTES } from './pipe-auth.js';

// Leave space for the signed envelope, message array key and updated cursors.
const pageBytes = MAX_AUTHENTICATED_RESPONSE_BYTES - 4096;

/** A page of long summaries can exceed the native pipe limit. Keep complete
 * adjacent rows from the requested edge in the same snapshot. The next read
 * uses the actual public sequence boundary, even across private message gaps. */
export function fitTaskMessagePage(view: UserTaskView | null, before: boolean) {
  if (!view || view.messages.length < 2 || !view.messages.some((m) => m.reasoningSummary))
    return view;
  const { messages: rows, ...rest } = view;
  const reverse = before || view.messagePage.latest;
  let remaining = pageBytes - Buffer.byteLength(JSON.stringify(rest));
  let count = 0;
  for (; count < rows.length; count++) {
    const row = rows[reverse ? rows.length - 1 - count : count];
    remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (remaining < 0 && count) break;
  }
  if (count === rows.length) return view;
  const messages = reverse ? rows.slice(-count) : rows.slice(0, count);
  const { paperSearchTurnIds, ...fields } = rest;
  const turns = paperSearchTurnIds?.filter((id) =>
    messages.some((message) => message.turnId === id && message.kind === 'tool'),
  );
  return {
    ...fields,
    ...(turns?.length && { paperSearchTurnIds: turns }),
    messages,
    messagePage: reverse
      ? {
          ...view.messagePage,
          afterSequence: messages[0]!.sequence - 1,
          hasEarlier: true,
          atStart: false,
        }
      : view.messagePage,
    nextSequence: messages.at(-1)!.sequence,
    hasMore: !reverse || view.hasMore,
  };
}
