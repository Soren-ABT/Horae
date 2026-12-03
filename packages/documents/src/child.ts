import { readFileSync } from 'node:fs';
import { pageLayout, type LayoutItem } from './layout.js';
import {
  ParsedPdfDocumentSchema,
  PDF_LIMITS,
  PDF_TEXT_NORMALIZATION,
  type ParsedPdfDocument,
} from '../../contracts/src/pdf.js';
import {
  PdfProcessRequestSchema,
  PdfProcessResponseSchema,
  type PdfProcessRequest,
  type PdfProcessResponse,
} from './protocol.js';
import { getPdfProcessProfile, PDF_PROCESS_LIMITS as Limits, sha } from './profile.js';

const profile = getPdfProcessProfile();
let resourceErrors: string[] = [];
/** No URL fetcher or arbitrary filename is reachable from a document. */
class FixedBinaryDataFactory {
  async fetch(input: { kind: string; filename: string }): Promise<Uint8Array> {
    const entry = profile.resources.find(
      (item) => item.kind === input.kind && item.name === input.filename,
    );
    if (!entry) {
      resourceErrors.push('UNAVAILABLE_FIXED_PDF_RESOURCE');
      throw new Error('UNAVAILABLE_FIXED_PDF_RESOURCE');
    }
    try {
      const bytes = readFileSync(entry.path);
      if (bytes.length !== entry.size || sha(bytes) !== entry.hash)
        throw new Error('PDF_RESOURCE_CHANGED');
      return Uint8Array.from(bytes);
    } catch {
      resourceErrors.push('UNREADABLE_FIXED_PDF_RESOURCE');
      throw new Error('UNREADABLE_FIXED_PDF_RESOURCE');
    }
  }
}
async function processPdf(request: PdfProcessRequest, bytes: Buffer): Promise<PdfProcessResponse> {
  const expected = request.mode === 'extract' ? profile.profileHash : profile.renderProfileHash;
  if (request.profileHash !== expected || request.resourceHash !== profile.resourceHash)
    throw new Error('PDF_PROCESS_PROFILE_CHANGED');
  if (bytes.length !== request.originalSize || sha(bytes) !== request.originalHash)
    throw new Error('PDF_PROCESS_INPUT_CHANGED');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = pdfjs.getDocument({
    data: Uint8Array.from(bytes),
    verbosity: 0,
    stopAtErrors: true,
    useWorkerFetch: false,
    useSystemFonts: false,
    disableFontFace: true,
    enableXfa: false,
    useWasm: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    fontExtraProperties: false,
    maxImageSize: Limits.pixels,
    canvasMaxAreaInBytes: Limits.pixels * 4,
    cMapUrl: 'fixed-cmap/',
    standardFontDataUrl: 'fixed-font/',
    BinaryDataFactory: FixedBinaryDataFactory,
  });
  try {
    const document = await loading.promise;
    if (document.numPages < 1 || document.numPages > PDF_LIMITS.pages)
      throw new Error('PDF_PAGE_LIMIT');
    if (request.mode === 'render') {
      if (request.pageIndex === undefined || request.pageIndex >= document.numPages)
        throw new Error('PDF_PAGE_NOT_FOUND');
      resourceErrors = [];
      const page = await document.getPage(request.pageIndex + 1),
        originalViewport = page.getViewport({ scale: 1 });
      if (
        !Number.isFinite(originalViewport.width) ||
        !Number.isFinite(originalViewport.height) ||
        originalViewport.width <= 0 ||
        originalViewport.height <= 0
      )
        throw new Error('PDF_PAGE_GEOMETRY');
      const scale = Math.min(
        1.5,
        Limits.dimension / Math.max(originalViewport.width, originalViewport.height),
        Math.sqrt(Limits.pixels / (originalViewport.width * originalViewport.height)),
      );
      const viewport = page.getViewport({ scale }),
        width = Math.max(1, Math.floor(viewport.width)),
        height = Math.max(1, Math.floor(viewport.height));
      if (
        !Number.isFinite(scale) ||
        scale <= 0 ||
        !Number.isFinite(viewport.width) ||
        !Number.isFinite(viewport.height) ||
        viewport.width <= 0 ||
        viewport.height <= 0
      )
        throw new Error('PDF_PAGE_GEOMETRY');
      if (width * height > Limits.pixels || width > Limits.dimension || height > Limits.dimension)
        throw new Error('PDF_RENDER_PIXEL_LIMIT');
      const factory = document.canvasFactory as {
        create(
          width: number,
          height: number,
        ): {
          canvas: {
            width: number;
            height: number;
            toBuffer(type: 'image/jpeg', quality: number): Buffer;
          };
          context: unknown;
        };
        destroy(value: unknown): void;
      };
      const target = factory.create(width, height);
      try {
        await page.render({
          canvas: target.canvas as unknown as HTMLCanvasElement,
          canvasContext: target.context as CanvasRenderingContext2D,
          viewport,
          annotationMode: pdfjs.AnnotationMode.DISABLE,
          background: 'rgb(255,255,255)',
        }).promise;
        if (resourceErrors.length) throw new Error('PDF_RENDER_RESOURCE_UNAVAILABLE');
        let jpeg: Buffer | undefined;
        for (const quality of [85, 70, 50]) {
          const encoded = target.canvas.toBuffer('image/jpeg', quality);
          if (encoded.length <= Limits.jpegBytes) {
            jpeg = encoded;
            break;
          }
        }
        if (!jpeg) throw new Error('PDF_RENDER_OUTPUT_LIMIT');
        return {
          kind: 'rendered',
          originalHash: request.originalHash,
          profileHash: expected,
          pageIndex: request.pageIndex,
          pageCount: document.numPages,
          width,
          height,
          jpeg: jpeg.toString('base64'),
          diagnostics: [],
        };
      } finally {
        factory.destroy(target);
        page.cleanup();
      }
    }
    let labels: Array<string | null> | null = null;
    try {
      labels = await document.getPageLabels();
    } catch {
      /* Labels are descriptive only. */
    }
    const pages: ParsedPdfDocument['pages'] = [];
    let aggregateBytes = 0,
      extractedCount = 0,
      limited = false;
    for (let pageIndex = 0; pageIndex < document.numPages; pageIndex++) {
      const rawLabel = labels?.[pageIndex],
        pageLabel =
          typeof rawLabel === 'string' &&
          rawLabel.length <= 128 &&
          !/[\x00-\x1f\x7f\p{Surrogate}]/u.test(rawLabel)
            ? rawLabel
            : undefined;
      const base = {
        pageIndex,
        ...(pageLabel === undefined ? {} : { pageLabel }),
        text: '',
        diagnostics: [] as string[],
      };
      if (limited) {
        pages.push({ ...base, status: 'NOT_ATTEMPTED', diagnostics: ['AGGREGATE_TEXT_LIMIT'] });
        continue;
      }
      resourceErrors = [];
      let page: Awaited<ReturnType<typeof document.getPage>> | undefined;
      try {
        page = await document.getPage(pageIndex + 1);
        const reader = page.streamTextContent({ disableNormalization: true }).getReader();
        const parts: string[] = [];
        const geometry: LayoutItem[] = [];
        let pageBytes = 0,
          items = 0;
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            for (const item of next.value.items) {
              if (!('str' in item)) continue;
              if (++items > 200000) throw new Error('PDF_PAGE_TEXT_LIMIT');
              const text = (item.str + (item.hasEOL ? '\n' : '')).replace(/\r\n?/g, '\n');
              if (text.includes('\0') || /\p{Surrogate}/u.test(text))
                throw new Error('PDF_INVALID_TEXT');
              geometry.push({
                text,
                offsetBytes: pageBytes,
                x: item.transform[4] ?? 0,
                y: item.transform[5] ?? 0,
                width: item.width,
                height: item.height,
              });
              pageBytes += Buffer.byteLength(text, 'utf8');
              if (pageBytes > PDF_LIMITS.pageTextBytes) throw new Error('PDF_PAGE_TEXT_LIMIT');
              parts.push(text);
            }
          }
        } catch (error) {
          await reader.cancel().catch(() => {});
          throw error;
        }
        if (resourceErrors.length) throw new Error('PDF_TEXT_RESOURCE_UNAVAILABLE');
        const text = parts.join('');
        if (!text.trim()) {
          pages.push({ ...base, status: 'NO_TEXT', diagnostics: ['NO_EXTRACTABLE_TEXT_LAYER'] });
          continue;
        }
        const nextTotal = aggregateBytes + pageBytes + (extractedCount ? 3 : 0);
        if (nextTotal > PDF_LIMITS.textBytes) {
          pages.push({ ...base, status: 'LIMIT_EXCEEDED', diagnostics: ['AGGREGATE_TEXT_LIMIT'] });
          limited = true;
          continue;
        }
        aggregateBytes = nextTotal;
        extractedCount++;
        const viewport = page.getViewport({ scale: 1 });
        pages.push({
          ...base,
          status: 'EXTRACTED',
          text,
          layout: pageLayout(
            geometry.map((item) => {
              const [x1, y1] = viewport.convertToViewportPoint(item.x, item.y);
              const [x2, y2] = viewport.convertToViewportPoint(
                item.x + item.width,
                item.y + item.height,
              );
              return {
                ...item,
                x: Math.min(x1!, x2!),
                y: viewport.height - Math.max(y1!, y2!),
                width: Math.abs(x2! - x1!),
                height: Math.abs(y2! - y1!),
              };
            }),
            viewport.width,
            viewport.height,
            request.originalHash,
            pageIndex,
          ),
        });
      } catch (error) {
        const code =
          error instanceof Error && error.message === 'PDF_PAGE_TEXT_LIMIT'
            ? 'PAGE_TEXT_LIMIT'
            : error instanceof Error && error.message === 'PDF_TEXT_RESOURCE_UNAVAILABLE'
              ? 'FIXED_RESOURCE_UNAVAILABLE'
              : 'PAGE_TEXT_FAILED';
        pages.push({
          ...base,
          status: code === 'PAGE_TEXT_LIMIT' ? 'LIMIT_EXCEEDED' : 'FAILED',
          diagnostics: [code],
        });
      } finally {
        page?.cleanup();
      }
    }
    return {
      kind: 'extracted',
      parsed: ParsedPdfDocumentSchema.parse({
        version: 1,
        originalHash: request.originalHash,
        originalSize: request.originalSize,
        extractor: {
          id: 'pdfjs-dist',
          version: '6.4.299',
          profile: 'pdf-text-v1',
          profileHash: profile.profileHash,
          resourceHash: profile.resourceHash,
          normalization: PDF_TEXT_NORMALIZATION,
        },
        pageCount: document.numPages,
        pages,
        diagnostics: [],
      }),
    };
  } finally {
    await loading.destroy();
  }
}

// One request per process. The parent attaches the native Job before sending any PDF byte.
process.stdout.write('HORAE_PDF_READY_V1\n');
const chunks: Buffer[] = [];
let size = 0;
process.stdin.on('data', (chunk: Buffer) => {
  size += chunk.length;
  if (size > PDF_LIMITS.originalBytes + 4096) process.exit(70);
  chunks.push(chunk);
});
process.stdin.on('end', () => {
  void (async () => {
    try {
      const input = Buffer.concat(chunks);
      if (input.length < 5) throw new Error('PDF_PROCESS_PROTOCOL');
      const headerSize = input.readUInt32LE(0);
      if (headerSize < 2 || headerSize > 4096 || input.length < headerSize + 4)
        throw new Error('PDF_PROCESS_PROTOCOL');
      const request = PdfProcessRequestSchema.parse(
        JSON.parse(input.subarray(4, headerSize + 4).toString('utf8')),
      );
      const response = PdfProcessResponseSchema.parse(
        await processPdf(request, input.subarray(headerSize + 4)),
      );
      const bytes = Buffer.from(JSON.stringify(response));
      if (bytes.length > Limits.outputBytes) throw new Error('PDF_PROCESS_OUTPUT_LIMIT');
      process.stdout.write(bytes, () => process.exit(0));
    } catch (error) {
      const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
      const message = error instanceof Error ? error.message : '';
      const code =
        name === 'PasswordException'
          ? 'PDF_ENCRYPTED_UNSUPPORTED'
          : /^PDF_[A-Z_]+$/.test(message)
            ? message
            : 'PDF_PARSE_FAILED';
      process.stdout.write(
        JSON.stringify({
          kind: 'error',
          code,
          message:
            'The frozen PDF could not be processed under the fixed profile; no complete extraction or page image was established.',
        }),
        () => process.exit(0),
      );
    }
  })();
});
