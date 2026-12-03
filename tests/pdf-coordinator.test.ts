import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { KnowledgePdfImport } from '../packages/contracts/src/pdf-api.js';
import type { ParsedPdfDocument } from '../packages/contracts/src/pdf.js';
import type { DocumentProcessIdentity } from '../packages/host/src/index.js';
import type { KernelClient } from '../packages/kernel/src/index.js';
import { PdfImportAuthority } from '../packages/kernel/src/pdf-import-state.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { PdfCoordinator } from '../packages/control/src/pdf-coordinator.js';

// Process/IPC faults are injected here. SQLite, CAS, actor state and generation publication are real.
// The independent native parser + SDK integration suites cover actual subprocess/PDF behavior.
const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  extract: vi.fn(),
  render: vi.fn(),
  observe: vi.fn(),
  probe: vi.fn(),
  profile: vi.fn(),
}));
vi.mock('../packages/documents/src/capture.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../packages/documents/src/capture.js')>()),
  capturePdfOriginal: mocks.capture,
}));
vi.mock('../packages/documents/src/broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../packages/documents/src/broker.js')>()),
  extractFrozenPdf: mocks.extract,
  renderFrozenPdfPage: mocks.render,
}));
vi.mock('../packages/documents/src/profile.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../packages/documents/src/profile.js')>()),
  getPdfProcessProfile: mocks.profile,
}));
vi.mock('../packages/host/src/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../packages/host/src/index.js')>()),
  observeDocumentProcess: mocks.observe,
}));
vi.mock('../packages/knowledge/src/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../packages/knowledge/src/index.js')>()),
  probeKnowledgeService: mocks.probe,
}));
const profile = {
  profileHash: 'a'.repeat(64),
  resourceHash: 'b'.repeat(64),
  renderProfileHash: 'c'.repeat(64),
};
const processIdentity: DocumentProcessIdentity = {
  childPid: 501,
  parentPid: 500,
  executablePath: 'E:\\runtime\\node.exe',
  sessionId: 1,
  creationTime: '0000000000000002',
  parentCreationTime: '0000000000000001',
};
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const contexts: ReturnType<typeof fixture>[] = [];
function identity(method: string, input: unknown) {
  return { id: randomUUID(), hash: sha(canonicalJson({ method, input })) };
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function parsed(originalHash: string, originalSize: number): ParsedPdfDocument {
  return {
    version: 1,
    originalHash,
    originalSize,
    extractor: {
      id: 'pdfjs-dist',
      version: '6.4.299',
      profile: 'pdf-text-v1',
      ...profile,
      normalization: 'pdfjs-items-lf-v1',
    } as ParsedPdfDocument['extractor'],
    pageCount: 1,
    pages: [
      {
        pageIndex: 0,
        status: 'EXTRACTED',
        text: 'Frozen source for coordinator tests.',
        diagnostics: [],
      },
    ],
    diagnostics: [],
  };
}
function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'horae-pdf-coordinator-'));
  const store = new Store(dataDir),
    artifacts = new ArtifactStore(dataDir);
  const knowledge = new KnowledgeAuthority(store, artifacts);
  let ownerEpoch = 1;
  let actor = new PdfImportAuthority(store, artifacts, {
    ownerEpoch,
    registerKnowledge: (input) => knowledge.register(input),
  });
  const methods = {
    'control.pdfImportBegin': 'begin',
    'control.pdfImportClaim': 'claim',
    'control.pdfImportCaptured': 'captured',
    'control.pdfImportParserStarted': 'parserStarted',
    'control.pdfImportParsed': 'parsed',
    'control.pdfImportComplete': 'complete',
    'control.pdfImportRequestCancel': 'requestCancel',
    'control.pdfImportResume': 'resume',
    'control.pdfImportSettle': 'settle',
  } as const;
  const faults = {
    lostAck: '' as string,
    lostAckReceiptQueries: 0,
    lostReceipts: 0,
    taskAllowed: true,
    actorAvailable: true,
  };
  const calls: Array<{ method: string; payload: any }> = [];
  const client = {
    onStopped: vi.fn(() => () => {}),
    async request(method: string, payload: any) {
      calls.push({ method, payload });
      if (!faults.actorAvailable) throw new Error('ACTOR_STOPPED');
      if (method === 'control.receipt') {
        if (faults.lostReceipts > 0) {
          faults.lostReceipts--;
          throw new Error('ACK_QUERY_LOST');
        }
        const previous = store.getRecord<{ hash: string; result: unknown }>(
          'test-pdf-receipt',
          payload.id,
        );
        if (previous && previous.hash !== payload.hash) throw new Error('CONTROL_ID_CONFLICT');
        return previous ? { found: true, result: previous.result } : { found: false };
      }
      if (method === 'control.pdfImportGet') return actor.get(payload);
      if (method === 'control.pdfImportList') return actor.list(payload);
      if (method === 'control.pdfImportInspect') return actor.inspect(payload);
      if (method === 'control.knowledgePdfPageDescriptor') {
        if (payload.scope.kind === 'TASK' && !faults.taskAllowed)
          throw new Error('TASK_AUTHORIZATION_CHANGED');
        return knowledge.pdfPageDescriptor({ ...payload, scope: { kind: 'LIBRARY' } });
      }
      const action = methods[method as keyof typeof methods];
      if (!action) throw new Error('UNEXPECTED_METHOD:' + method);
      const result = store.transaction(() => {
        const previous = store.getRecord<{ hash: string; result: unknown }>(
          'test-pdf-receipt',
          payload.id,
        );
        if (previous) {
          if (previous.hash !== payload.hash) throw new Error('CONTROL_ID_CONFLICT');
          return { result: previous.result, applied: false };
        }
        const value = actor[action](payload.input);
        store.putRecord('test-pdf-receipt', payload.id, { hash: payload.hash, result: value });
        return { result: value, applied: true };
      });
      if (faults.lostAck === method) {
        faults.lostAck = '';
        faults.lostReceipts = faults.lostAckReceiptQueries;
        throw new Error('ACK_LOST_AFTER_COMMIT');
      }
      return result;
    },
  } as unknown as KernelClient;
  let coordinator = new PdfCoordinator(client, dataDir, () => {});
  const input = {
    requestId: randomUUID(),
    filePaths: ['E:\\papers\\source.pdf'],
    label: 'Coordinator fixture',
  };
  const requestIdentity = identity('begin', input);
  const current = () => actor.get({ requestId: input.requestId })!;
  const f = {
    dataDir,
    store,
    artifacts,
    knowledge,
    client,
    calls,
    faults,
    input,
    requestIdentity,
    current,
    get actor() {
      return actor;
    },
    get coordinator() {
      return coordinator;
    },
    async begin() {
      return coordinator.begin(input, requestIdentity);
    },
    async restart() {
      await coordinator.stop();
      ownerEpoch++;
      actor = new PdfImportAuthority(store, artifacts, {
        ownerEpoch,
        registerKnowledge: (raw) => knowledge.register(raw),
      });
      actor.recover();
      coordinator = new PdfCoordinator(client, dataDir, () => {});
    },
    pageInput(
      scope:
        | { kind: 'LIBRARY' }
        | { kind: 'TASK'; taskId: string; expectedAuthorizationVersion: number } = {
        kind: 'LIBRARY',
      },
    ) {
      const collection = current().collection!;
      const document = knowledge.page({
        collectionId: collection.id,
        generationHash: collection.generationHash,
        limit: 1,
      }).documents[0]!;
      return {
        collectionId: collection.id,
        generationHash: collection.generationHash,
        documentId: document.id,
        pageIndex: 0,
        scope,
      };
    },
  };
  contexts.push(f);
  return f;
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.profile.mockReturnValue(profile);
  mocks.observe.mockImplementation(async (expected) => ({ state: 'EXITED', identity: expected }));
  mocks.probe.mockResolvedValue(getExpectedKnowledgeCatalog());
  mocks.capture.mockImplementation(async (dataDir, path, options) => {
    options.signal.throwIfAborted();
    const value = new ArtifactStore(dataDir).put('%PDF-1.7\nCoordinator process-double original.');
    return {
      fileName: win32.basename(path),
      originalHash: value.hash,
      originalSize: value.size,
      volume: 1,
      fileId: sha(path).slice(0, 16),
    };
  });
  mocks.extract.mockImplementation(async (_dataDir, hash, size, options) => {
    await options.onGuarded(processIdentity);
    const value = parsed(hash, size);
    // Strict parser output has no render-profile field.
    delete (value.extractor as any).renderProfileHash;
    return value;
  });
  mocks.render.mockImplementation(async (dataDir, originalHash, _size, pageIndex, options) => {
    await options.onGuarded(processIdentity);
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const image = new ArtifactStore(dataDir).put(bytes);
    return {
      originalHash,
      pageIndex,
      pageCount: 1,
      renderProfileHash: profile.renderProfileHash,
      image: {
        artifactHash: image.hash,
        dataUrl: 'data:image/jpeg;base64,' + bytes.toString('base64'),
        width: 20,
        height: 20,
      },
    };
  });
});
afterEach(async () => {
  for (const f of contexts.splice(0)) {
    await f.coordinator.stop().catch(() => {});
    f.store.close();
    if (
      dirname(resolve(f.dataDir)) !== resolve(tmpdir()) ||
      !basename(f.dataDir).startsWith('horae-pdf-coordinator-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(f.dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('PDF coordinator with real actor state and injected process/transport faults', () => {
  it('publishes once after a lost begin ACK, and read-only APIs never schedule work', async () => {
    const f = fixture();
    f.faults.lostAck = 'control.pdfImportBegin';
    await f.begin();
    await f.coordinator.drain();
    expect(f.current().state).toBe('READY');
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(mocks.extract).toHaveBeenCalledTimes(1);
    const events = f.store.events();
    expect(await f.begin()).toEqual(f.current());
    await f.coordinator.get({ requestId: f.input.requestId });
    await f.coordinator.list();
    expect(f.store.events()).toEqual(events);
    for (const kind of ['task', 'user-run', 'operation', 'budget', 'user-tool-request'])
      expect(f.store.listRecords(kind)).toEqual([]);
  });
  it('uses the exact claim receipt when its ACK is lost, without another capture', async () => {
    const f = fixture();
    f.faults.lostAck = 'control.pdfImportClaim';
    await f.begin();
    await f.coordinator.drain();
    expect(f.current()).toMatchObject({ state: 'READY', attempts: 1 });
    expect(f.calls.filter((c) => c.method === 'control.pdfImportClaim')).toHaveLength(1);
    expect(mocks.capture).toHaveBeenCalledTimes(1);
  });
  it('recovers a committed claim after both its ACK and first receipt query are lost without releasing capture', async () => {
    const f = fixture();
    f.faults.lostAck = 'control.pdfImportClaim';
    f.faults.lostAckReceiptQueries = 1;
    await f.begin();
    await f.coordinator.drain();
    expect(f.current()).toMatchObject({
      state: 'RECOVERY_REQUIRED',
      attempts: 1,
      allowedActions: { resume: true },
    });
    expect(mocks.capture).not.toHaveBeenCalled();
    const control = { requestId: f.input.requestId, expectedRevision: f.current().revision };
    await f.coordinator.resume(control, identity('resume', control));
    await f.coordinator.drain();
    expect(f.current()).toMatchObject({ state: 'READY', attempts: 2 });
    expect(mocks.capture).toHaveBeenCalledTimes(1);
  });
  it('persists parser identity before consuming a PDF and never publishes half a failed batch', async () => {
    const f = fixture();
    f.input.filePaths.push('E:\\papers\\broken.pdf');
    let count = 0;
    mocks.extract.mockImplementation(async (_dir, hash, size, options) => {
      await options.onGuarded({ ...processIdentity, childPid: 501 + count });
      expect(
        f.actor.inspect({ requestId: f.input.requestId }).activeProcess?.identity.childPid,
      ).toBe(501 + count);
      if (++count === 2) throw new Error('PDF_MALFORMED');
      const value = parsed(hash, size);
      delete (value.extractor as any).renderProfileHash;
      return value;
    });
    await f.coordinator.begin(f.input, identity('begin', f.input));
    await f.coordinator.drain();
    expect(f.current()).toMatchObject({ state: 'FAILED', collection: null });
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
    expect(mocks.probe).not.toHaveBeenCalled();
  });
  it('cancels an active capture only after its controlled promise confirms exit', async () => {
    const f = fixture(),
      entered = deferred(),
      release = deferred();
    mocks.capture.mockImplementation(async (_dir, _path, options) => {
      entered.resolve();
      await release.promise;
      options.signal.throwIfAborted();
      throw new Error('UNEXPECTED_CAPTURE');
    });
    await f.begin();
    await entered.promise;
    const control = { requestId: f.input.requestId, expectedRevision: f.current().revision };
    expect((await f.coordinator.cancel(control, identity('cancel', control))).state).toBe(
      'CANCELLING',
    );
    expect(f.current().state).toBe('CANCELLING');
    release.resolve();
    await f.coordinator.drain();
    expect(f.current().state).toBe('CANCELLED');
    expect(mocks.extract).not.toHaveBeenCalled();
  });
  it('keeps an unconfirmed capture helper in recovery and refuses a false stopped report', async () => {
    const f = fixture();
    mocks.capture.mockRejectedValue(new Error('DOCUMENT_HOST_TERMINATION_UNCONFIRMED'));
    await f.begin();
    await f.coordinator.drain();
    expect(f.current()).toMatchObject({
      state: 'RECOVERY_REQUIRED',
      allowedActions: { resume: false },
    });
    expect(f.actor.inspect({ requestId: f.input.requestId })).toMatchObject({
      activeProcess: null,
      exitUnconfirmed: true,
    });
    await expect(f.coordinator.stop()).rejects.toMatchObject({ code: 'STOP_UNCONFIRMED' });
  });
  it('observes an exact parser identity at stop and never kills a recycled PID', async () => {
    const f = fixture();
    mocks.observe.mockImplementation(async (expected) => ({
      state: 'RUNNING',
      identity: expected,
    }));
    mocks.extract.mockImplementation(async (_dir, _hash, _size, options) => {
      await options.onGuarded(processIdentity);
      throw new Error('PDF_TERMINATION_UNCONFIRMED');
    });
    await f.begin();
    await f.coordinator.drain();
    await expect(f.coordinator.stop()).rejects.toMatchObject({ code: 'STOP_UNCONFIRMED' });
    mocks.observe.mockImplementation(async (expected) => ({
      state: 'REPLACED',
      identity: expected,
    }));
    await expect(f.coordinator.stop()).resolves.toBeUndefined();
    expect(f.actor.inspect({ requestId: f.input.requestId })).toMatchObject({
      activeProcess: null,
      exitUnconfirmed: false,
    });
    expect(
      mocks.observe.mock.calls.every(
        ([expected]) => canonicalJson(expected) === canonicalJson(processIdentity),
      ),
    ).toBe(true);
  });
  it('requires explicit resume after shutdown and reuses the frozen original instead of its live path', async () => {
    const f = fixture(),
      entered = deferred();
    mocks.extract.mockImplementationOnce(async (_dir, _hash, _size, options) => {
      await options.onGuarded(processIdentity);
      entered.resolve();
      await new Promise<void>((done) =>
        options.signal.addEventListener('abort', () => done(), { once: true }),
      );
      throw new Error('PDF_PROCESS_ABORTED');
    });
    await f.begin();
    await entered.promise;
    await f.restart();
    expect(f.current().state).toBe('RECOVERY_REQUIRED');
    await f.begin();
    await f.coordinator.drain();
    expect(mocks.extract).toHaveBeenCalledTimes(1);
    const control = { requestId: f.input.requestId, expectedRevision: f.current().revision };
    await f.coordinator.resume(control, identity('resume', control));
    await f.coordinator.drain();
    expect(f.current()).toMatchObject({ state: 'READY', attempts: 2 });
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    expect(mocks.extract).toHaveBeenCalledTimes(2);
  });
  it('checks each caller authorization again after a shared render and on a cache hit', async () => {
    const f = fixture();
    await f.begin();
    await f.coordinator.drain();
    const taskInput = f.pageInput({
      kind: 'TASK',
      taskId: 'task-1',
      expectedAuthorizationVersion: 1,
    });
    const original = mocks.render.getMockImplementation()!,
      release = deferred(),
      entered = deferred();
    mocks.render.mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    const taskRead = f.coordinator.pdfPage(taskInput);
    const libraryRead = f.coordinator.pdfPage(f.pageInput());
    const rejected = expect(taskRead).rejects.toThrow('TASK_AUTHORIZATION_CHANGED');
    await entered.promise;
    f.faults.taskAllowed = false;
    release.resolve();
    await rejected;
    await expect(libraryRead).resolves.toMatchObject({ pageIndex: 0 });
    expect(mocks.render).toHaveBeenCalledTimes(1);
    await expect(f.coordinator.pdfPage(taskInput)).rejects.toThrow('TASK_AUTHORIZATION_CHANGED');
    await f.coordinator.pdfPage(f.pageInput());
    expect(mocks.render).toHaveBeenCalledTimes(1);
  });
  it('rechecks the frozen JPEG artifact instead of serving a corrupt cache entry', async () => {
    const f = fixture();
    await f.begin();
    await f.coordinator.drain();
    const page = await f.coordinator.pdfPage(f.pageInput());
    writeFileSync(f.artifacts.pathFor(page.image.artifactHash), 'corrupt');
    await expect(f.coordinator.pdfPage(f.pageInput())).rejects.toThrow();
    expect(mocks.render).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])(
    'retains an unconfirmed renderer proof (guard identity available: %s)',
    async (guarded) => {
      const f = fixture();
      await f.begin();
      await f.coordinator.drain();
      mocks.render.mockImplementation(async (_dir, _hash, _size, _page, options) => {
        if (guarded) await options.onGuarded(processIdentity);
        throw new Error('PDF_TERMINATION_UNCONFIRMED');
      });
      mocks.observe.mockRejectedValue(new Error('OBSERVATION_UNAVAILABLE'));
      await expect(f.coordinator.pdfPage(f.pageInput())).rejects.toThrow(
        'PDF_TERMINATION_UNCONFIRMED',
      );
      await expect(f.coordinator.stop()).rejects.toMatchObject({ code: 'STOP_UNCONFIRMED' });
      mocks.observe.mockImplementation(async (expected) => ({
        state: 'EXITED',
        identity: expected,
      }));
      if (guarded) await expect(f.coordinator.stop()).resolves.toBeUndefined();
      else await expect(f.coordinator.stop()).rejects.toMatchObject({ code: 'STOP_UNCONFIRMED' });
    },
  );
  it('refuses stopped:true when the import authority itself is unavailable', async () => {
    const f = fixture();
    f.faults.actorAvailable = false;
    await expect(f.coordinator.stop()).rejects.toMatchObject({ code: 'STOP_UNCONFIRMED' });
  });
});
