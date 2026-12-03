import { z } from 'zod';
import { ParsedPdfDocumentSchema, PDF_LIMITS } from '../../contracts/src/pdf.js';
export const PdfProcessRequestSchema = z
  .strictObject({
    version: z.literal(1),
    mode: z.enum(['extract', 'render']),
    originalHash: z.string().regex(/^[a-f0-9]{64}$/),
    originalSize: z.number().int().min(1).max(PDF_LIMITS.originalBytes),
    profileHash: z.string().regex(/^[a-f0-9]{64}$/),
    resourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    pageIndex: z
      .number()
      .int()
      .min(0)
      .max(PDF_LIMITS.pages - 1)
      .optional(),
  })
  .superRefine((request, context) => {
    if ((request.mode === 'render') !== (request.pageIndex !== undefined))
      context.addIssue({
        code: 'custom',
        message: 'Only rendering requires an exact physical page index',
      });
  });
export type PdfProcessRequest = z.infer<typeof PdfProcessRequestSchema>;
export const PdfProcessResponseSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('extracted'), parsed: ParsedPdfDocumentSchema }),
  z.strictObject({
    kind: z.literal('rendered'),
    originalHash: z.string().regex(/^[a-f0-9]{64}$/),
    profileHash: z.string().regex(/^[a-f0-9]{64}$/),
    pageIndex: z.number().int().min(0).max(511),
    pageCount: z.number().int().min(1).max(512),
    width: z.number().int().min(1).max(2000),
    height: z.number().int().min(1).max(2000),
    jpeg: z.string().max(1400000),
    diagnostics: z.array(z.string().max(256)).max(16),
  }),
  z.strictObject({
    kind: z.literal('error'),
    code: z.string().min(1).max(80),
    message: z.string().min(1).max(512),
  }),
]);
export type PdfProcessResponse = z.infer<typeof PdfProcessResponseSchema>;
