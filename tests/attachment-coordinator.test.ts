import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KernelClient as ClientType } from '../packages/kernel/src/index.js';
import type { AttachmentCoordinator as CoordinatorType } from '../packages/control/src/attachment-coordinator.js';
import type { AttachmentIntakeAttempt } from '../packages/contracts/src/attachment-intake-internal.js';
import type { AttachmentPreparation } from '../packages/contracts/src/attachments.js';
import type { DocumentProcessIdentity } from '../packages/host/src/index.js';
import { makePdf } from './helpers/pdf-fixtures.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { observeDocumentProcess } from '../packages/host/src/index.js';

const runtime = (name: string) =>
  new URL(`../dist/packages/${name}/src/index.js`, import.meta.url).href;
const { KernelClient } = (await import(runtime('kernel'))) as { KernelClient: typeof ClientType };
const { AttachmentCoordinator } = (await import(
  new URL('../dist/packages/control/src/attachment-coordinator.js', import.meta.url).href
)) as { AttachmentCoordinator: typeof CoordinatorType };
const { getPdfProcessProfile } = (await import(
  new URL('../dist/packages/documents/src/profile.js', import.meta.url).href
)) as typeof import('../packages/documents/src/profile.js');
const { captureDocumentOriginal } = (await import(
  new URL('../dist/packages/documents/src/capture.js', import.meta.url).href
)) as typeof import('../packages/documents/src/capture.js');
const { executeKnowledgeTool, probeKnowledgeService } = (await import(
  runtime('knowledge')
)) as typeof import('../packages/knowledge/src/index.js');
const { createAttachmentGenerations } = (await import(
  new URL('../dist/packages/knowledge/src/attachment-generation.js', import.meta.url).href
)) as typeof import('../packages/knowledge/src/attachment-generation.js');
interface Environment {
  root: string;
  data: string;
  source: string;
  client?: ClientType;
  coordinator?: CoordinatorType;
}
const environments: Environment[] = [];
const identity = () => ({
  id: randomUUID(),
  hash: createHash('sha256').update(randomUUID()).digest('hex'),
});
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until<T>(
  read: () => Promise<T>,
  ready: (v: T) => boolean,
  message: string,
  ms = 20000,
): Promise<T> {
  const end = Date.now() + ms;
  do {
    const value = await read();
    if (ready(value)) return value;
    await pause(3);
  } while (Date.now() < end);
  throw new Error(message);
}
function environment(): Environment {
  const root = mkdtempSync(join(tmpdir(), 'horae-attachment-control-')),
    data = join(root, 'data'),
    source = join(root, 'chosen');
  mkdirSync(data);
  mkdirSync(source);
  const env: Environment = { root, data, source };
  environments.push(env);
  return env;
}
async function open(env: Environment) {
  const client = await KernelClient.open(env.data, { leaseMs: 1000 }),
    changed = vi.fn();
  const coordinator = new AttachmentCoordinator(client, env.data, changed);
  env.client = client;
  env.coordinator = coordinator;
  return { client, coordinator, changed };
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const env of environments.splice(0)) {
    try {
      await env.coordinator?.stop();
      await env.coordinator?.drain();
    } finally {
      await env.client?.close();
    }
    if (
      dirname(resolve(env.root)) !== resolve(tmpdir()) ||
      !basename(env.root).startsWith('horae-attachment-control-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120000);
describe('actual native attachment capture, guarded parser and private MCP publication', () => {
  it('captures mixed text/PDF and publishes explicit PARTIAL without creating global library or Task/Run/bill', async () => {
    const env = environment(),
      paths = ['analysis.ts', 'paper.pdf', 'scan.png', 'bad.txt'].map((name) =>
        join(env.source, name),
      );
    const text = 'export const answer = 42;\r\n// 中文α\r\n',
      pdf = makePdf([{ text: 'Private attachment evidence' }, { image: true }], { labels: true });
    writeFileSync(paths[0]!, text);
    writeFileSync(paths[1]!, pdf);
    writeFileSync(paths[2]!, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(paths[3]!, Buffer.from([0xff, 0xfe, 0x00]));
    const { client, coordinator } = await open(env),
      requestId = 'mixed-native-attachments';
    const initial = await coordinator.begin({ requestId, filePaths: paths }, identity());
    expect(initial.state).toBe('CAPTURING');
    await coordinator.drain();
    const ready = (await coordinator.get({ requestId }))!;
    expect(ready.state).toBe('PARTIAL');
    expect(ready.manifest!.items.map((i) => i.fileName)).toEqual(['analysis.ts', 'paper.pdf']);
    expect(ready.manifest!.failedItems.map((i) => i.fileName)).toEqual(['scan.png', 'bad.txt']);
    expect(JSON.stringify(ready)).not.toContain(env.source.replaceAll('\\', '\\\\'));
    const original = new ArtifactStore(env.data);
    expect(original.read(ready.manifest!.items[0]!.originalHash).toString()).toBe(text);
    const pdfItem = ready.manifest!.items[1]!;
    expect(pdfItem.document.mediaType).toBe('application/pdf');
    if (pdfItem.document.mediaType !== 'application/pdf') throw new Error('PDF_REQUIRED');
    expect(pdfItem.document.origin.pageCount).toBe(2);
    expect(pdfItem.document.origin.coverage.complete).toBe(false);
    const read = await executeKnowledgeTool(env.data, ready.manifest!.items[0]!.binding, {
      name: 'knowledge.read',
      arguments: {
        documentId: ready.manifest!.items[0]!.document.id,
        offsetBytes: 0,
        maxBytes: 4096,
      },
    });
    expect(read.status).toBe('OK');
    expect(read.payload.kind).toBe('read');
    if (read.payload.kind === 'read') expect(read.payload.content).toBe(text);
    expect(
      await client.request('control.knowledgeLibrary', { query: '', limit: 20 }),
    ).toMatchObject({ total: 0 });
    await coordinator.stop();
    await client.close();
    delete env.coordinator;
    delete env.client;
    const store = new Store(env.data);
    try {
      expect(store.listRecords('knowledge-collection')).toEqual([]);
      expect(store.listRecords('task')).toEqual([]);
      expect(store.listRecords('operation')).toEqual([]);
      expect(store.listRecords('user-run')).toEqual([]);
      expect(store.listRecords('prepared-attachment')).toHaveLength(1);
    } finally {
      store.close();
    }
    expect(readFileSync(paths[0]!, 'utf8')).toBe(text);
    expect(readFileSync(paths[1]!)).toEqual(pdf);
  }, 60000);
  it('recovers a lost publication ACK once and replays the frozen request after original paths are deleted', async () => {
    const env = environment(),
      path = join(env.source, 'frozen.pdf');
    writeFileSync(path, makePdf([{ text: 'Frozen before the path disappears.' }]));
    const { client, coordinator } = await open(env),
      originalRequest = client.request.bind(client),
      calls: string[] = [];
    let drop = true;
    vi.spyOn(client, 'request').mockImplementation(async (kind, payload) => {
      calls.push(kind);
      const result = await originalRequest(kind, payload);
      if (kind === 'control.attachmentIntakeComplete' && drop) {
        drop = false;
        throw new Error('TEST_LOST_PUBLICATION_ACK');
      }
      return result;
    });
    const mutation = identity(),
      requestId = 'lost-attachment-ack';
    await coordinator.begin({ requestId, filePaths: [path] }, mutation);
    await coordinator.drain();
    const before = (await coordinator.get({ requestId }))!;
    expect(before.state).toBe('READY');
    unlinkSync(path);
    const replay = await coordinator.begin({ requestId }, mutation);
    await coordinator.drain();
    expect(replay).toEqual(before);
    expect(calls.filter((v) => v === 'control.attachmentIntakeParserStarted')).toHaveLength(1);
    expect(calls.filter((v) => v === 'control.attachmentIntakeCaptured')).toHaveLength(1);
  }, 60000);
  it('cancels an actually guarded PDF child, confirms its exact identity exited, and publishes no materials', async () => {
    const env = environment(),
      path = join(env.source, 'long.pdf');
    writeFileSync(
      path,
      makePdf(
        Array.from({ length: 8 }, (_, i) => ({
          text: `Long attachment ${i} ` + 'A'.repeat(640 * 1024),
          width: 20_000_000,
          height: 120,
        })),
      ),
    );
    const { client, coordinator } = await open(env),
      requestId = 'cancel-live-attachment';
    await coordinator.begin({ requestId, filePaths: [path] }, identity());
    const attempt = await until(
      () =>
        client.request<AttachmentIntakeAttempt>('control.attachmentIntakeInspect', { requestId }),
      (a) => a.activeProcess !== null,
      'GUARDED_ATTACHMENT_PARSER_NOT_OBSERVED',
    );
    const process = attempt.activeProcess!.identity as DocumentProcessIdentity;
    const current = (await coordinator.get({ requestId }))!;
    await coordinator.cancel({ requestId, expectedRevision: current.revision }, identity());
    await coordinator.drain();
    expect((await coordinator.get({ requestId }))!.state).toBe('CANCELLED');
    expect((await coordinator.get({ requestId }))!.manifestHash).toBeNull();
    expect((await observeDocumentProcess(process)).state).toBe('EXITED');
  }, 60000);
  it('does not replay capture after owner recovery and requires an explicit resume of the frozen original', async () => {
    const env = environment(),
      path = join(env.source, 'recover.pdf');
    writeFileSync(path, makePdf([{ text: 'Already captured before restart' }]));
    let runtime = await open(env);
    const requestId = 'recovered-attachment',
      profile = getPdfProcessProfile();
    const mutate = async <T>(method: string, input: unknown) =>
      (await runtime.client.request<{ result: T }>(method, { ...identity(), input })).result;
    await mutate('control.attachmentIntakeBegin', {
      requestId,
      filePaths: [path],
      profileHash: profile.profileHash,
      resourceHash: profile.resourceHash,
    });
    const initial = (await runtime.coordinator.get({ requestId }))!;
    const a = await mutate<AttachmentIntakeAttempt>('control.attachmentIntakeClaim', {
      requestId,
      expectedRevision: initial.revision,
      profileHash: profile.profileHash,
      resourceHash: profile.resourceHash,
    });
    const captured = await captureDocumentOriginal(env.data, path);
    await mutate('control.attachmentIntakeCaptured', {
      requestId,
      attemptId: a.attemptId!,
      ownerEpoch: a.ownerEpoch,
      index: 0,
      originalHash: captured.originalHash,
      originalSize: captured.originalSize,
      volume: captured.volume,
      fileId: captured.fileId,
    });
    await runtime.coordinator.stop();
    await runtime.client.close();
    delete env.coordinator;
    delete env.client;
    unlinkSync(path);
    runtime = await open(env);
    const recovered = (await runtime.coordinator.get({ requestId }))!;
    expect(recovered.state).toBe('RECOVERY_REQUIRED');
    await runtime.coordinator.begin({ requestId }, identity());
    await runtime.coordinator.drain();
    expect((await runtime.coordinator.get({ requestId }))!.state).toBe('RECOVERY_REQUIRED');
    const inspected = await runtime.client.request<AttachmentIntakeAttempt>(
      'control.attachmentIntakeInspect',
      { requestId },
    );
    expect(inspected.sources[0]).not.toHaveProperty('sourcePath');
    await runtime.coordinator.resume(
      { requestId, expectedRevision: recovered.revision },
      identity(),
    );
    await runtime.coordinator.drain();
    expect((await runtime.coordinator.get({ requestId }))!.state).toBe('READY');
  }, 60000);
  it('freezes a public registered document through the actual worker without registering its unselected sibling', async () => {
    const env = environment(),
      artifacts = new ArtifactStore(env.data),
      summaries = createAttachmentGenerations(
        env.data,
        'public-fixture',
        [0, 1].map((index) => {
          const value = artifacts.put(`document ${index}`);
          return {
            index,
            id: `source-${index}`,
            fileName: `doc-${index}.txt`,
            documentPath: `0${index + 1}/doc-${index}.txt`,
            kind: 'TEXT' as const,
            failed: false,
            originalHash: value.hash,
            originalSize: value.size,
          };
        }),
      );
    const summary = summaries[0]!,
      catalog = await probeKnowledgeService(env.data, summary.generationHash),
      { client, coordinator } = await open(env);
    await client.request('control.knowledgeRegister', {
      ...identity(),
      input: { summary, catalog },
    });
    const generation = JSON.parse(artifacts.read(summary.generationHash).toString());
    const prepared = await coordinator.fromRegistered(
      {
        requestId: 'registered-native',
        documents: [
          {
            collectionId: summary.id,
            generationHash: summary.generationHash,
            documentId: generation.documents[1].id,
          },
        ],
      },
      identity(),
    );
    expect(prepared.state).toBe('READY');
    expect(prepared.manifest!.items).toHaveLength(1);
    expect(prepared.manifest!.items[0]!.document.id).toBe(generation.documents[1].id);
    expect(prepared.manifest!.items[0]!.binding.generationHash).toBe(summary.generationHash);
    await coordinator.stop();
    await client.close();
    delete env.coordinator;
    delete env.client;
    const store = new Store(env.data);
    try {
      expect(store.listRecords('attachment-collection')).toEqual([]);
      expect(store.listRecords('attachment-generation-index')).toEqual([]);
      expect(store.listRecords('knowledge-collection')).toHaveLength(1);
    } finally {
      store.close();
    }
  }, 60000);
});
