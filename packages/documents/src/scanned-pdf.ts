import {
  ParsedPdfDocumentSchema,
  PDF_LIMITS,
  PDF_TEXT_SEPARATOR,
  type ParsedPdfDocument,
} from '../../contracts/src/pdf.js';
import type { PdfPageLayout } from '../../contracts/src/document-block.js';
import type { DocumentProcessIdentity } from '../../host/src/index.js';
import {
  extractFrozenPdf,
  renderFrozenPdfPage,
  PdfProcessError,
  type PdfBrokerOptions,
} from './broker.js';
import { recognizePdfJpeg, WINRT_OCR_PROFILE, type OcrResult } from './winrt-ocr.js';

type Page = ParsedPdfDocument['pages'][number];
type Options = Omit<PdfBrokerOptions, 'onGuarded'> & {
  onGuarded?: (
    identity: DocumentProcessIdentity,
    previousExitedIdentity: DocumentProcessIdentity | undefined,
  ) => Promise<void>;
};
const MAX_SCAN_PAGES = 8;
const imageHeader = 'data:image/jpeg;base64,';
const separatorBytes = Buffer.byteLength(PDF_TEXT_SEPARATOR);

function attachDiagnostic(page: Page, message: string) {
  page.diagnostics = [...page.diagnostics.slice(0, 15), message];
}

function readingOrder(pageIndex: number, image: Extract<OcrResult, { kind: 'recognized' }>) {
  const { width, height } = image;
  const layout: PdfPageLayout = {
    version: 'geometry-v1',
    width,
    height,
    blocks: [],
    diagnostics: ['OCR_REQUIRES_VISUAL_CHECK'],
  };
  const parts: string[] = [];
  let offsetBytes = 0;
  for (const line of image.lines) {
    const [x0, y0, x1, y1] = line.bounds;
    const x = Math.max(0, x0) / width;
    const y = Math.max(0, y0) / height;
    const w = Math.min(width, x1) / width - x;
    const h = Math.min(height, y1) / height - y;
    const text = line.text.replace(/[\u0000\r\n]/g, ' ').trim();
    if (!text || w <= 0 || h <= 0) continue;
    const lengthBytes = Buffer.byteLength(text);
    const order = parts.length;
    layout.blocks.push({
      id: `ocr-page-${pageIndex}-line-${order}`,
      type: 'UNKNOWN',
      offsetBytes,
      lengthBytes,
      bbox: [x, y, w, h],
      order,
      relatedIds: [],
      requiresVisual: true,
    });
    parts.push(text);
    offsetBytes += lengthBytes + 1;
  }
  return { text: parts.join('\n'), layout };
}

/**
 * Composes the existing frozen PDF adapter with an optional OCR stage.
 * Each binding is published only after the previously guarded process exited.
 */
export async function extractFrozenPdfWithOcr(
  dataDir: string,
  originalHash: string,
  originalSize: number,
  options: Options = {},
): Promise<ParsedPdfDocument> {
  let previous: DocumentProcessIdentity | undefined;
  const broker: PdfBrokerOptions = {
    ...options,
    onGuarded: async (identity) => {
      await options.onGuarded?.(identity, previous);
      previous = identity;
    },
  };
  const parsed = await extractFrozenPdf(dataDir, originalHash, originalSize, broker);
  const textPages = parsed.pages.filter((page) => page.status === 'EXTRACTED');
  let hasText = textPages.length > 0;
  let totalBytes =
    textPages.reduce((sum, page) => sum + Buffer.byteLength(page.text), 0) +
    Math.max(0, textPages.length - 1) * separatorBytes;
  let attempted = 0;
  let unavailable = false;
  for (const page of parsed.pages) {
    if (page.status !== 'NO_TEXT') continue;
    options.signal?.throwIfAborted();
    if (unavailable) {
      attachDiagnostic(page, 'OCR_LANGUAGE_UNAVAILABLE');
      continue;
    }
    if (attempted >= MAX_SCAN_PAGES) {
      attachDiagnostic(page, 'OCR_PAGE_LIMIT');
      continue;
    }
    attempted += 1;
    const rendered = await renderFrozenPdfPage(
      dataDir,
      originalHash,
      originalSize,
      page.pageIndex,
      broker,
    ).catch((error: unknown) => {
      options.signal?.throwIfAborted();
      if (
        error instanceof PdfProcessError &&
        ['PDF_PROCESS_FAILED', 'PDF_PROCESS_TIMEOUT', 'PDF_IMAGE_INVALID'].includes(error.code)
      )
        return null;
      throw error;
    });
    if (!rendered) {
      attachDiagnostic(page, 'OCR_RENDER_FAILED');
      continue;
    }
    const bytes = Buffer.from(rendered.image.dataUrl.slice(imageHeader.length), 'base64');
    const result = await recognizePdfJpeg(bytes, broker);
    if (result.kind !== 'recognized') {
      unavailable = result.kind === 'unavailable';
      attachDiagnostic(
        page,
        unavailable
          ? 'OCR_LANGUAGE_UNAVAILABLE'
          : result.kind === 'limited'
            ? 'OCR_LINE_LIMIT'
            : 'OCR_RECOGNITION_FAILED',
      );
      continue;
    }
    if (result.width !== rendered.image.width || result.height !== rendered.image.height) {
      attachDiagnostic(page, 'OCR_IMAGE_SIZE_MISMATCH');
      continue;
    }
    const { text, layout } = readingOrder(page.pageIndex, result);
    const size = Buffer.byteLength(text);
    const addition = size + (hasText ? separatorBytes : 0);
    if (!size || size > PDF_LIMITS.pageTextBytes || totalBytes + addition > PDF_LIMITS.textBytes) {
      attachDiagnostic(page, size ? 'OCR_TEXT_LIMIT' : 'OCR_NO_TEXT_RECOGNIZED');
      continue;
    }
    page.status = 'EXTRACTED';
    page.text = text;
    page.layout = layout;
    page.recognition = {
      ...WINRT_OCR_PROFILE,
      language: result.language,
      confidence: null,
      imageArtifactHash: rendered.image.artifactHash,
      renderProfileHash: rendered.renderProfileHash,
    };
    attachDiagnostic(page, 'OCR_REQUIRES_VISUAL_CHECK');
    totalBytes += addition;
    hasText = true;
  }
  return ParsedPdfDocumentSchema.parse(parsed);
}
