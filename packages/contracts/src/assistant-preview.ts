import { z } from 'zod';
import { IdentifierSchema } from './index.js';
import type { UserTurnRecord } from './user-task-records.js';

export const ASSISTANT_PREVIEW_MAX_BYTES = 16_384;

/** Parent report turns publish their answer after settlement checks its source and receipt. */
export function allowsAssistantPreview(turn: UserTurnRecord): boolean {
  return !(
    turn.reasoning ||
    turn.reasoningAdvisory ||
    turn.collaboration ||
    turn.duringDialogue ||
    turn.dialogueReportWorkUnitId ||
    turn.legacyDialogueReportWorkUnitId
  );
}

export const ReadAssistantPreviewSchema = z.strictObject({
  taskId: IdentifierSchema,
  runId: IdentifierSchema,
  operationId: IdentifierSchema.optional(),
  afterSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
});
export type ReadAssistantPreview = z.input<typeof ReadAssistantPreviewSchema>;

/** An in-flight projection. Only settled messages are part of the transcript. */
export interface AssistantPreviewPage {
  operationId: string;
  nextSequence: number;
  text: string;
  reset: boolean;
  truncated: boolean;
}
