import { z } from 'zod';
export const DocumentBlockTypeSchema = z.enum([
  'HEADING',
  'PARAGRAPH',
  'TABLE',
  'FORMULA',
  'CAPTION',
  'FOOTNOTE',
  'FIGURE',
  'UNKNOWN',
]);
export const NormalizedBoxSchema = z
  .tuple([
    z.number().min(0).max(1),
    z.number().min(0).max(1),
    z.number().min(0).max(1),
    z.number().min(0).max(1),
  ])
  .refine(([x, y, w, h]) => x + w <= 1.000001 && y + h <= 1.000001, 'Box exceeds page');
export const PdfLayoutBlockSchema = z.strictObject({
  id: z.string().min(1).max(160),
  type: DocumentBlockTypeSchema,
  offsetBytes: z.number().int().nonnegative(),
  lengthBytes: z.number().int().positive(),
  bbox: NormalizedBoxSchema,
  order: z.number().int().nonnegative(),
  relatedIds: z.array(z.string().max(160)).max(16),
  requiresVisual: z.boolean(),
});
export const PdfPageLayoutSchema = z.strictObject({
  version: z.literal('geometry-v1'),
  width: z.number().positive(),
  height: z.number().positive(),
  blocks: z.array(PdfLayoutBlockSchema).max(4096),
  diagnostics: z.array(z.string().max(128)).max(16),
});
export type PdfPageLayout = z.infer<typeof PdfPageLayoutSchema>;
export const VisualPageResultSchema = z
  .strictObject({
    status: z.enum(['EXTRACTED', 'BLANK', 'UNRESOLVED']),
    blocks: z
      .array(
        z.strictObject({
          id: z.string().min(1).max(80),
          type: DocumentBlockTypeSchema,
          text: z.string().max(16000),
          bbox: NormalizedBoxSchema,
          relatedIds: z.array(z.string().max(80)).max(16),
          continuationOf: z.string().max(160).nullable(),
          verification: z.enum(['CHECKED_AGAINST_PAGE', 'UNCERTAIN']),
        }),
      )
      .max(128),
    issues: z.array(z.string().min(1).max(1000)).max(32),
  })
  .superRefine((p, c) => {
    const ids = p.blocks.map((b) => b.id);
    if (
      new Set(ids).size !== ids.length ||
      p.blocks.some((b) => b.relatedIds.some((id) => !ids.includes(id)))
    )
      c.addIssue({ code: 'custom', message: 'Block links must refer to this page' });
    if (p.status === 'BLANK' && p.blocks.length)
      c.addIssue({ code: 'custom', message: 'A blank page has no invented blocks' });
    if (p.status === 'EXTRACTED' && (!p.blocks.length || p.blocks.some((b) => !b.text.trim())))
      c.addIssue({ code: 'custom', message: 'Extracted blocks require content' });
    if (p.status === 'UNRESOLVED' && !p.issues.length)
      c.addIssue({ code: 'custom', message: 'An unresolved page requires an issue' });
  });
export type VisualPageResult = z.infer<typeof VisualPageResultSchema>;
