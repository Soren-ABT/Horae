import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import {
  DirectedDialogueVersion,
  type BilateralDialogueMarker,
  type DialogueReadState,
} from '../../contracts/src/reasoning-dialogue.js';
import { closeUnreadStage, directedPacket, visibleDirectedReceipts } from './directed-dialogue.js';
import {
  recordStageNote,
  validateStageRead,
  type StageWindow,
} from './directed-dialogue-stage-window.js';
import { validateSupplementRead } from './directed-dialogue-supplements.js';
import { visibleReadingOffset, type ReadingPacket } from './directed-dialogue-readings.js';

const invalid = (reason: string): never => {
  throw new HoraeError('REASONING_DIALOGUE_INVALID', reason);
};

export function registerDiscussionRead(
  unit: ReasoningWorkUnit,
  marker: BilateralDialogueMarker,
  request: NonNullable<DialogueReadState['discussion']>,
  packet: (StageWindow & ReadingPacket) | undefined,
  turnId: string,
  readingLimit: () => 'CALL_ALLOWANCE' | 'BUDGET' | undefined,
) {
  const state = unit.dialogue!;
  if (marker.routing && request.kind !== 'claims' && request.kind !== 'supplement')
    invalid('Routing uses the public claims index and user supplements');
  switch (request.kind) {
    case 'supplement':
    case 'stage_offer':
    case 'stage_reservations': {
      if (request.kind === 'supplement') validateSupplementRead(unit, request);
      else {
        if (marker.version !== DirectedDialogueVersion)
          invalid('This discussion predates stage handoffs');
        validateStageRead(directedPacket(state, marker.seat), request);
        recordStageNote(state, marker.seat, request, packet ?? {});
      }
      const limit = readingLimit();
      if (limit) {
        if (
          request.kind === 'supplement' &&
          (marker.routing ||
            !state.rounds.some(
              (r) => r.phase === 'RESPOND' && r.replies.A?.answer.stage?.kind === 'PROPOSE',
            ))
        ) {
          state.outcome = {
            kind: 'STOPPED',
            reason: 'REASONING_UNREAD_USER_SUPPLEMENT_' + limit,
            missingInput: '用户补充 ' + request.id + ' 在本次阅读授权内未能核对完毕。',
          };
        } else {
          unit.dialogue = closeUnreadStage(state, unit.question, turnId, limit);
        }
        return;
      }
      break;
    }
    case 'readings':
      if (
        marker.version !== DirectedDialogueVersion ||
        !visibleReadingOffset(packet, request.offset)
      )
        invalid('Select an offset in the reading index delivered to this seat');
      break;
    case 'timeline':
      if (
        marker.version !== DirectedDialogueVersion ||
        request.offset >= visibleDirectedReceipts(state, marker.seat).length
      )
        invalid('Select a page of already published speeches');
      break;
    case 'speech': {
      const receipt = visibleDirectedReceipts(state, marker.seat).find(
        (r) => r.turnId === request.turnId,
      );
      if (!receipt) return invalid('Only published discussion contributions can be recalled');
      if (request.view === 'message' && marker.version !== DirectedDialogueVersion)
        invalid('This discussion predates message-only reads');
      const original =
        request.view === 'message'
          ? receipt.answer.proposal.message
          : canonicalJson(receipt.answer);
      if (
        marker.version === DirectedDialogueVersion &&
        request.offset >= Array.from(original).length
      )
        invalid('Read an existing offset in the published speech');
      break;
    }
  }
  const reads = (state.reads ??= {});
  const local = (reads[marker.seat] ??= { requests: 0, sourceIds: [], pages: [] });
  local.discussion = request;
  local.requests++;
}
