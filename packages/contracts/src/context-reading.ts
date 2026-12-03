import { z } from 'zod';
export const ReadingAnalysisSchema = z.strictObject({
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  offsetBytes: z.number().int().nonnegative(),
  lengthBytes: z.number().int().positive().max(65536),
  status: z.enum(['ANALYZED', 'UNRESOLVED', 'NEEDS_VISUAL']),
  note: z.string().trim().min(1).max(2048),
});
export const ReadingAnalysesSchema = z.array(ReadingAnalysisSchema).max(16);
export type ReadingAnalysis = z.infer<typeof ReadingAnalysisSchema>;
export interface DocumentReading {
  id: string;
  taskId: string;
  runId: string;
  scopeId: string | null;
  consumer: string;
  authorizationVersion: number;
  artifactHash: string;
  documentId: string;
  totalBytes: number;
  originalPdfHash: string | null;
  allPagesHaveText: boolean;
  delivered: Array<[number, number]>;
  analyses: Array<ReadingAnalysis & { operationId: string }>;
  deliveredBytes: number;
  coverageComplete: boolean;
  analysisReportedComplete: boolean;
}
