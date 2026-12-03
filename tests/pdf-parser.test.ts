import { makePdf } from './helpers/pdf-fixtures.js';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { PDF_LIMITS, computePdfCoverage } from '../packages/contracts/src/pdf.js';
import { extractFrozenPdf, renderFrozenPdfPage } from '../packages/documents/src/broker.js';
import { capturePdfOriginal, validatePdfSelection } from '../packages/documents/src/capture.js';
import {
  getPdfProcessProfile,
  PDF_PROCESS_LIMITS,
  sha,
} from '../packages/documents/src/profile.js';
import { PdfProcessRequestSchema } from '../packages/documents/src/protocol.js';
import { PdfProcessPool, pdfProcessPool } from '../packages/documents/src/process-pool.js';
import {
  observeDocumentProcess,
  type DocumentProcessIdentity,
} from '../packages/host/src/index.js';

const roots: string[] = [];
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'horae-pdf-parser-'));
  roots.push(root);
  const data = join(root, 'data'),
    source = join(root, 'source'),
    fixtures = join(root, 'fixtures');
  for (const path of [data, source, fixtures]) mkdirSync(path);
  return { root, data, source, fixtures, store: new ArtifactStore(data) };
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-pdf-parser-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function frozen(data: string, bytes: Buffer) {
  return new ArtifactStore(data).put(bytes);
}
function fixture(directory: string, name: string, body: string) {
  const path = join(directory, `${name}.cjs`);
  writeFileSync(path, body);
  return path;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('fixed PDF process contracts and backpressure', () => {
  it('has a bounded literal request with no URL, scripting, arbitrary font or resource parameter', () => {
    const base = {
      version: 1,
      mode: 'extract',
      originalHash: 'a'.repeat(64),
      originalSize: 1,
      profileHash: 'b'.repeat(64),
      resourceHash: 'c'.repeat(64),
    };
    expect(PdfProcessRequestSchema.safeParse(base).success).toBe(true);
    for (const extra of [
      { url: 'https://example.test' },
      { isEvalSupported: true },
      { fontPath: 'C:\\private' },
      { pageIndex: 0 },
    ])
      expect(PdfProcessRequestSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    expect(PdfProcessRequestSchema.safeParse({ ...base, mode: 'render' }).success).toBe(false);
    expect(
      PdfProcessRequestSchema.safeParse({ ...base, mode: 'render', pageIndex: 0 }).success,
    ).toBe(true);
  });
  it('holds at most two slots, aborts queued work and makes release idempotent', async () => {
    const pool = new PdfProcessPool(),
      first = await pool.acquire(),
      second = await pool.acquire(),
      abort = new AbortController();
    const third = pool.acquire(abort.signal);
    expect(pool.inUse).toBe(2);
    expect(pool.queued).toBe(1);
    abort.abort();
    await expect(third).rejects.toThrow('PDF_PROCESS_ABORTED');
    expect(pool.queued).toBe(0);
    expect(pool.inUse).toBe(2);
    first.release();
    first.release();
    expect(pool.inUse).toBe(1);
    const fourth = await pool.acquire();
    expect(pool.inUse).toBe(2);
    second.release();
    fourth.release();
    expect(pool.inUse).toBe(0);
  });
  it('rejects noncanonical or duplicate native file selections instead of normalizing traversal', () => {
    expect(validatePdfSelection(['E:\\papers\\论文.PDF'])).toEqual(['E:\\papers\\论文.PDF']);
    for (const paths of [
      [],
      ['E:\\x.pdf', 'e:\\X.PDF'],
      ['E:\\a\\..\\x.pdf'],
      ['E:\\x.pdf:stream'],
      ['E:\\private\\.env\\x.pdf'],
      ['https://example.test/a.pdf'],
      ['\\\\server\\share\\x.pdf'],
      ['E:/x.pdf'],
      ['E:\\x.txt'],
    ])
      expect(() => validatePdfSelection(paths)).toThrow();
  });
});

describe.skipIf(process.platform !== 'win32')(
  'real Node24 PDF.js6.4.299 with native Job and fixed resources',
  () => {
    it('binds compiled processor/build/resources and runtime to a reproducible profile', () => {
      const profile = getPdfProcessProfile();
      expect(profile.pdfjsVersion).toBe('6.4.299');
      expect(profile.canvasVersion).toBe('1.1.0');
      expect(profile.entryHash).toBe(sha(readFileSync(profile.entryPath)));
      expect(profile.buildHash).toMatch(/^[a-f0-9]{64}$/);
      expect(profile.resourceHash).toMatch(/^[a-f0-9]{64}$/);
      expect(profile.profileHash).not.toBe(profile.renderProfileHash);
      expect(PDF_PROCESS_LIMITS.concurrency).toBe(2);
      expect(profile.resources.some((resource) => resource.kind === 'standardFontDataUrl')).toBe(
        true,
      );
      expect(profile.resources.some((resource) => resource.kind === 'cMapUrl')).toBe(true);
    });
    it('captures unchanged source bytes, extracts first/last physical pages, Unicode and descriptive labels', async () => {
      const { data, source } = setup(),
        bytes = makePdf(
          [{ text: 'First physical page' }, { unicode: true }, { text: 'Final physical page' }],
          { labels: true },
        );
      const selected = join(source, 'paper.pdf');
      writeFileSync(selected, bytes);
      const captured = await capturePdfOriginal(data, selected);
      expect(captured.originalHash).toBe(sha(bytes));
      expect(captured.originalSize).toBe(bytes.length);
      expect(readFileSync(selected)).toEqual(bytes);
      writeFileSync(selected, 'The original directory changed after capture.');
      const parsed = await extractFrozenPdf(data, captured.originalHash, captured.originalSize);
      expect(parsed.originalHash).toBe(captured.originalHash);
      expect(parsed.pageCount).toBe(3);
      expect(parsed.pages.map((page) => page.pageIndex)).toEqual([0, 1, 2]);
      expect(parsed.pages[0]).toMatchObject({ status: 'EXTRACTED', pageLabel: 'i' });
      expect(parsed.pages[0]!.text).toContain('First physical page');
      expect(parsed.pages[1]!.text).toContain('中文α🚀');
      expect(parsed.pages[2]!.text).toContain('Final physical page');
      expect(parsed.pages[2]!.pageLabel).toBe('8');
      expect(computePdfCoverage(parsed.pages).complete).toBe(true);
      expect(readFileSync(selected, 'utf8')).toBe('The original directory changed after capture.');
    });
    it('persists physical geometry for real two-column and formula PDF text', async () => {
      const { data } = setup();
      const original = frozen(
        data,
        makePdf([
          {
            width: 600,
            height: 800,
            operators:
              'BT /F1 12 Tf 20 700 Td (Left paragraph has measured calibration.) Tj ET\n' +
              'BT /F1 12 Tf 330 700 Td (Right paragraph discusses the outcome.) Tj ET\n' +
              'BT /F1 12 Tf 20 670 Td (Left paragraph defines units and limits.) Tj ET\n' +
              'BT /F1 12 Tf 330 670 Td (Right paragraph closes the discussion.) Tj ET\n' +
              'BT /F1 12 Tf 20 620 Td (E = m c2) Tj ET',
          },
        ]),
      );
      const parsed = await extractFrozenPdf(data, original.hash, original.size);
      const page = parsed.pages[0]!;
      expect(page.status).toBe('EXTRACTED');
      expect(page.layout!.diagnostics).toContain('MULTI_COLUMN_GEOMETRY');
      const content = Buffer.from(page.text);
      const ordered = page.layout!.blocks.map((b) =>
        content.subarray(b.offsetBytes, b.offsetBytes + b.lengthBytes).toString(),
      );
      expect(ordered[0]).toContain('Left paragraph');
      expect(ordered[1]).toContain('Left paragraph defines');
      expect(page.layout!.blocks.some((b) => b.type === 'FORMULA' && b.requiresVisual)).toBe(true);
      expect(page.layout!.blocks.every((b) => b.bbox[0] >= 0 && b.bbox[0] + b.bbox[2] <= 1)).toBe(
        true,
      );
    });
    it('renders actual frozen first/last pages using native canvas and bounded JPEG identity', async () => {
      const { data } = setup(),
        original = frozen(
          data,
          makePdf([
            { text: 'First page' },
            { image: true },
            { text: 'Last page', width: 10000, height: 10000 },
          ]),
        );
      const require = createRequire(import.meta.url),
        canvas = createRequire(require.resolve('pdfjs-dist/package.json'))('@napi-rs/canvas') as {
          loadImage: (bytes: Buffer) => Promise<{ width: number; height: number }>;
        };
      for (const pageIndex of [0, 2]) {
        const rendered = await renderFrozenPdfPage(data, original.hash, original.size, pageIndex),
          bytes = new ArtifactStore(data).read(rendered.image.artifactHash),
          decoded = await canvas.loadImage(bytes);
        expect(rendered).toMatchObject({
          originalHash: original.hash,
          pageIndex,
          pageCount: 3,
          renderProfileHash: getPdfProcessProfile().renderProfileHash,
        });
        expect(rendered.image.width * rendered.image.height).toBeLessThanOrEqual(
          PDF_PROCESS_LIMITS.pixels,
        );
        expect(bytes.length).toBeLessThanOrEqual(PDF_PROCESS_LIMITS.jpegBytes);
        expect(sha(bytes)).toBe(rendered.image.artifactHash);
        expect(decoded.width).toBe(rendered.image.width);
        expect(decoded.height).toBe(rendered.image.height);
      }
      await expect(
        renderFrozenPdfPage(data, original.hash, original.size, 3),
      ).rejects.toMatchObject({ code: 'PDF_PAGE_NOT_FOUND' });
    });
    it('keeps an image-only/scanned page NO_TEXT while still rendering its actual page', async () => {
      const { data } = setup(),
        original = frozen(data, makePdf([{ image: true }])),
        parsed = await extractFrozenPdf(data, original.hash, original.size);
      expect(parsed.pages).toEqual([
        { pageIndex: 0, status: 'NO_TEXT', text: '', diagnostics: ['NO_EXTRACTABLE_TEXT_LAYER'] },
      ]);
      expect(computePdfCoverage(parsed.pages)).toMatchObject({ complete: false, noTextPages: 1 });
      expect(
        (await renderFrozenPdfPage(data, original.hash, original.size, 0)).image.artifactHash,
      ).toMatch(/^[a-f0-9]{64}$/);
    });
    it('rejects malformed and encrypted PDFs without returning blank successful content', async () => {
      const { data } = setup(),
        bad = frozen(data, Buffer.from('%PDF-1.7\nnot a document')),
        encrypted = frozen(data, makePdf([{ text: 'Protected' }], { encrypted: true }));
      await expect(extractFrozenPdf(data, bad.hash, bad.size)).rejects.toMatchObject({
        code: 'PDF_PARSE_FAILED',
      });
      await expect(extractFrozenPdf(data, encrypted.hash, encrypted.size)).rejects.toMatchObject({
        code: 'PDF_ENCRYPTED_UNSUPPORTED',
      });
    });
    it('accepts all512 physical pages and refuses513 without publishing a partial first512', async () => {
      const { data } = setup(),
        boundary = frozen(data, makePdf(Array.from({ length: PDF_LIMITS.pages }, () => ({})))),
        over = frozen(data, makePdf(Array.from({ length: PDF_LIMITS.pages + 1 }, () => ({}))));
      const parsed = await extractFrozenPdf(data, boundary.hash, boundary.size);
      expect(parsed.pages).toHaveLength(512);
      expect(parsed.pages[511]!.pageIndex).toBe(511);
      expect(parsed.pages.every((page) => page.status === 'NO_TEXT')).toBe(true);
      await expect(extractFrozenPdf(data, over.hash, over.size)).rejects.toMatchObject({
        code: 'PDF_PAGE_LIMIT',
      });
    });
    it('marks overlarge page text explicitly and preserves later physical pages', async () => {
      const { data } = setup(),
        original = frozen(
          data,
          makePdf([
            { text: 'A'.repeat(PDF_LIMITS.pageTextBytes + 1), width: 20_000_000 },
            { text: 'Later page remains visible' },
          ]),
        );
      const parsed = await extractFrozenPdf(data, original.hash, original.size);
      expect(parsed.pages[0]).toMatchObject({
        status: 'LIMIT_EXCEEDED',
        text: '',
        diagnostics: ['PAGE_TEXT_LIMIT'],
      });
      expect(parsed.pages[1]!.text).toContain('Later page remains visible');
      expect(computePdfCoverage(parsed.pages).complete).toBe(false);
    }, 60000);
    it('caps aggregate text and preserves every later physical page as explicitly not attempted', async () => {
      const { data } = setup(),
        original = frozen(
          data,
          makePdf(
            Array.from({ length: 6 }, () => ({
              text: 'A'.repeat(900 * 1024),
              width: 20_000_000,
            })),
          ),
        );
      const parsed = await extractFrozenPdf(data, original.hash, original.size);
      expect(parsed.pages.slice(0, 4).every((page) => page.status === 'EXTRACTED')).toBe(true);
      expect(parsed.pages[4]).toMatchObject({
        status: 'LIMIT_EXCEEDED',
        text: '',
        diagnostics: ['AGGREGATE_TEXT_LIMIT'],
      });
      expect(parsed.pages[5]).toMatchObject({
        pageIndex: 5,
        status: 'NOT_ATTEMPTED',
        text: '',
        diagnostics: ['AGGREGATE_TEXT_LIMIT'],
      });
      expect(
        parsed.pages.reduce((sum, page) => sum + Buffer.byteLength(page.text), 0),
      ).toBeLessThanOrEqual(PDF_LIMITS.textBytes);
      expect(computePdfCoverage(parsed.pages)).toMatchObject({
        complete: false,
        extractedPages: 4,
        limitExceededPages: 1,
        notAttemptedPages: 1,
      });
    }, 60000);
    it('does not execute embedded document JavaScript or fetch an action URL', async () => {
      const { data } = setup();
      let requests = 0;
      const server = createServer((_request, response) => {
        requests++;
        response.end('should never be fetched');
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('NO_TEST_ADDRESS');
        const original = frozen(
          data,
          makePdf([{ text: 'Inert document action' }], {
            scriptUrl: `http://127.0.0.1:${address.port}/pdf-action`,
          }),
        );
        expect(
          (await extractFrozenPdf(data, original.hash, original.size)).pages[0]!.text,
        ).toContain('Inert document action');
        await renderFrozenPdfPage(data, original.hash, original.size, 0);
        expect(requests).toBe(0);
      } finally {
        await new Promise<void>((done, reject) =>
          server.close((error) => (error ? reject(error) : done())),
        );
      }
    });
    it('actually starts under Node permission/read/addon flags and blocks arbitrary fs, child spawn and string code generation', async () => {
      const { data, root, fixtures } = setup(),
        original = frozen(data, makePdf([{ text: 'Input' }])),
        secret = join(root, 'outside-secret.txt');
      writeFileSync(secret, 'SECRET');
      const entry = fixture(
        fixtures,
        'permission-probe',
        `process.stdout.write('HORAE_PDF_READY_V1\\n');process.stdin.resume();process.stdin.on('end',()=>{let fs=false,spawn=false,code=false;try{require('node:fs').readFileSync(${JSON.stringify(secret)})}catch(e){fs=e.code==='ERR_ACCESS_DENIED'}try{require('node:child_process').spawnSync(process.execPath,['-e','process.exit(0)'])}catch(e){spawn=e.code==='ERR_ACCESS_DENIED'}try{Function('return 1')()}catch{code=true}process.stdout.write(JSON.stringify({kind:'error',code:fs&&spawn&&code?'PDF_TEST_PERMISSION_ENFORCED':'PDF_TEST_PERMISSION_FAILED',message:'Fixed fixture permission probe, no scientific verification.'}),()=>process.exit(0));});`,
      );
      await expect(
        extractFrozenPdf(data, original.hash, original.size, { childEntry: entry }),
      ).rejects.toMatchObject({ code: 'PDF_TEST_PERMISSION_ENFORCED' });
    });
    it('persists guarded identity before input, then cancels and confirms the exact parser exit', async () => {
      const { data } = setup(),
        original = frozen(data, makePdf([{ text: 'Never fed before persistence' }])),
        controller = new AbortController();
      let identity: DocumentProcessIdentity | undefined;
      await expect(
        extractFrozenPdf(data, original.hash, original.size, {
          signal: controller.signal,
          onGuarded: async (value) => {
            identity = value;
            expect((await observeDocumentProcess(value)).state).toBe('RUNNING');
            controller.abort();
          },
        }),
      ).rejects.toThrow();
      expect(identity).toBeDefined();
      expect((await observeDocumentProcess(identity!)).state).toBe('EXITED');
      expect(pdfProcessPool.inUse).toBe(0);
    });
    it('fails closed on identity persistence/guard failure and still reclaims the owned process slot', async () => {
      const { data } = setup(),
        original = frozen(data, makePdf([{ text: 'Not processed on registration failure' }]));
      let identity: DocumentProcessIdentity | undefined;
      await expect(
        extractFrozenPdf(data, original.hash, original.size, {
          onGuarded: async (value) => {
            identity = value;
            throw new Error('FIXTURE_REGISTRATION_FAILED');
          },
        }),
      ).rejects.toThrow('FIXTURE_REGISTRATION_FAILED');
      expect((await observeDocumentProcess(identity!)).state).toBe('EXITED');
      await expect(
        extractFrozenPdf(data, original.hash, original.size, {
          helperPath: join(data, 'missing-helper.exe'),
        }),
      ).rejects.toThrow('WINDOWS_DOCUMENT_HOST_UNAVAILABLE');
      expect(pdfProcessPool.inUse).toBe(0);
    });
    it('aborts an in-flight original after feeding starts and waits for the exact guarded child to exit', async () => {
      const { data } = setup(),
        original = frozen(data, makePdf([{ text: 'A'.repeat(900 * 1024), width: 20_000_000 }])),
        controller = new AbortController();
      let identity: DocumentProcessIdentity | undefined,
        timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await expect(
          extractFrozenPdf(data, original.hash, original.size, {
            signal: controller.signal,
            onGuarded: async (value) => {
              identity = value;
              timer = setTimeout(() => controller.abort(), 10);
            },
          }),
        ).rejects.toMatchObject({ code: 'PDF_PROCESS_ABORTED' });
        expect((await observeDocumentProcess(identity!)).state).toBe('EXITED');
        expect(pdfProcessPool.inUse).toBe(0);
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
    it('limits real guarded children to two, cancels queued work without reading its missing original', async ({
      signal,
    }) => {
      const { data } = setup(),
        original = frozen(data, makePdf([{ text: 'Bounded parallel parser' }])),
        gate = deferred(),
        bothGuarded = deferred(),
        entered: DocumentProcessIdentity[] = [];
      const onGuarded = async (identity: DocumentProcessIdentity) => {
        entered.push(identity);
        if (entered.length === 2) bothGuarded.resolve();
        await gate.promise;
      };
      const workers = [
        extractFrozenPdf(data, original.hash, original.size, { onGuarded, signal }),
        extractFrozenPdf(data, original.hash, original.size, { onGuarded, signal }),
      ];
      const children = Promise.all(workers);
      signal.addEventListener('abort', gate.resolve, { once: true });
      try {
        await Promise.race([bothGuarded.promise, children]);
        expect(pdfProcessPool.inUse).toBe(2);
        const abort = new AbortController(),
          third = extractFrozenPdf(data, 'f'.repeat(64), original.size, { signal: abort.signal });
        expect(pdfProcessPool.queued).toBe(1);
        abort.abort();
        await expect(third).rejects.toMatchObject({ code: 'PDF_PROCESS_ABORTED' });
        expect(entered).toHaveLength(2);
      } finally {
        signal.removeEventListener('abort', gate.resolve);
        gate.resolve();
        await Promise.allSettled(workers);
      }
      await children;
      expect(pdfProcessPool.inUse).toBe(0);
      expect(pdfProcessPool.queued).toBe(0);
      for (const identity of entered)
        expect((await observeDocumentProcess(identity)).state).toBe('EXITED');
    });
    it('rejects bounded output/diagnostic floods and exact original-size mismatch', async () => {
      const { data, fixtures } = setup(),
        original = frozen(data, makePdf([{ text: 'Bounded output' }]));
      const stdout = fixture(
        fixtures,
        'stdout-flood',
        `process.stdout.write('HORAE_PDF_READY_V1\\n');process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(Buffer.alloc(${PDF_PROCESS_LIMITS.outputBytes + 1},97)));`,
      );
      await expect(
        extractFrozenPdf(data, original.hash, original.size, { childEntry: stdout }),
      ).rejects.toMatchObject({ code: 'PDF_OUTPUT_LIMIT' });
      const stderr = fixture(
        fixtures,
        'stderr-flood',
        `process.stderr.write(Buffer.alloc(${PDF_PROCESS_LIMITS.stderrBytes + 1},97));setInterval(()=>{},1000);`,
      );
      await expect(
        extractFrozenPdf(data, original.hash, original.size, { childEntry: stderr }),
      ).rejects.toMatchObject({ code: 'PDF_STDERR_LIMIT' });
      await expect(extractFrozenPdf(data, original.hash, original.size + 1)).rejects.toMatchObject({
        code: 'PDF_ORIGINAL_CHANGED',
      });
      expect(pdfProcessPool.inUse).toBe(0);
    });
  },
);
