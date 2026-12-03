import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { AttachmentIntakeAttempt } from '../packages/contracts/src/attachment-intake-internal.js';
import { attachmentCollectionKey } from '../packages/contracts/src/attachment-intake-internal.js';
import type { PdfImportProcessIdentity } from '../packages/contracts/src/pdf-import-internal.js';
import { KnowledgeGenerationSchema } from '../packages/contracts/src/knowledge.js';
import {
  AttachmentIntakeAuthority,
  classifyAttachmentFile,
} from '../packages/kernel/src/attachment-intake-state.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import {
  createAttachmentGenerations,
  validateAttachmentText,
} from '../packages/knowledge/src/attachment-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { validateDocumentSelection } from '../packages/documents/src/capture.js';

const roots: string[] = [],
  stores: Store[] = [];
const profileHash = 'a'.repeat(64),
  resourceHash = 'b'.repeat(64);
const processIdentity: PdfImportProcessIdentity = {
  childPid: 1002,
  parentPid: 1001,
  executablePath: 'E:\\runtime\\node.exe',
  sessionId: 1,
  creationTime: '0000000000000020',
  parentCreationTime: '0000000000000010',
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== resolve(tmpdir()) ||
      !basename(root).startsWith('horae-attachment-state-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture(filePaths = ['E:\\chosen\\solver.ts'], requestId = 'attachment-fixture') {
  const data = mkdtempSync(join(tmpdir(), 'horae-attachment-state-'));
  roots.push(data);
  const store = new Store(data);
  stores.push(store);
  const artifacts = new ArtifactStore(data),
    knowledge = new KnowledgeAuthority(store, artifacts);
  const make = (ownerEpoch: number) =>
    new AttachmentIntakeAuthority(store, artifacts, {
      ownerEpoch,
      validateRegistration: (raw) => knowledge.validateRegistration(raw),
      resolveRegisteredDocument: (target) => knowledge.resolveRegisteredDocument(target),
    });
  const authority = make(1),
    begin = { requestId, filePaths, profileHash, resourceHash };
  authority.begin(begin);
  const current = () => authority.get({ requestId })!;
  const claim = (actor = authority) =>
    actor.claim({
      requestId,
      expectedRevision: actor.get({ requestId })!.revision,
      profileHash,
      resourceHash,
    });
  const fence = (a: AttachmentIntakeAttempt) => ({
    requestId: a.requestId,
    attemptId: a.attemptId!,
    ownerEpoch: a.ownerEpoch,
  });
  const capture = (
    a: AttachmentIntakeAttempt,
    index: number,
    bytes = Buffer.from('export const answer = 42;\r\n'),
    actor = authority,
  ) => {
    const artifact = artifacts.put(bytes);
    actor.captured({
      ...fence(a),
      index,
      originalHash: artifact.hash,
      originalSize: artifact.size,
      volume: 11,
      fileId: (index + 1).toString(16).padStart(16, '0'),
    });
    return artifact;
  };
  const parse = (a: AttachmentIntakeAttempt, index: number, actor = authority) => {
    const source = actor.inspect({ requestId }).sources[index]!;
    actor.parserStarted({ ...fence(a), index, identity: processIdentity });
    const parsed = artifacts.put(
      canonicalJson({
        version: 1,
        originalHash: source.originalHash,
        originalSize: source.originalSize,
        extractor: {
          id: 'pdfjs-dist',
          version: '6.4.299',
          profile: 'pdf-text-v1',
          profileHash,
          resourceHash,
          normalization: 'pdfjs-items-lf-v1',
        },
        pageCount: 2,
        pages: [
          {
            pageIndex: 0,
            status: 'EXTRACTED',
            text: 'Registered physical page text.',
            diagnostics: [],
            pageLabel: '7',
          },
          { pageIndex: 1, status: 'NO_TEXT', text: '', diagnostics: ['No text layer.'] },
        ],
        diagnostics: [],
      }),
    );
    actor.parsed({ ...fence(a), index, parsedArtifactHash: parsed.hash, exitObserved: true });
    return parsed;
  };
  const registrations = (actor = authority) =>
    createAttachmentGenerations(data, requestId, actor.inspect({ requestId }).sources).map(
      (summary) => ({ summary, catalog: getExpectedKnowledgeCatalog() }),
    );
  const complete = (a: AttachmentIntakeAttempt, actor = authority) =>
    actor.complete({ ...fence(a), registrations: registrations(actor) });
  return {
    data,
    store,
    artifacts,
    knowledge,
    authority,
    make,
    begin,
    current,
    claim,
    fence,
    capture,
    parse,
    registrations,
    complete,
  };
}
describe('private attachment preparation and publication', () => {
  it('validates raw native paths and explicitly classifies text, PDF and unsupported inputs', () => {
    expect(classifyAttachmentFile('notes.md')).toBe('TEXT');
    expect(classifyAttachmentFile('analysis.py')).toBe('TEXT');
    expect(classifyAttachmentFile('paper.PDF')).toBe('PDF');
    expect(classifyAttachmentFile('scan.png')).toBe('UNSUPPORTED');
    for (const bad of [
      'relative.txt',
      'E:/docs/file.txt',
      'E:\\docs\\..\\file.txt',
      'E:\\docs\\.env',
      'E:\\docs\\CON.txt',
    ])
      expect(() => validateDocumentSelection([bad])).toThrow();
    expect(() => validateDocumentSelection(['E:\\docs\\x.txt', 'e:\\docs\\X.txt'])).toThrow(
      'DUPLICATE_DOCUMENT_SELECTION',
    );
    expect(validateDocumentSelection(['E:\\docs\\answer.ts'])).toEqual(['E:\\docs\\answer.ts']);
  });
  it('has stable intent identity, hides source paths, and refuses same request with another selection', () => {
    const f = fixture();
    const first = f.current(),
      events = f.store.events();
    expect(f.authority.begin(f.begin)).toEqual(first);
    expect(f.store.events()).toEqual(events);
    expect(JSON.stringify(first)).not.toContain('E:');
    expect(() =>
      f.authority.begin({ ...f.begin, filePaths: ['E:\\different\\answer.ts'] }),
    ).toThrow('another frozen selection');
    expect(f.current()).toEqual(first);
    expect(f.store.listRecords('task')).toEqual([]);
  });
  it('publishes exact UTF-8 code bytes into private v1 only, preserving CRLF and original hashes', () => {
    const f = fixture(),
      a = f.claim(),
      original = f.capture(a, 0),
      ready = f.complete(a),
      item = ready.manifest!.items[0]!;
    expect(ready.state).toBe('READY');
    expect(item.document.artifactHash).toBe(original.hash);
    expect(item.document.size).toBe(original.size);
    expect(f.artifacts.read(item.document.artifactHash).toString()).toBe(
      'export const answer = 42;\r\n',
    );
    const generation = KnowledgeGenerationSchema.parse(
      JSON.parse(f.artifacts.read(item.binding.generationHash).toString()),
    );
    expect(generation.version).toBe(1);
    expect(generation.documents[0]!.path).toBe('01/solver.ts');
    expect(f.store.getRecord('prepared-attachment', f.begin.requestId)).toEqual({
      requestId: f.begin.requestId,
      manifestHash: ready.manifestHash,
    });
    expect(
      f.store.getRecord(
        'attachment-generation-index',
        item.binding.collectionId + ':' + item.binding.generationHash,
      ),
    ).toEqual({ requestId: f.begin.requestId, manifestHash: ready.manifestHash });
    expect(
      f.store.getRecord(
        'attachment-collection',
        attachmentCollectionKey(
          f.begin.requestId,
          item.binding.collectionId,
          item.binding.generationHash,
        ),
      ),
    ).toMatchObject({ requestId: f.begin.requestId, manifestHash: ready.manifestHash });
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
    expect(f.store.listRecords('task')).toEqual([]);
    expect(f.store.listRecords('operation')).toEqual([]);
    expect(f.authority.inspect({ requestId: f.begin.requestId }).sources[0]).not.toHaveProperty(
      'sourcePath',
    );
  });
  it('keeps failed selections explicit while publishing only READY items as PARTIAL', () => {
    const f = fixture(['E:\\chosen\\scan.png', 'E:\\chosen\\data.csv', 'E:\\chosen\\invalid.txt']),
      a = f.claim();
    f.capture(a, 1, Buffer.from('a,b\n1,2\n'));
    f.authority.sourceFailed({
      ...f.fence(a),
      index: 2,
      diagnostics: ['ATTACHMENT_BINARY_TEXT'],
      exitObserved: true,
    });
    const result = f.complete(a);
    expect(result.state).toBe('PARTIAL');
    expect(result.manifest!.items.map((s) => s.fileName)).toEqual(['data.csv']);
    expect(result.manifest!.failedItems.map((s) => s.fileName)).toEqual([
      'scan.png',
      'invalid.txt',
    ]);
    expect(result.items.map((s) => s.state)).toEqual(['FAILED', 'READY', 'FAILED']);
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
  });
  it('does not publish an all-unsupported batch or any prepared marker', () => {
    const f = fixture(['E:\\chosen\\slide.pptx']),
      a = f.claim(),
      result = f.complete(a);
    expect(result.state).toBe('FAILED');
    expect(result.manifestHash).toBeNull();
    expect(result.manifest).toBeNull();
    expect(f.store.listRecords('prepared-attachment')).toEqual([]);
    expect(f.store.listRecords('attachment-collection')).toEqual([]);
  });
  it('separates text v1 and PDF v2 generations and preserves the PDF physical-page provenance', () => {
    const f = fixture(['E:\\chosen\\notes.json', 'E:\\chosen\\paper.pdf']),
      a = f.claim();
    f.capture(a, 0, Buffer.from('{"n":2}'));
    f.capture(a, 1, Buffer.from('%PDF-1.7\nactor-only original'));
    f.parse(a, 1);
    const result = f.complete(a);
    expect(result.state).toBe('READY');
    expect(result.manifest!.items).toHaveLength(2);
    const generations = result.manifest!.items.map((item) =>
      JSON.parse(f.artifacts.read(item.binding.generationHash).toString()),
    );
    expect(generations.map((g) => g.version)).toEqual([1, 2]);
    const pdf = result.manifest!.items[1]!.document;
    expect(pdf.mediaType).toBe('application/pdf');
    if (pdf.mediaType !== 'application/pdf') throw new Error('PDF_EXPECTED');
    expect(pdf.origin.pageCount).toBe(2);
    expect(pdf.origin.coverage.complete).toBe(false);
    expect(generations[1].partial).toBe(true);
    expect(f.store.listRecords('attachment-generation-index')).toHaveLength(2);
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
  });
  it('rejects binary/invalid UTF-8 and the 1MiB text limit without partially committing capture', () => {
    const f = fixture(),
      a = f.claim();
    for (const bytes of [
      Buffer.from([0xc0, 0xaf]),
      Buffer.from('binary\0bytes'),
      Buffer.alloc(1024 * 1024 + 1, 65),
    ])
      expect(() => f.capture(a, 0, bytes)).toThrow();
    expect(f.authority.inspect({ requestId: f.begin.requestId }).sources[0]).not.toHaveProperty(
      'originalHash',
    );
    expect(() => validateAttachmentText(Buffer.from([0xff]))).toThrow();
    f.capture(a, 0, Buffer.alloc(1024 * 1024, 65));
    expect(f.complete(a).state).toBe('READY');
  });
  it('refuses publishing while a parser is active or its exit is unknown, and observes exact recovery identity', () => {
    const f = fixture(['E:\\chosen\\paper.pdf']),
      a = f.claim();
    f.capture(a, 0, Buffer.from('%PDF-1.7\nactor fixture'));
    f.authority.parserStarted({ ...f.fence(a), index: 0, identity: processIdentity });
    expect(() => f.authority.complete({ ...f.fence(a), registrations: [] })).toThrow();
    f.authority.settle({
      ...f.fence(a),
      index: 0,
      identity: processIdentity,
      exitObserved: false,
      outcome: 'RECOVERY_REQUIRED',
      diagnostics: ['PDF_PROCESS_EXIT_UNCONFIRMED'],
    });
    expect(f.current().state).toBe('RECOVERY_REQUIRED');
    expect(f.store.listRecords('prepared-attachment')).toEqual([]);
    const resume = {
      requestId: f.begin.requestId,
      expectedRevision: f.current().revision,
      profileHash,
      resourceHash,
    };
    expect(() =>
      f.authority.resume({
        ...resume,
        observation: { state: 'RUNNING', identity: processIdentity },
      }),
    ).toThrow();
    expect(() =>
      f.authority.resume({
        ...resume,
        observation: {
          state: 'EXITED',
          identity: { ...processIdentity, creationTime: '0000000000000030' },
        },
      }),
    ).toThrow();
    expect(
      f.authority.resume({ ...resume, observation: { state: 'EXITED', identity: processIdentity } })
        .state,
    ).toBe('PREPARING');
    expect(() =>
      f.authority.claim({
        ...resume,
        expectedRevision: f.current().revision,
        profileHash: 'c'.repeat(64),
      }),
    ).toThrow();
  });
  it('recovers owners explicitly, retains captured originals, and fences late old-owner callbacks', () => {
    const f = fixture(),
      a = f.claim();
    f.capture(a, 0);
    const next = f.make(2);
    expect(next.recover()).toHaveLength(1);
    expect(next.get({ requestId: f.begin.requestId })!.state).toBe('RECOVERY_REQUIRED');
    expect(next.inspect({ requestId: f.begin.requestId }).sources[0]).not.toHaveProperty(
      'sourcePath',
    );
    expect(() =>
      f.authority.complete({ ...f.fence(a), registrations: f.registrations() }),
    ).toThrow();
    next.resume({
      requestId: f.begin.requestId,
      expectedRevision: next.get({ requestId: f.begin.requestId })!.revision,
      profileHash,
      resourceHash,
    });
    const b = f.claim(next);
    expect(b.attemptId).not.toBe(a.attemptId);
    expect(f.complete(b, next).state).toBe('READY');
  });
  it('does not let publication or damaged artifacts block cancellation of an active attempt', () => {
    const f = fixture(),
      a = f.claim(),
      original = f.capture(a, 0);
    unlinkSync(join(f.artifacts.directory, original.hash));
    expect(() => f.complete(a)).toThrow();
    expect(
      f.authority.requestCancel({
        requestId: f.begin.requestId,
        expectedRevision: f.current().revision,
      }).state,
    ).toBe('CANCELLING');
    expect(
      f.authority.settle({
        ...f.fence(a),
        exitObserved: true,
        outcome: 'CANCELLED',
        diagnostics: [],
      }).state,
    ).toBe('CANCELLED');
    expect(f.store.listRecords('prepared-attachment')).toEqual([]);
  });
  it('rolls all publication records back if a private generation index is already owned elsewhere', () => {
    const f = fixture(),
      a = f.claim();
    f.capture(a, 0);
    const registrations = f.registrations(),
      summary = registrations[0]!.summary;
    f.store.putRecord('attachment-generation-index', `${summary.id}:${summary.generationHash}`, {
      requestId: 'other-request',
      manifestHash: 'f'.repeat(64),
    });
    const before = f.current();
    expect(() => f.authority.complete({ ...f.fence(a), registrations })).toThrow();
    expect(f.current()).toEqual(before);
    expect(f.store.listRecords('prepared-attachment')).toEqual([]);
    expect(f.store.listRecords('attachment-collection')).toEqual([]);
  });
  it('freezes a chosen registered document without copying or exposing its unselected sibling or private-index shadow', () => {
    const f = fixture(['E:\\chosen\\one.txt', 'E:\\chosen\\two.txt']),
      a = f.claim();
    f.capture(a, 0, Buffer.from('one'));
    f.capture(a, 1, Buffer.from('two'));
    const registration = f.registrations()[0]!;
    f.knowledge.register(registration);
    const generation = KnowledgeGenerationSchema.parse(
      JSON.parse(f.artifacts.read(registration.summary.generationHash).toString()),
    );
    const input = {
      requestId: 'registered-selection',
      documents: [
        {
          collectionId: registration.summary.id,
          generationHash: registration.summary.generationHash,
          documentId: generation.documents[1]!.id,
        },
      ],
    };
    const view = f.authority.fromRegistered(input);
    expect(view.state).toBe('READY');
    expect(view.manifest!.items).toHaveLength(1);
    expect(view.manifest!.items[0]!.document).toEqual(generation.documents[1]);
    expect(view.manifest!.items[0]!.binding.generationHash).toBe(
      registration.summary.generationHash,
    );
    expect(f.store.listRecords('attachment-generation-index')).toEqual([]);
    expect(f.store.listRecords('attachment-collection')).toEqual([]);
    expect(f.store.listRecords('knowledge-collection')).toHaveLength(1);
    expect(f.authority.fromRegistered(input)).toEqual(view);
    expect(() =>
      f.authority.fromRegistered({
        ...input,
        documents: [{ ...input.documents[0], documentId: 'e'.repeat(64) }],
      }),
    ).toThrow();
  });
  it('does not create unused domain records or events during empty recovery', () => {
    const data = mkdtempSync(join(tmpdir(), 'horae-attachment-state-'));
    roots.push(data);
    const store = new Store(data);
    stores.push(store);
    const a = new AttachmentIntakeAuthority(store, new ArtifactStore(data), {
      ownerEpoch: 2,
      validateRegistration: () => {
        throw new Error('UNEXPECTED');
      },
      resolveRegisteredDocument: () => {
        throw new Error('UNEXPECTED');
      },
    });
    expect(a.recover()).toEqual([]);
    expect(store.events()).toEqual([]);
    expect(store.listRecords('attachment-intake-owner')).toEqual([]);
  });
});
