import { randomUUID, createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KernelClient as ActorClient } from '../packages/kernel/src/index.js';
import type { DesktopService as DesktopServiceType } from '../packages/control/src/service.js';
import type {
  KnowledgePdfImport,
  KnowledgePdfImportsPage,
  KnowledgeDocumentTextPage,
  KnowledgePdfPage,
} from '../packages/contracts/src/pdf-api.js';
import type { KnowledgeCollectionPage } from '../packages/contracts/src/user-knowledge.js';
import type { PdfImportAttempt } from '../packages/contracts/src/pdf-import-internal.js';
import {
  observeDocumentProcess,
  type DocumentProcessIdentity,
} from '../packages/host/src/index.js';
import type { PdfProcessPool } from '../packages/documents/src/process-pool.js';
import { makePdf } from './helpers/pdf-fixtures.js';
import { ArtifactStore } from '../packages/storage/src/index.js';
import { KnowledgeCorpus } from '../packages/knowledge/src/corpus.js';
import { loadPdfExtractionManifest } from '../packages/knowledge/src/pdf-generation.js';
import { PdfPageLayoutSchema } from '../packages/contracts/src/document-block.js';

const actorRuntimeUrl = new URL('../dist/packages/kernel/src/index.js', import.meta.url).href;
const { KernelClient } = (await import(actorRuntimeUrl)) as { KernelClient: typeof ActorClient };
const serviceRuntimeUrl = new URL('../dist/packages/control/src/service.js', import.meta.url).href;
const { DesktopService } = (await import(serviceRuntimeUrl)) as {
  DesktopService: typeof DesktopServiceType;
};
const poolRuntimeUrl = new URL('../dist/packages/documents/src/process-pool.js', import.meta.url)
  .href;
const { pdfProcessPool } = (await import(poolRuntimeUrl)) as { pdfProcessPool: PdfProcessPool };
const environments: Array<{
  root: string;
  data: string;
  client?: ActorClient;
  service?: DesktopServiceType;
}> = [];
const peers = new Set<DaemonPeer>();
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
async function until<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  message: string,
  timeout = 20000,
): Promise<T> {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (ready(value)) return value;
    await delay(5);
  } while (Date.now() < end);
  throw new Error(message);
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const peer of [...peers]) await peer.kill();
  for (const environment of environments.splice(0)) {
    try {
      await environment.service?.stopActive();
      await environment.service?.drain();
    } finally {
      await environment.client?.close();
    }
    if (
      dirname(resolve(environment.root)) !== resolve(tmpdir()) ||
      !basename(environment.root).startsWith('horae-pdf-import-control-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(environment.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120000);
function environment() {
  const root = mkdtempSync(join(tmpdir(), 'horae-pdf-import-control-'));
  const result = { root, data: join(root, 'data') };
  environments.push(result);
  return result;
}
async function open(environment: {
  root: string;
  data: string;
  client?: ActorClient;
  service?: DesktopServiceType;
}) {
  const client = await KernelClient.open(environment.data, { leaseMs: 1000 });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw new Error('PDF_IMPORT_MUST_NOT_CALL_MODEL');
  });
  const service = new DesktopService(client, environment.data, () => {}, undefined, true, {
    modelFetch: fetch,
  });
  environment.client = client;
  environment.service = service;
  return { client, service, fetch };
}
function longOriginal(marker: string): Buffer {
  // Actual parsing work, not an injected sleep or forged parser response. Huge
  // page width avoids PDF.js legitimately clipping the long content stream.
  return makePdf(
    Array.from({ length: 8 }, (_, index) => ({
      text: `${marker} ${index} ` + 'A'.repeat(640 * 1024),
      width: 20_000_000,
      height: 120,
    })),
    { labels: true },
  );
}
async function active(client: ActorClient, requestId: string) {
  return until(
    () => client.request<PdfImportAttempt>('control.pdfImportInspect', { requestId }),
    (attempt) => attempt.activeProcess !== null,
    'ACTUAL_GUARDED_PARSER_WAS_NOT_OBSERVED',
  );
}
const job = (service: DesktopServiceType, requestId: string) =>
  service.handle('desktop.getKnowledgePdfImport', { requestId }) as Promise<KnowledgePdfImport>;
async function expectExited(identity: DocumentProcessIdentity) {
  const observed = await until(
    () => observeDocumentProcess(identity),
    (value) => value.state === 'EXITED',
    'EXACT_PARSER_EXIT_NOT_OBSERVED',
    10000,
  );
  expect(observed.identity).toEqual(identity);
  expect(observed.state).toBe('EXITED');
}

/** A real owned service+actor process. Terminating it exercises parent-exit
 * guard cleanup and persisted recovery, without mutating the task database. */
class DaemonPeer {
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<void>;
  private serial = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private buffer = '';
  private ended = false;
  private diagnostics = '';
  constructor(environment: { root: string; data: string }) {
    const scriptPath = join(environment.root, 'owned-pdf-daemon.mjs');
    const serviceUrl = new URL('../dist/packages/control/src/service.js', import.meta.url).href;
    writeFileSync(
      scriptPath,
      `import {createInterface} from 'node:readline';
import {KernelClient} from ${JSON.stringify(actorRuntimeUrl)};
import {DesktopService} from ${JSON.stringify(serviceUrl)};
const client=await KernelClient.open(${JSON.stringify(environment.data)},{leaseMs:1000});
const service=new DesktopService(client,${JSON.stringify(environment.data)},()=>{},undefined,true,{modelFetch:async()=>{throw new Error('UNEXPECTED_MODEL_REQUEST')}});
const input=createInterface({input:process.stdin,crlfDelay:Infinity});
input.on('line',async(line)=>{const call=JSON.parse(line);try{
const value=call.method==='inspect'?await client.request('control.pdfImportInspect',call.args):call.method==='drain'?(await service.drain(),null):await service.handle(call.method,call.args,call.rpcId);
process.stdout.write(JSON.stringify({id:call.id,value})+'\\n');
}catch(error){process.stdout.write(JSON.stringify({id:call.id,error:{message:error.message,code:error.code}})+'\\n')}});
process.stdout.write(JSON.stringify({ready:true,pid:process.pid})+'\\n');
`,
    );
    this.child = spawn(process.execPath, [scriptPath], {
      cwd: resolve('.'),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    peers.add(this);
    this.closed = new Promise<void>((done) => {
      this.child.once('close', () => {
        this.ended = true;
        peers.delete(this);
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error('OWNED_DAEMON_EXITED:' + this.diagnostics));
        }
        this.pending.clear();
        done();
      });
    });
    this.child.stderr.on('data', (bytes: Buffer) => {
      this.diagnostics = (this.diagnostics + bytes.toString('utf8')).slice(-8192);
    });
    this.child.stdout.on('data', (bytes: Buffer) => {
      this.buffer += bytes.toString('utf8');
      if (this.buffer.length > 128 * 1024) {
        this.child.kill();
        return;
      }
      let end;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        const response = JSON.parse(line) as {
          id?: number;
          ready?: boolean;
          error?: { message: string };
          value?: unknown;
        };
        if (response.id === undefined) continue;
        const pending = this.pending.get(response.id);
        if (!pending) continue;
        this.pending.delete(response.id);
        clearTimeout(pending.timer);
        if (response.error) pending.reject(new Error(response.error.message));
        else pending.resolve(response.value);
      }
    });
  }
  request<T>(method: string, args: unknown = {}, rpcId?: string): Promise<T> {
    if (this.ended) return Promise.reject(new Error('OWNED_DAEMON_ALREADY_EXITED'));
    const id = ++this.serial;
    return new Promise<T>((resolveValue, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('OWNED_DAEMON_RPC_TIMEOUT:' + this.diagnostics));
      }, 30000);
      this.pending.set(id, { resolve: (value) => resolveValue(value as T), reject, timer });
      this.child.stdin.write(
        JSON.stringify({ id, method, args, ...(rpcId ? { rpcId } : {}) }) + '\n',
      );
    });
  }
  async kill(): Promise<void> {
    if (!this.ended) this.child.kill();
    await this.closed;
  }
}

describe('actual PDF import service lifecycle and exact process recovery', () => {
  it.skipIf(process.platform !== 'win32')(
    'indexes text from a real scan and binds it to the correct frozen image and position',
    async () => {
      const e = environment();
      const { service, fetch } = await open(e);
      const require = createRequire(import.meta.url);
      const canvasRequire = createRequire(require.resolve('pdfjs-dist/package.json'));
      const { createCanvas } = canvasRequire('@napi-rs/canvas') as typeof import('@napi-rs/canvas');
      const canvas = createCanvas(950, 240);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 950, 240);
      ctx.font = '64px sans-serif';
      ctx.fillStyle = '#000000';
      ctx.fillText('CALIBRATION 8082', 60, 140);
      const original = makePdf([
        { text: 'Born digital cover' },
        {
          width: 950,
          height: 240,
          image: { jpeg: canvas.toBuffer('image/jpeg'), width: 950, height: 240 },
        },
        {},
      ]);
      const path = join(e.root, 'scanned.pdf');
      writeFileSync(path, original);
      const requestId = randomUUID();
      await service.handle('desktop.importKnowledgePdfs', {
        requestId,
        filePaths: [path],
        label: 'Native OCR scan',
      });
      await service.drain();
      const ready = await job(service, requestId);
      expect(ready.state, JSON.stringify(ready.diagnostics)).toBe('READY');
      const collection = ready.collection!;
      const artifacts = new ArtifactStore(e.data, { readOnly: true });
      try {
        const corpus = new KnowledgeCorpus(artifacts.directory, collection.generationHash);
        const doc = corpus.generation.documents[0]!;
        if (doc.mediaType !== 'application/pdf') throw new Error('Expected a PDF');
        const manifest = loadPdfExtractionManifest(artifacts.directory, doc.origin.extractionHash);
        expect(manifest.originalHash).toBe(sha(original));
        expect(manifest.pages.map((page) => page.status)).toEqual([
          'EXTRACTED',
          'EXTRACTED',
          'NO_TEXT',
        ]);
        const scanned = manifest.pages[1]!;
        expect(scanned.recognition).toMatchObject({ id: 'windows-winrt-ocr', confidence: null });
        expect(manifest.pages[0]!.recognition).toBeUndefined();
        const layout = PdfPageLayoutSchema.parse(
          JSON.parse(artifacts.read(scanned.layoutHash!).toString()),
        );
        expect(layout.blocks[0]).toMatchObject({
          bbox: [expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number)],
          requiresVisual: true,
        });
        expect(layout.blocks[0]!.bbox[0]).toBeGreaterThan(0);
        const recognizedText = artifacts.read(scanned.textArtifactHash!).toString('utf8');
        expect(recognizedText).toContain('8082');
        const hits = corpus.execute({
          name: 'knowledge.search',
          arguments: { query: '8082', limit: 5 },
        });
        expect(hits.payload, recognizedText).toMatchObject({
          kind: 'search',
          hits: [
            expect.objectContaining({
              pdfSpans: [
                expect.objectContaining({
                  pageIndex: 1,
                  recognition: scanned.recognition,
                  layoutHash: scanned.layoutHash,
                }),
              ],
            }),
          ],
        });
        const page = (await service.handle('desktop.getKnowledgePdfPage', {
          collectionId: collection.id,
          generationHash: collection.generationHash,
          documentId: doc.id,
          pageIndex: 1,
          scope: { kind: 'LIBRARY' },
        })) as KnowledgePdfPage;
        expect(page.recognition).toEqual(scanned.recognition);
        expect(page.image.artifactHash).toBe(scanned.recognition!.imageArtifactHash);
      } finally {
        artifacts.close();
      }
      expect(fetch).not.toHaveBeenCalled();
      expect(pdfProcessPool.inUse).toBe(0);
    },
    120_000,
  );

  it('recovers a lost actor ACK, deduplicates the request, and uses captured bytes after the source path changes', async () => {
    const e = environment(),
      { client, service, fetch } = await open(e);
    const path = join(e.root, 'source.pdf'),
      original = longOriginal('FROZEN_OLD_SOURCE');
    writeFileSync(path, original);
    const requestId = randomUUID(),
      rpcId = randomUUID(),
      input = { requestId, filePaths: [path], label: 'Frozen selection' };
    const actual = client.request.bind(client);
    let lost = false;
    const spy = vi.spyOn(client, 'request');
    spy.mockImplementation((async (method: string, payload?: unknown) => {
      const result = await actual(method, payload);
      if (method === 'control.pdfImportBegin' && !lost) {
        lost = true;
        throw new Error('FIXTURE_LOST_ACTOR_ACK_AFTER_COMMIT');
      }
      return result;
    }) as typeof client.request);
    await service.handle('desktop.importKnowledgePdfs', input, rpcId);
    const parsing = await active(client, requestId),
      identity = parsing.activeProcess!.identity;
    expect(parsing.sources[0]).toMatchObject({
      originalHash: sha(original),
      originalSize: original.length,
    });
    expect(parsing.sources[0]).not.toHaveProperty('sourcePath');
    writeFileSync(path, makePdf([{ text: 'REPLACED_LIVE_SOURCE' }]));
    await service.handle('desktop.importKnowledgePdfs', input, rpcId);
    await service.handle('desktop.importKnowledgePdfs', { requestId });
    await service.drain();
    const ready = await job(service, requestId);
    expect(lost).toBe(true);
    expect(ready).toMatchObject({
      state: 'READY',
      attempts: 1,
      sources: [{ state: 'PARSED', originalHash: sha(original) }],
    });
    const listed = (await service.handle(
      'desktop.listKnowledgePdfImports',
      {},
    )) as KnowledgePdfImportsPage;
    expect(listed.items).toHaveLength(1);
    const events = (await client.events()) as Array<{ type: string }>;
    expect(events.filter((event) => event.type === 'PdfImportCreated')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'PdfImportClaimed')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'PdfImportOriginalCaptured')).toHaveLength(1);
    const collection = (await service.handle('desktop.knowledgeCollection', {
      collectionId: ready.collection!.id,
      generationHash: ready.collection!.generationHash,
    })) as KnowledgeCollectionPage;
    const text = (await service.handle('desktop.getKnowledgeDocumentTextPage', {
      collectionId: ready.collection!.id,
      generationHash: ready.collection!.generationHash,
      documentId: collection.documents[0]!.id,
      scope: { kind: 'LIBRARY' },
    })) as KnowledgeDocumentTextPage;
    expect(text.content).toContain('FROZEN_OLD_SOURCE');
    expect(text.content).not.toContain('REPLACED_LIVE_SOURCE');
    expect(fetch).not.toHaveBeenCalled();
    expect(await client.list()).toEqual([]);
    await expectExited(identity);
    expect(pdfProcessPool.inUse).toBe(0);
    expect(pdfProcessPool.queued).toBe(0);
  }, 120000);
  it('cancels an actually guarded parser without partial registration and stop drains another exact child', async () => {
    const e = environment(),
      { client, service, fetch } = await open(e);
    const path = join(e.root, 'cancel.pdf');
    writeFileSync(path, longOriginal('CANCEL_ACTUAL_WORK'));
    const requestId = randomUUID();
    await service.handle('desktop.importKnowledgePdfs', {
      requestId,
      filePaths: [path],
      label: 'Cancel controlled parse',
    });
    const running = await active(client, requestId),
      identity = running.activeProcess!.identity;
    expect((await observeDocumentProcess(identity)).state).toBe('RUNNING');
    await service.handle('desktop.cancelKnowledgePdfImport', {
      requestId,
      expectedRevision: running.revision,
    });
    await service.drain();
    expect(await job(service, requestId)).toMatchObject({
      state: 'CANCELLED',
      collection: null,
      allowedActions: { resume: false },
    });
    expect(await service.handle('desktop.listKnowledgeCollections', {})).toMatchObject({
      collections: [],
    });
    await expectExited(identity);
    const stopId = randomUUID();
    await service.handle('desktop.importKnowledgePdfs', {
      requestId: stopId,
      filePaths: [path],
      label: 'Stop exact parse',
    });
    const stopping = await active(client, stopId),
      stopIdentity = stopping.activeProcess!.identity;
    await service.stopActive();
    await service.drain();
    await expectExited(stopIdentity);
    expect(await job(service, stopId)).toMatchObject({
      state: 'RECOVERY_REQUIRED',
      collection: null,
    });
    expect(pdfProcessPool.inUse).toBe(0);
    expect(pdfProcessPool.queued).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(await client.list()).toEqual([]);
  }, 120000);
  it('survives actual owner-process death, leaves read-only recovery inert, and explicitly resumes from frozen originals', async () => {
    const e = environment(),
      path = join(e.root, 'recover.pdf'),
      original = longOriginal('RECOVER_FROZEN_SOURCE');
    writeFileSync(path, original);
    const peer = new DaemonPeer(e),
      requestId = randomUUID();
    await peer.request('desktop.importKnowledgePdfs', {
      requestId,
      filePaths: [path],
      label: 'Explicit recovery',
    });
    const interrupted = await until(
      () => peer.request<PdfImportAttempt>('inspect', { requestId }),
      (value) => value.activeProcess !== null,
      'DAEMON_ACTUAL_PARSER_NOT_OBSERVED',
    );
    const identity = interrupted.activeProcess!.identity;
    expect(identity.parentPid).toBe(peer.child.pid);
    expect((await observeDocumentProcess(identity)).state).toBe('RUNNING');
    await peer.kill();
    await expectExited(identity);
    unlinkSync(path); // A resumed attempt cannot reread or recapture this path.
    await delay(1200); // Actual old owner's bounded lease, no direct lease/database edits.
    const { client, service, fetch } = await open(e);
    const recovery = await job(service, requestId);
    expect(recovery).toMatchObject({ state: 'RECOVERY_REQUIRED', attempts: 1, collection: null });
    const before = await client.request<PdfImportAttempt>('control.pdfImportInspect', {
      requestId,
    });
    expect(before.activeProcess!.identity).toEqual(identity);
    expect(before.sources[0]!.originalHash).toBe(sha(original));
    await service.handle('desktop.listKnowledgePdfImports', {});
    await service.handle('desktop.importKnowledgePdfs', { requestId });
    await service.drain();
    expect(await job(service, requestId)).toEqual(recovery);
    expect(await client.request('control.pdfImportInspect', { requestId })).toEqual(before);
    await service.handle('desktop.resumeKnowledgePdfImport', {
      requestId,
      expectedRevision: recovery.revision,
    });
    await service.drain();
    const resumed = await job(service, requestId);
    expect(resumed).toMatchObject({
      state: 'READY',
      attempts: 2,
      sources: [{ originalHash: sha(original), originalSize: original.length, state: 'PARSED' }],
    });
    const complete = await client.request<PdfImportAttempt>('control.pdfImportInspect', {
      requestId,
    });
    expect(complete.activeProcess).toBeNull();
    const collection = (await service.handle('desktop.knowledgeCollection', {
      collectionId: resumed.collection!.id,
      generationHash: resumed.collection!.generationHash,
    })) as KnowledgeCollectionPage;
    const text = (await service.handle('desktop.getKnowledgeDocumentTextPage', {
      collectionId: resumed.collection!.id,
      generationHash: resumed.collection!.generationHash,
      documentId: collection.documents[0]!.id,
      scope: { kind: 'LIBRARY' },
    })) as KnowledgeDocumentTextPage;
    expect(text.content).toContain('RECOVER_FROZEN_SOURCE');
    expect(fetch).not.toHaveBeenCalled();
    expect(await client.list()).toEqual([]);
    expect(pdfProcessPool.inUse).toBe(0);
    expect(pdfProcessPool.queued).toBe(0);
  }, 120000);
});
