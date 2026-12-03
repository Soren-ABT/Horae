import type { ProviderRequest } from '../../providers/src/types.js';
import { MAX_MODEL_CANDIDATE_BYTES } from '../../providers/src/evidence.js';
import type { ModelStreamObserver } from './model-runner.js';
import { nativeCurrentPacket } from './native-current-packet.js';
import {
  attributionRequest,
  attributionLinePrefix,
  claimsDialogueParticipation,
  noRecordedSeats,
} from './native-dialogue-attribution.js';

/** Start at the next unread line. An ordinary unfinished line is already safe to stream. */
function attributionBoundary(text: string, shown: number) {
  let start = shown;
  if (shown && text[shown - 1] !== '\n') {
    const next = text.indexOf('\n', shown);
    if (next < 0) return { end: text.length, matched: false };
    start = next + 1;
  }
  while (start < text.length) {
    const next = text.indexOf('\n', start);
    const line = text.slice(start, next < 0 ? undefined : next).trimStart();
    const state = attributionLinePrefix(line);
    if (state === 'claimed') return { end: start, matched: true };
    if (next < 0)
      return {
        end: state === 'possible' ? start : text.length,
        matched: false,
      };
    start = next + 1;
  }
  return { end: text.length, matched: false };
}

export function attributionAwarePreview(
  request: ProviderRequest,
  observe: ModelStreamObserver,
): ModelStreamObserver {
  const system = request.native && nativeCurrentPacket(request.native)?.instructions;
  if (!system?.split(/\r?\n/u).includes(noRecordedSeats) || !attributionRequest(request))
    return observe;
  let text = '',
    shown = 0,
    held = false;
  const show = (end: number, sequence: number) => {
    if (end > shown) observe({ type: 'text', delta: text.slice(shown, end) }, sequence);
    shown = end;
  };
  return (event, sequence) => {
    if (event.type !== 'text') {
      if (
        event.type === 'finish' &&
        event.reason === 'complete' &&
        !claimsDialogueParticipation(text)
      )
        show(text.length, sequence);
      observe(event, sequence);
      return;
    }
    // Evidence already excludes responses larger than this; the public desktop prefix is smaller.
    text += event.delta.slice(0, MAX_MODEL_CANDIDATE_BYTES - text.length);
    if (held) return;
    const boundary = attributionBoundary(text, shown);
    held = boundary.matched && claimsDialogueParticipation(text);
    show(boundary.matched && !held ? text.length : boundary.end, sequence);
  };
}
