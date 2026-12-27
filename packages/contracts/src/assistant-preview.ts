import { z } from 'zod';
import { IdentifierSchema } from './index.js';
import type { UserTurnRecord } from './user-task-records.js';

export const ASSISTANT_PREVIEW_MAX_BYTES = 65_536;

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
  /** A foreground reader can wait for this run to advance, independently of other readers. */
  waitMs: z.number().int().min(0).max(8_000).optional(),
  readerId: z.string().uuid().optional(),
  includeReasoningSummary: z.literal(true).optional(),
  /** Only echo a sequence advertised by this operation. Omit for a full snapshot. */
  afterReasoningSummarySequence: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  release: z.literal(true).optional(),
});
export type ReadAssistantPreview = z.input<typeof ReadAssistantPreviewSchema>;

/** An in-flight projection. Only settled messages are part of the transcript. */
export interface AssistantPreviewPage {
  operationId: string;
  /** Exclusive start of this page. Older daemons omit it. */
  fromSequence?: number;
  nextSequence: number;
  text: string;
  reset: boolean;
  truncated: boolean;
  /** Proposed calls still being assembled by the model, before admission or execution. */
  preparingTools?: number;
  /** Confirmed pre-generation rate limit. Times are Unix milliseconds. */
  rateLimitWait?: { attempt: number; retryAt: number; reason?: 'overload' };
  /** Opt-in desktop snapshot, separate from the public answer delta. */
  reasoningSummary?: string;
  reasoningSummaryTruncated?: true;
  /** New desktop clients negotiate suffixes using the last published summary version.
   * A client without this cursor continues to receive complete snapshots. */
  reasoningSummarySequence?: number;
  reasoningSummaryPatch?: { fromSequence: number; text: string };
}

export function assistantPreviewAdvanced(
  page: AssistantPreviewPage,
  cursor?: Pick<AssistantPreviewPage, 'operationId' | 'nextSequence'>,
) {
  return (
    page.reset ||
    !cursor ||
    page.operationId !== cursor.operationId ||
    page.nextSequence > cursor.nextSequence
  );
}

export function clearsAssistantPreview(page: AssistantPreviewPage) {
  return (
    page.reset &&
    !page.text &&
    !page.preparingTools &&
    !page.rateLimitWait &&
    !page.reasoningSummary
  );
}
