import { z } from 'zod';

/** Milliseconds since Unix epoch on the host that ran the model. */
const timestamp = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ModelStreamTimingSchema = z.strictObject({
  requestStartedAt: timestamp,
  providerFirstEventAt: timestamp.nullable(),
  firstEffectiveOutputAt: timestamp.nullable(),
  firstAnswerTextAt: timestamp.nullable(),
});
export type ModelStreamTiming = z.infer<typeof ModelStreamTimingSchema>;

export const ModelStreamTimingRecordSchema = z.strictObject({
  type: z.literal('model-timing'),
  version: z.literal(1),
  timing: ModelStreamTimingSchema,
});

export interface SessionInteractionTiming extends Omit<ModelStreamTiming, 'requestStartedAt'> {
  acceptedAt: number | null;
  runAuthorizedAt: number | null;
  firstTurnAdmittedAt: number | null;
  requestStartedAt: number | null;
}

/** A leading JSON object, array or fenced block stays on the settled-message path. */
export function startsStructuredOutput(text: string): boolean {
  return /^[{[\x60~]/u.test(text.trimStart());
}
