import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { ProjectPathSchema } from './project.js';
import { PdfPageLayoutSchema } from './document-block.js';

const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const PDF_LIMITS = Object.freeze({
  originalBytes: 16 * 1024 * 1024,
  originalTotalBytes: 64 * 1024 * 1024,
  files: 16,
  pages: 512,
  pageTextBytes: 1024 * 1024,
  textBytes: 4 * 1024 * 1024,
  manifestBytes: 2 * 1024 * 1024,
  inputManifestBytes: 64 * 1024,
});
export const PDF_TEXT_SEPARATOR = '\n\f\n';
export const PDF_TEXT_NORMALIZATION = 'pdfjs-items-lf-v1' as const;
export const PDF_KNOWLEDGE_EXTRACTOR = 'pdfjs-dist-6.4.299/pdf-text-v1' as const;
export const PdfExtractorSchema = z.strictObject({
  id: z.literal('pdfjs-dist'),
  version: z.literal('6.4.299'),
  profile: z.literal('pdf-text-v1'),
  profileHash: Hash,
  resourceHash: Hash,
  normalization: z.literal(PDF_TEXT_NORMALIZATION),
});
export const PdfPageStatusSchema = z.enum([
  'EXTRACTED',
  'NO_TEXT',
  'FAILED',
  'NOT_ATTEMPTED',
  'LIMIT_EXCEEDED',
]);
/** Additional provenance for text derived from a raster rather than a PDF text layer. */
export const PdfOcrSourceSchema = z.strictObject({
  id: z.literal('windows-winrt-ocr'),
  version: z.literal('winrt-ocr-v1'),
  osRelease: z.string().min(1).max(64),
  adapterHash: Hash,
  language: z.string().min(1).max(64),
  confidence: z.null(),
  renderProfileHash: Hash,
  imageArtifactHash: Hash,
});
const Diagnostics = z.array(z.string().min(1).max(256)).max(16);
const ValidText = z
  .string()
  .refine(
    (text) => !text.includes('\0') && !/\p{Surrogate}/u.test(text) && !text.includes('\r'),
    'PDF text must use normalized LF and contain no NUL or isolated surrogate',
  );
export const ParsedPdfPageSchema = z
  .strictObject({
    layout: PdfPageLayoutSchema.optional(),
    pageIndex: z
      .number()
      .int()
      .min(0)
      .max(PDF_LIMITS.pages - 1),
    status: PdfPageStatusSchema,
    text: ValidText.refine(
      (text) => new TextEncoder().encode(text).length <= PDF_LIMITS.pageTextBytes,
    ),
    diagnostics: Diagnostics,
    recognition: PdfOcrSourceSchema.optional(),
    pageLabel: z.string().max(128).optional(),
  })
  .superRefine((page, context) => {
    if (page.status === 'EXTRACTED' ? !page.text.trim() : page.text !== '')
      context.addIssue({ code: 'custom', message: 'Only EXTRACTED pages have nonempty text' });
    if (page.recognition && (page.status !== 'EXTRACTED' || !page.layout))
      context.addIssue({ code: 'custom', message: 'OCR text requires positional layout' });
  });
export const ParsedPdfDocumentSchema = z
  .strictObject({
    version: z.literal(1),
    originalHash: Hash,
    originalSize: Count.min(1).max(PDF_LIMITS.originalBytes),
    extractor: PdfExtractorSchema,
    pageCount: z.number().int().min(1).max(PDF_LIMITS.pages),
    pages: z.array(ParsedPdfPageSchema).min(1).max(PDF_LIMITS.pages),
    diagnostics: Diagnostics,
  })
  .superRefine((document, context) => {
    if (
      document.pages.length !== document.pageCount ||
      document.pages.some((page, index) => page.pageIndex !== index)
    )
      context.addIssue({
        code: 'custom',
        message: 'Every physical PDF page must occur once in order',
      });
    const extracted = document.pages.filter((page) => page.status === 'EXTRACTED');
    const bytes =
      extracted.reduce((sum, page) => sum + new TextEncoder().encode(page.text).length, 0) +
      Math.max(0, extracted.length - 1) * new TextEncoder().encode(PDF_TEXT_SEPARATOR).length;
    if (bytes > PDF_LIMITS.textBytes)
      context.addIssue({ code: 'custom', message: 'PDF aggregate text exceeds its 4 MiB limit' });
  });
export type ParsedPdfDocument = z.infer<typeof ParsedPdfDocumentSchema>;
export const PdfCoverageSchema = z.strictObject({
  extractedPages: Count.max(PDF_LIMITS.pages),
  noTextPages: Count.max(PDF_LIMITS.pages),
  failedPages: Count.max(PDF_LIMITS.pages),
  notAttemptedPages: Count.max(PDF_LIMITS.pages),
  limitExceededPages: Count.max(PDF_LIMITS.pages),
  complete: z.boolean(),
});
export type PdfCoverage = z.infer<typeof PdfCoverageSchema>;
export function computePdfCoverage(
  pages: ReadonlyArray<{ status: z.infer<typeof PdfPageStatusSchema> }>,
): PdfCoverage {
  const count = (status: z.infer<typeof PdfPageStatusSchema>) =>
    pages.filter((page) => page.status === status).length;
  return {
    extractedPages: count('EXTRACTED'),
    noTextPages: count('NO_TEXT'),
    failedPages: count('FAILED'),
    notAttemptedPages: count('NOT_ATTEMPTED'),
    limitExceededPages: count('LIMIT_EXCEEDED'),
    complete: pages.length > 0 && pages.every((page) => page.status === 'EXTRACTED'),
  };
}
export const PdfExtractionPageSchema = z
  .strictObject({
    layoutHash: Hash.optional(),
    pageIndex: z
      .number()
      .int()
      .min(0)
      .max(PDF_LIMITS.pages - 1),
    status: PdfPageStatusSchema,
    textArtifactHash: Hash.nullable(),
    textBytes: Count.max(PDF_LIMITS.pageTextBytes),
    startBytes: Count.max(PDF_LIMITS.textBytes),
    endBytes: Count.max(PDF_LIMITS.textBytes),
    diagnostics: Diagnostics,
    recognition: PdfOcrSourceSchema.optional(),
    pageLabel: z.string().max(128).optional(),
  })
  .superRefine((page, context) => {
    if (
      page.endBytes - page.startBytes !== page.textBytes ||
      (page.status === 'EXTRACTED'
        ? !page.textArtifactHash || page.textBytes === 0
        : page.textArtifactHash !== null || page.textBytes !== 0)
    )
      context.addIssue({ code: 'custom', message: 'Page text identity and byte range disagree' });
    if (page.recognition && (page.status !== 'EXTRACTED' || !page.layoutHash))
      context.addIssue({ code: 'custom', message: 'OCR text requires a frozen positional layout' });
  });
export const PdfExtractionManifestSchema = z
  .strictObject({
    version: z.literal(1),
    kind: z.literal('pdf-extraction'),
    originalHash: Hash,
    originalSize: Count.min(1).max(PDF_LIMITS.originalBytes),
    extractor: PdfExtractorSchema,
    pageCount: z.number().int().min(1).max(PDF_LIMITS.pages),
    pages: z.array(PdfExtractionPageSchema).min(1).max(PDF_LIMITS.pages),
    aggregateHash: Hash,
    aggregateBytes: Count.max(PDF_LIMITS.textBytes),
    separator: z.literal(PDF_TEXT_SEPARATOR),
    coverage: PdfCoverageSchema,
    diagnostics: Diagnostics,
  })
  .superRefine((manifest, context) => {
    let cursor = 0,
      extracted = 0;
    for (const [index, page] of manifest.pages.entries()) {
      if (page.status === 'EXTRACTED' && extracted++ > 0) cursor += PDF_TEXT_SEPARATOR.length;
      if (page.pageIndex !== index || page.startBytes !== cursor)
        context.addIssue({ code: 'custom', message: 'PDF page order or separator range differs' });
      cursor = page.endBytes;
    }
    if (
      manifest.pages.length !== manifest.pageCount ||
      cursor !== manifest.aggregateBytes ||
      JSON.stringify(computePdfCoverage(manifest.pages)) !== JSON.stringify(manifest.coverage)
    )
      context.addIssue({
        code: 'custom',
        message: 'PDF page coverage or aggregate length differs',
      });
  });
export type PdfExtractionManifest = z.infer<typeof PdfExtractionManifestSchema>;
export const PdfOriginSchema = z
  .strictObject({
    originalHash: Hash,
    originalSize: Count.min(1).max(PDF_LIMITS.originalBytes),
    extractionHash: Hash,
    pageCount: z.number().int().min(1).max(PDF_LIMITS.pages),
    coverage: PdfCoverageSchema,
  })
  .superRefine((origin, context) => {
    const c = origin.coverage;
    if (
      c.extractedPages +
        c.noTextPages +
        c.failedPages +
        c.notAttemptedPages +
        c.limitExceededPages !==
        origin.pageCount ||
      c.complete !== (c.extractedPages === origin.pageCount)
    )
      context.addIssue({
        code: 'custom',
        message: 'PDF origin coverage differs from its physical page count',
      });
  });
export type PdfOrigin = z.infer<typeof PdfOriginSchema>;
export const PdfTextSpanSchema = z
  .strictObject({
    pageIndex: z
      .number()
      .int()
      .min(0)
      .max(PDF_LIMITS.pages - 1),
    pageTextHash: Hash,
    startBytes: Count.max(PDF_LIMITS.textBytes),
    endBytes: Count.max(PDF_LIMITS.textBytes),
    pageStartBytes: Count.max(PDF_LIMITS.pageTextBytes),
    pageEndBytes: Count.max(PDF_LIMITS.pageTextBytes),
    recognition: PdfOcrSourceSchema.optional(),
    layoutHash: Hash.optional(),
  })
  .refine(
    (span) =>
      span.endBytes > span.startBytes &&
      span.pageEndBytes - span.pageStartBytes === span.endBytes - span.startBytes,
  );
export const PdfTextProvenanceShape = {
  origin: PdfOriginSchema,
  pdfSpans: z.array(PdfTextSpanSchema).max(PDF_LIMITS.pages),
  includesSyntheticSeparator: z.boolean(),
};
export const PdfTextProvenanceSchema = z.strictObject(PdfTextProvenanceShape);
export type PdfTextProvenance = z.infer<typeof PdfTextProvenanceSchema>;
export const PdfInputManifestSchema = z
  .strictObject({
    version: z.literal(1),
    kind: z.literal('pdf-input-manifest'),
    files: z
      .array(
        z.strictObject({
          path: ProjectPathSchema.refine((path) => /\.pdf$/i.test(path)),
          originalHash: Hash,
          originalSize: Count.min(1).max(PDF_LIMITS.originalBytes),
        }),
      )
      .min(1)
      .max(PDF_LIMITS.files),
    totalBytes: Count.max(PDF_LIMITS.originalTotalBytes),
  })
  .superRefine((manifest, context) => {
    if (
      manifest.files.reduce((sum, file) => sum + file.originalSize, 0) !== manifest.totalBytes ||
      new Set(manifest.files.map((file) => file.path.toLowerCase())).size !==
        manifest.files.length ||
      manifest.files.some(
        (file, index) => index > 0 && manifest.files[index - 1]!.path >= file.path,
      )
    )
      context.addIssue({
        code: 'custom',
        message: 'PDF input files must be unique, sorted and within the total byte bound',
      });
  });
