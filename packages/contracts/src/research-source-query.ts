import { z } from 'zod';
import { IdentifierSchema, ArtifactHashSchema } from './index.js';
import type { ResearchSource } from './research.js';

export const GetUserResearchSourcesInputSchema = z.strictObject({
  taskId: IdentifierSchema,
  query: z.string().trim().max(256).default(''),
  cursor: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  limit: z.number().int().min(1).max(32).default(16),
});
export interface ResearchSourceChoice {
  source: ResearchSource;
  label: string;
  readSpan: { startBytes: number; endBytes: number; totalBytes: number; wholeFile: boolean };
}
export interface UserResearchSourcesPage {
  items: ResearchSourceChoice[];
  /** Exact only after the complete registered-read catalog has been scanned. */
  total: number | null;
  complete: boolean;
  catalogHash: z.infer<typeof ArtifactHashSchema>;
  nextCursor: string | null;
  scannedBytes: number;
  unavailableCount: number;
  unavailable: Array<{ toolRequestId: string; status: string; reason: string }>;
  assurance: 'registered-read-candidates-require-independent-check';
}
