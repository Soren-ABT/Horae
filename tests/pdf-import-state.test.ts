import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { PDF_LIMITS, type ParsedPdfDocument } from '../packages/contracts/src/pdf.js';
import type {
  PdfImportAttempt,
  PdfImportProcessIdentity,
} from '../packages/contracts/src/pdf-import-internal.js';
import {
  PdfImportAuthority,
  PDF_IMPORT_RECORD_KIND,
} from '../packages/kernel/src/pdf-import-state.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { createPdfKnowledgeGeneration } from '../packages/knowledge/src/pdf-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';

const dirs: string[] = [],
  stores: Store[] = [];
const profileHash = 'a'.repeat(64),
  resourceHash = 'b'.repeat(64);
const paths = ['E:\\papers\\one\\paper.pdf', 'E:\\papers\\two\\paper.pdf'];
it('does not materialize PDF state or events when recovering a workspace with no PDF imports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'horae-pdf-state-'));
  dirs.push(dir);
  const store = new Store(dir);
  stores.push(store);
  const artifacts = new ArtifactStore(dir);
  store.putRecord('unrelated-fixture', 'kept', { value: 'unchanged' });
  const before = store.db.prepare('SELECT * FROM records ORDER BY kind, id').all();
  const events = store.events();
  for (const ownerEpoch of [1, 2, 99]) {
    const authority = new PdfImportAuthority(store, artifacts, {
      ownerEpoch,
      registerKnowledge: () => {
        throw new Error('NO_REGISTRATION_EXPECTED');
      },
    });
    expect(authority.recover()).toEqual([]);
  }
  expect(store.db.prepare('SELECT * FROM records ORDER BY kind, id').all()).toEqual(before);
  expect(store.events()).toEqual(events);
  expect(store.listRecords('knowledge-pdf-import-owner')).toEqual([]);
});
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of dirs.splice(0)) {
    if (
      dirname(resolve(path)) !== resolve(tmpdir()) ||
      !basename(path).startsWith('horae-pdf-state-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function fixture(filePaths = paths) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-pdf-state-'));
  dirs.push(dir);
  const store = new Store(dir);
  stores.push(store);
  const artifacts = new ArtifactStore(dir);
  const knowledge = new KnowledgeAuthority(store, artifacts);
  const makeAuthority = (ownerEpoch: number) =>
    new PdfImportAuthority(store, artifacts, {
      ownerEpoch,
      registerKnowledge: (raw) => knowledge.register(raw),
    });
  const authority = makeAuthority(1);
  const begin = {
    requestId: 'import-1',
    filePaths,
    label: 'Actor-only PDF batch fixture',
    profileHash,
    resourceHash,
  };
  authority.begin(begin);
  const current = () => authority.get({ requestId: begin.requestId })!;
  const claim = (actor = authority) =>
    actor.claim({
      requestId: begin.requestId,
      expectedRevision: actor.get({ requestId: begin.requestId })!.revision,
      profileHash,
      resourceHash,
    });
  const fence = (attempt: PdfImportAttempt) => ({
    requestId: attempt.requestId,
    attemptId: attempt.attemptId!,
    ownerEpoch: attempt.ownerEpoch,
  });
  const capture = (
    attempt: PdfImportAttempt,
    index: number,
    bytes = Buffer.from(`%PDF-1.7\nActor-only original fixture ${index}`),
    actor = authority,
  ) => {
    const original = artifacts.put(bytes);
    actor.captured({
      ...fence(attempt),
      index,
      originalHash: original.hash,
      originalSize: original.size,
      volume: 1,
      fileId: String(index + 1).padStart(16, '0'),
    });
    return original;
  };
  const processIdentity = (index = 0): PdfImportProcessIdentity => ({
    childPid: 1001 + index,
    parentPid: 1000,
    executablePath: 'E:\\runtime\\node.exe',
    sessionId: 1,
    creationTime: '0000000000000010',
    parentCreationTime: '0000000000000001',
  });
  const parsedValue = (
    source: { originalHash?: string; originalSize?: number },
    text = 'Frozen extracted text.',
  ): ParsedPdfDocument => ({
    version: 1,
    originalHash: source.originalHash!,
    originalSize: source.originalSize!,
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
      { pageIndex: 0, status: 'EXTRACTED', text, diagnostics: [], pageLabel: 'iii' },
      { pageIndex: 1, status: 'NO_TEXT', text: '', diagnostics: ['No text extracted.'] },
    ],
    diagnostics: [],
  });
  const parse = (attempt: PdfImportAttempt, index: number, actor = authority, text?: string) => {
    actor.parserStarted({ ...fence(attempt), index, identity: processIdentity(index) });
    const source = actor.inspect({ requestId: begin.requestId }).sources[index]!;
    const value = parsedValue(source, text),
      result = artifacts.put(canonicalJson(value));
    actor.parsed({ ...fence(attempt), index, parsedArtifactHash: result.hash, exitObserved: true });
    return { value, hash: result.hash };
  };
  const registration = (
    actor = authority,
    change?: (parsed: ParsedPdfDocument, index: number) => ParsedPdfDocument,
  ) => {
    const plan = actor.inspect({ requestId: begin.requestId });
    const inputs = plan.sources.map((source, index) => ({
      documentPath: source.documentPath,
      originalHash: source.originalHash!,
      originalSize: source.originalSize!,
      parsed: change
        ? change(
            JSON.parse(
              artifacts.read(source.parsedArtifactHash!).toString('utf8'),
            ) as ParsedPdfDocument,
            index,
          )
        : (JSON.parse(
            artifacts.read(source.parsedArtifactHash!).toString('utf8'),
          ) as ParsedPdfDocument),
    }));
    const built = createPdfKnowledgeGeneration(dir, inputs, plan.collection);
    return { summary: built.summary, catalog: getExpectedKnowledgeCatalog() };
  };
  const readyToPublish = () => {
    const attempt = claim();
    for (let i = 0; i < filePaths.length; i++) capture(attempt, i);
    for (let i = 0; i < filePaths.length; i++) parse(attempt, i);
    return { attempt, registration: registration() };
  };
  return {
    dir,
    store,
    artifacts,
    authority,
    makeAuthority,
    begin,
    current,
    claim,
    fence,
    capture,
    processIdentity,
    parsedValue,
    parse,
    registration,
    readyToPublish,
  };
}

describe('PDF import global actor authority', () => {
  it('freezes a canonical batch intent, stable document paths and private original selection', () => {
    const f = fixture([...paths].reverse());
    const same = f.authority.begin({
      ...f.begin,
      filePaths: [...paths].map((path) => path.toLowerCase()),
    });
    expect(same.revision).toBe(1);
    const plan = f.authority.inspect({ requestId: f.begin.requestId });
    expect(plan.sources.map((source) => source.documentPath)).toEqual([
      '01/paper.pdf',
      '02/paper.pdf',
    ]);
    expect(plan.sources[0]!.sourcePath).toBe(paths[0]);
    expect(JSON.stringify(same)).not.toContain('E:\\');
    expect(JSON.stringify(f.store.events())).not.toContain('E:\\');
    expect(() => f.authority.begin({ ...f.begin, label: 'Changed intent' })).toThrow(
      /different selected batch/,
    );
    expect(() => f.authority.begin({ ...f.begin, resourceHash: 'c'.repeat(64) })).toThrow(
      /different selected batch/,
    );
    expect(f.current()).toEqual(same);
  });
  it('rejects duplicate aliases and invalid selection before any durable record', () => {
    const f = fixture();
    for (const filePaths of [
      [paths[0]!, paths[0]!.toLowerCase()],
      ['https://example.org/p.pdf'],
      ['E:\\secret.txt'],
      ['E:\\papers\\.env\\p.pdf'],
      [],
    ]) {
      expect(() => f.authority.begin({ ...f.begin, requestId: 'other', filePaths })).toThrow();
      expect(f.authority.get({ requestId: 'other' })).toBeNull();
    }
  });
  it('get, list and private inspection do not write events or mutate tasks and budgets', () => {
    const f = fixture();
    const before = f.store.events();
    for (let i = 0; i < 3; i++) {
      f.current();
      f.authority.list({ limit: 1 });
      f.authority.inspect({ requestId: f.begin.requestId });
    }
    expect(f.store.events()).toEqual(before);
    for (const kind of ['task', 'user-run', 'operation', 'budget', 'knowledge-collection'])
      expect(f.store.listRecords(kind)).toEqual([]);
    expect(f.authority.list({ offset: 100, limit: 1 })).toMatchObject({
      items: [],
      total: 1,
      nextOffset: null,
    });
  });
  it('claims once, enforces CAS/profile and hides a live path after immutable capture', () => {
    const f = fixture();
    const attempt = f.claim();
    const original = f.capture(attempt, 0);
    expect(attempt.attemptId).toBeTruthy();
    expect(f.current().attempts).toBe(1);
    expect(() => f.claim()).toThrow(/quiescent/);
    expect(() =>
      f.authority.claim({
        requestId: f.begin.requestId,
        expectedRevision: 1,
        profileHash,
        resourceHash,
      }),
    ).toThrow(/changed/);
    const plan = f.authority.inspect({ requestId: f.begin.requestId });
    expect(plan.sources[0]).toMatchObject({
      originalHash: original.hash,
      originalSize: original.size,
    });
    expect(plan.sources[0]).not.toHaveProperty('sourcePath');
    expect(plan.sources[1]).toHaveProperty('sourcePath');
    expect(() =>
      f.authority.captured({
        ...f.fence(attempt),
        index: 0,
        originalHash: 'c'.repeat(64),
        originalSize: 3,
        volume: 1,
        fileId: '0000000000000001',
      }),
    ).toThrow(/cannot be replaced/);
  });
  it('requires real CAS capture size and prevents duplicate native identities and oversized batches', () => {
    const f = fixture(Array.from({ length: 5 }, (_, index) => `E:\\papers\\${index}.pdf`));
    const attempt = f.claim();
    const original = f.artifacts.put(Buffer.alloc(PDF_LIMITS.originalBytes, 1));
    expect(() =>
      f.authority.captured({
        ...f.fence(attempt),
        index: 0,
        originalHash: original.hash,
        originalSize: 1,
        volume: 1,
        fileId: '0000000000000001',
      }),
    ).toThrow(/size differs/);
    for (let i = 0; i < 4; i++)
      f.authority.captured({
        ...f.fence(attempt),
        index: i,
        originalHash: original.hash,
        originalSize: original.size,
        volume: 1,
        fileId: String(i + 1).padStart(16, '0'),
      });
    expect(() =>
      f.authority.captured({
        ...f.fence(attempt),
        index: 4,
        originalHash: original.hash,
        originalSize: original.size,
        volume: 1,
        fileId: '0000000000000001',
      }),
    ).toThrow(/same native/);
    expect(() =>
      f.authority.captured({
        ...f.fence(attempt),
        index: 4,
        originalHash: original.hash,
        originalSize: original.size,
        volume: 1,
        fileId: '0000000000000005',
      }),
    ).toThrow(/64 MiB/);
    expect(f.current().sources[4]!.state).toBe('PENDING');
  });
  it('requires the complete batch to be frozen and exactly one guarded parser at a time', () => {
    const f = fixture();
    const attempt = f.claim();
    f.capture(attempt, 0);
    expect(() =>
      f.authority.parserStarted({ ...f.fence(attempt), index: 0, identity: f.processIdentity() }),
    ).toThrow(/all originals/);
    f.capture(attempt, 1);
    f.authority.parserStarted({ ...f.fence(attempt), index: 0, identity: f.processIdentity() });
    expect(() =>
      f.authority.parserStarted({ ...f.fence(attempt), index: 1, identity: f.processIdentity(1) }),
    ).toThrow(/one guarded/);
    const parsed = f.artifacts.put(
      canonicalJson(
        f.parsedValue(f.authority.inspect({ requestId: f.begin.requestId }).sources[0]!),
      ),
    );
    expect(() =>
      f.authority.parsed({
        ...f.fence(attempt),
        index: 0,
        parsedArtifactHash: parsed.hash,
        exitObserved: false,
      }),
    ).toThrow();
    expect(() =>
      f.authority.parsed({
        ...f.fence(attempt),
        index: 1,
        parsedArtifactHash: parsed.hash,
        exitObserved: true,
      }),
    ).toThrow(/matching guarded/);
    expect(f.current().sources.every((source) => source.state === 'CAPTURED')).toBe(true);
  });
  it('checks parsed original, process profile and resources before accepting a closed parser result', () => {
    const f = fixture([paths[0]!]);
    const attempt = f.claim();
    f.capture(attempt, 0);
    const source = f.authority.inspect({ requestId: f.begin.requestId }).sources[0]!;
    const valid = f.parsedValue(source);
    const validHash = f.artifacts.put(canonicalJson(valid)).hash;
    expect(() =>
      f.authority.parsed({
        ...f.fence(attempt),
        index: 0,
        parsedArtifactHash: validHash,
        exitObserved: true,
      }),
    ).toThrow(/matching guarded/);
    f.authority.parserStarted({ ...f.fence(attempt), index: 0, identity: f.processIdentity() });
    for (const value of [
      { ...valid, originalHash: 'c'.repeat(64) },
      { ...valid, extractor: { ...valid.extractor, profileHash: 'c'.repeat(64) } },
      { ...valid, extractor: { ...valid.extractor, resourceHash: 'c'.repeat(64) } },
    ]) {
      const hash = f.artifacts.put(canonicalJson(value)).hash;
      expect(() =>
        f.authority.parsed({
          ...f.fence(attempt),
          index: 0,
          parsedArtifactHash: hash,
          exitObserved: true,
        }),
      ).toThrow(/frozen original or parser profile/);
    }
    expect(f.authority.inspect({ requestId: f.begin.requestId }).activeProcess).not.toBeNull();
    f.authority.parsed({
      ...f.fence(attempt),
      index: 0,
      parsedArtifactHash: validHash,
      exitObserved: true,
    });
    expect(f.authority.inspect({ requestId: f.begin.requestId }).activeProcess).toBeNull();
  });
  it('atomically publishes all selected documents with honest partial page coverage and no Run', () => {
    const f = fixture();
    const { attempt, registration } = f.readyToPublish();
    const result = f.authority.complete({ ...f.fence(attempt), registration });
    expect(result).toMatchObject({
      state: 'READY',
      collection: { documentCount: 2, partial: true },
      allowedActions: { cancel: false, resume: false },
    });
    expect(f.store.listRecords('knowledge-collection')).toHaveLength(1);
    const events = f.store.events();
    expect(f.authority.complete({ ...f.fence(attempt), registration })).toEqual(result);
    expect(f.store.events()).toEqual(events);
    expect(f.store.events().every((event) => event.taskId === null)).toBe(true);
    for (const kind of ['task', 'user-run', 'operation', 'budget', 'user-tool-request'])
      expect(f.store.listRecords(kind)).toEqual([]);
  });
  it('never publishes a half parsed batch or a generation that omits a selected file', () => {
    const f = fixture();
    const attempt = f.claim();
    f.capture(attempt, 0);
    f.capture(attempt, 1);
    f.parse(attempt, 0);
    const plan = f.authority.inspect({ requestId: f.begin.requestId });
    const source = plan.sources[0]!;
    const partial = createPdfKnowledgeGeneration(
      f.dir,
      [
        {
          documentPath: source.documentPath,
          originalHash: source.originalHash!,
          originalSize: source.originalSize!,
          parsed: f.parsedValue(source),
        },
      ],
      plan.collection,
    );
    expect(() =>
      f.authority.complete({
        ...f.fence(attempt),
        registration: { summary: partial.summary, catalog: getExpectedKnowledgeCatalog() },
      }),
    ).toThrow(/Every selected/);
    f.parse(attempt, 1);
    expect(() =>
      f.authority.complete({
        ...f.fence(attempt),
        registration: { summary: partial.summary, catalog: getExpectedKnowledgeCatalog() },
      }),
    ).toThrow(/entire selected batch/);
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
  });
  it('rejects valid-looking derived content that differs from the exact completed parser artifact', () => {
    const f = fixture();
    const { attempt } = f.readyToPublish();
    const forged = f.registration(f.authority, (parsed) => ({
      ...parsed,
      pages: [{ ...parsed.pages[0]!, text: 'Different derived result.' }, parsed.pages[1]!],
    }));
    expect(() => f.authority.complete({ ...f.fence(attempt), registration: forged })).toThrow(
      /physical page differs/,
    );
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
  });
  it('rechecks original and parsed CAS integrity at publication and keeps cancellation reachable', () => {
    const f = fixture([paths[0]!]);
    const { attempt, registration } = f.readyToPublish();
    const source = f.authority.inspect({ requestId: f.begin.requestId }).sources[0]!;
    unlinkSync(f.artifacts.pathFor(source.originalHash!));
    expect(() => f.authority.complete({ ...f.fence(attempt), registration })).toThrow();
    expect(f.current().state).toBe('PARSING');
    const cancelled = f.authority.requestCancel({
      requestId: f.begin.requestId,
      expectedRevision: f.current().revision,
    });
    expect(cancelled.state).toBe('CANCELLING');
    expect(
      f.authority.settle({
        ...f.fence(attempt),
        outcome: 'CANCELLED',
        exitObserved: true,
        diagnostics: [],
      }).state,
    ).toBe('CANCELLED');
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
  });
  it('rolls back registration and READY together when trusted registration fails', () => {
    const f = fixture();
    const { attempt, registration } = f.readyToPublish();
    const bad = new PdfImportAuthority(f.store, f.artifacts, {
      ownerEpoch: 1,
      registerKnowledge: (raw) => {
        new KnowledgeAuthority(f.store, f.artifacts).register(raw);
        throw new Error('Injected registration failure');
      },
    });
    const before = f.current();
    expect(() => bad.complete({ ...f.fence(attempt), registration })).toThrow(/Injected/);
    expect(f.current()).toEqual(before);
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
  });
  it('cancels without external effects before claim, but fences late captures after a claimed cancellation', () => {
    const f = fixture();
    expect(
      f.authority.requestCancel({ requestId: f.begin.requestId, expectedRevision: 1 }),
    ).toMatchObject({ state: 'CANCELLED', attempts: 0 });
    expect(() => f.claim()).toThrow(/quiescent/);
    const g = fixture();
    const attempt = g.claim();
    g.authority.requestCancel({
      requestId: g.begin.requestId,
      expectedRevision: g.current().revision,
    });
    expect(() => g.capture(attempt, 0)).toThrow(/no longer accepts/);
    expect(
      g.authority.settle({
        ...g.fence(attempt),
        outcome: 'CANCELLED',
        exitObserved: false,
        diagnostics: [],
      }).state,
    ).toBe('RECOVERY_REQUIRED');
    expect(g.current().allowedActions.resume).toBe(false);
    expect(
      g.authority.settle({
        ...g.fence(attempt),
        outcome: 'CANCELLED',
        exitObserved: true,
        diagnostics: [],
      }).state,
    ).toBe('CANCELLED');
  });
  it('retains an unconfirmed guarded process and only exact exit evidence can finish cancellation', () => {
    const f = fixture([paths[0]!]);
    const attempt = f.claim();
    f.capture(attempt, 0);
    const identity = f.processIdentity();
    f.authority.parserStarted({ ...f.fence(attempt), index: 0, identity });
    f.authority.requestCancel({
      requestId: f.begin.requestId,
      expectedRevision: f.current().revision,
    });
    f.authority.settle({
      ...f.fence(attempt),
      outcome: 'CANCELLED',
      exitObserved: false,
      diagnostics: ['Exit is unknown.'],
      index: 0,
    });
    expect(f.authority.inspect({ requestId: f.begin.requestId }).activeProcess?.identity).toEqual(
      identity,
    );
    for (const input of [
      {},
      { index: 0, identity: { ...identity, creationTime: '0000000000000020' } },
    ])
      expect(() =>
        f.authority.settle({
          ...f.fence(attempt),
          outcome: 'CANCELLED',
          exitObserved: true,
          diagnostics: [],
          ...input,
        }),
      ).toThrow(/current parser/);
    expect(
      f.authority.settle({
        ...f.fence(attempt),
        outcome: 'CANCELLED',
        exitObserved: true,
        diagnostics: [],
        index: 0,
        identity,
      }).state,
    ).toBe('CANCELLED');
  });
  it('recovers only after owner replacement and fences old owners without discarding frozen sources', () => {
    const f = fixture();
    const attempt = f.claim();
    f.capture(attempt, 0);
    f.capture(attempt, 1);
    f.parse(attempt, 0);
    const identity = f.processIdentity(1);
    f.authority.parserStarted({ ...f.fence(attempt), index: 1, identity });
    const before = f.store.events();
    expect(f.authority.recover()).toEqual([]);
    expect(f.store.events()).toEqual(before);
    const replacement = f.makeAuthority(2);
    expect(replacement.recover()).toHaveLength(1);
    const recovered = replacement.get({ requestId: f.begin.requestId })!;
    expect(recovered).toMatchObject({ state: 'RECOVERY_REQUIRED', attempts: 1 });
    expect(() =>
      f.authority.settle({
        ...f.fence(attempt),
        outcome: 'FAILED',
        exitObserved: false,
        diagnostics: [],
      }),
    ).toThrow(/superseded/);
    expect(
      replacement
        .inspect({ requestId: f.begin.requestId })
        .sources.every((source) => source.sourcePath === undefined),
    ).toBe(true);
    for (const observation of [
      undefined,
      { state: 'RUNNING', identity },
      { state: 'UNKNOWN', identity },
      { state: 'EXITED', identity: { ...identity, childPid: 9999 } },
    ]) {
      expect(() =>
        replacement.resume({
          requestId: f.begin.requestId,
          expectedRevision: recovered.revision,
          profileHash,
          resourceHash,
          ...(observation ? { observation } : {}),
        }),
      ).toThrow(/exact previous process/);
    }
    replacement.resume({
      requestId: f.begin.requestId,
      expectedRevision: recovered.revision,
      profileHash,
      resourceHash,
      observation: { state: 'REPLACED', identity },
    });
    const next = f.claim(replacement);
    expect(next.attemptId).not.toBe(attempt.attemptId);
    expect(next.sources[0]!.parsedArtifactHash).toBeTruthy();
    expect(() =>
      replacement.parsed({
        ...f.fence(attempt),
        ownerEpoch: 2,
        index: 1,
        parsedArtifactHash: next.sources[0]!.parsedArtifactHash!,
        exitObserved: true,
      }),
    ).toThrow(/another attempt/);
    f.parse(next, 1, replacement);
    expect(
      replacement.complete({ ...f.fence(next), registration: f.registration(replacement) }).state,
    ).toBe('READY');
  });
  it('allows the new owner to reconcile a cancelled old process without reviving its attempt', () => {
    const f = fixture([paths[0]!]);
    const attempt = f.claim();
    f.capture(attempt, 0);
    const identity = f.processIdentity();
    f.authority.parserStarted({ ...f.fence(attempt), index: 0, identity });
    f.authority.requestCancel({
      requestId: f.begin.requestId,
      expectedRevision: f.current().revision,
    });
    const replacement = f.makeAuthority(2);
    replacement.recover();
    const plan = replacement.inspect({ requestId: f.begin.requestId });
    expect(plan.ownerEpoch).toBe(2);
    expect(plan.attemptId).toBe(attempt.attemptId);
    expect(replacement.get({ requestId: f.begin.requestId })!.allowedActions.resume).toBe(false);
    expect(
      replacement.settle({
        ...f.fence(plan),
        outcome: 'CANCELLED',
        exitObserved: true,
        diagnostics: [],
        index: 0,
        identity,
      }).state,
    ).toBe('CANCELLED');
  });
  it('bounds attempts across explicit recoveries and never changes the frozen parser profile', () => {
    const f = fixture([paths[0]!]);
    for (let index = 1; index <= 3; index++) {
      const attempt = f.claim();
      f.authority.settle({
        ...f.fence(attempt),
        outcome: 'RECOVERY_REQUIRED',
        exitObserved: true,
        diagnostics: ['Environment unavailable.'],
      });
      expect(f.current().attempts).toBe(index);
      expect(() =>
        f.authority.resume({
          requestId: f.begin.requestId,
          expectedRevision: f.current().revision,
          profileHash: 'c'.repeat(64),
          resourceHash,
        }),
      ).toThrow(/profile or resources/);
      if (index < 3)
        f.authority.resume({
          requestId: f.begin.requestId,
          expectedRevision: f.current().revision,
          profileHash,
          resourceHash,
        });
    }
    expect(f.current().allowedActions.resume).toBe(false);
    expect(() =>
      f.authority.resume({
        requestId: f.begin.requestId,
        expectedRevision: f.current().revision,
        profileHash,
        resourceHash,
      }),
    ).toThrow(/eligible/);
    expect(f.current().attempts).toBe(3);
  });
  it('keeps an unknown exit without a registered identity blocked and preserves all-or-nothing failure', () => {
    const f = fixture();
    const attempt = f.claim();
    f.capture(attempt, 0);
    f.capture(attempt, 1);
    f.parse(attempt, 0);
    f.authority.settle({
      ...f.fence(attempt),
      outcome: 'FAILED',
      exitObserved: false,
      diagnostics: ['Unknown parser exit.'],
      index: 1,
    });
    expect(f.current().state).toBe('RECOVERY_REQUIRED');
    expect(f.current().allowedActions.resume).toBe(false);
    f.authority.settle({
      ...f.fence(attempt),
      outcome: 'FAILED',
      exitObserved: true,
      diagnostics: ['Malformed selected PDF.'],
      index: 1,
    });
    expect(f.current()).toMatchObject({ state: 'FAILED', collection: null });
    expect(f.current().sources.map((source) => source.state)).toEqual(['PARSED', 'FAILED']);
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
  });
  it('does not leak private process or selection paths through diagnostics or public history', () => {
    const f = fixture();
    const attempt = f.claim();
    f.authority.settle({
      ...f.fence(attempt),
      outcome: 'FAILED',
      exitObserved: true,
      diagnostics: [`Could not read ${paths[0]}`],
      index: 0,
    });
    const view = JSON.stringify(f.authority.list({}));
    expect(view).not.toContain('E:\\');
    expect(view).not.toContain('sourcePath');
    expect(view).not.toContain('executablePath');
    expect(view).toContain('Private paths are withheld');
  });
  it('detects corrupt retained parser artifacts before a retry can claim or publish', () => {
    const f = fixture([paths[0]!]);
    const attempt = f.claim();
    f.capture(attempt, 0);
    const parsed = f.parse(attempt, 0);
    f.authority.settle({
      ...f.fence(attempt),
      outcome: 'RECOVERY_REQUIRED',
      exitObserved: true,
      diagnostics: [],
    });
    writeFileSync(f.artifacts.pathFor(parsed.hash), '{}');
    expect(() =>
      f.authority.resume({
        requestId: f.begin.requestId,
        expectedRevision: f.current().revision,
        profileHash,
        resourceHash,
      }),
    ).toThrow();
    expect(f.current().state).toBe('RECOVERY_REQUIRED');
    expect(f.store.listRecords(PDF_IMPORT_RECORD_KIND)).toHaveLength(1);
  });
  it('rejects late failures from a completed source instead of settling the next parser', () => {
    const f = fixture();
    const attempt = f.claim();
    f.capture(attempt, 0);
    f.capture(attempt, 1);
    f.parse(attempt, 0);
    const identity = f.processIdentity(1);
    f.authority.parserStarted({ ...f.fence(attempt), index: 1, identity });
    const before = f.current();
    expect(() =>
      f.authority.settle({
        ...f.fence(attempt),
        outcome: 'FAILED',
        exitObserved: false,
        diagnostics: [],
        index: 0,
      }),
    ).toThrow(/late source/);
    expect(f.current()).toEqual(before);
  });
  it('rejects invented document identity even if the other derived artifacts are intact', () => {
    const f = fixture([paths[0]!]);
    const { attempt, registration } = f.readyToPublish();
    const generation = JSON.parse(
      f.artifacts.read(registration.summary.generationHash).toString('utf8'),
    );
    generation.documents[0].id = 'c'.repeat(64);
    const changed = f.artifacts.put(canonicalJson(generation));
    expect(() =>
      f.authority.complete({
        ...f.fence(attempt),
        registration: {
          ...registration,
          summary: { ...registration.summary, generationHash: changed.hash },
        },
      }),
    ).toThrow(/generated document differs/);
    expect(f.store.listRecords('knowledge-collection')).toEqual([]);
  });
  it('does not accept changed catalog input when replaying an already published completion', () => {
    const f = fixture([paths[0]!]);
    const { attempt, registration } = f.readyToPublish();
    const ready = f.authority.complete({ ...f.fence(attempt), registration });
    expect(() =>
      f.authority.complete({
        ...f.fence(attempt),
        registration: {
          ...registration,
          catalog: { ...registration.catalog, catalogHash: 'c'.repeat(64) },
        },
      }),
    ).toThrow(/cannot be replaced/);
    expect(f.current()).toEqual(ready);
  });
});
