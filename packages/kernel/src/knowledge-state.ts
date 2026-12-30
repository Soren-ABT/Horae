import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import {
  QueryKnowledgeLibraryInputSchema,
  type KnowledgeLibraryPage,
} from '../../contracts/src/knowledge-library.js';
import { canonicalJson, HoraeError, TaskSchema, type Mode } from '../../contracts/src/index.js';
import { subagentCurrent } from './subagent-scope.js';
import {
  GetKnowledgeDocumentInputSchema,
  GetKnowledgeDocumentTextPageInputSchema,
  GetKnowledgePdfPageInputSchema,
  KnowledgeDocumentTextPageSchema,
  type KnowledgeDocumentTextPage,
} from '../../contracts/src/pdf-api.js';
import {
  KnowledgeSummarySchema,
  KnowledgeBindingSchema,
  KnowledgeToolResultSchema,
  type KnowledgeBinding,
  type KnowledgeRanking,
  type KnowledgeSummary,
  type KnowledgeToolCall,
} from '../../contracts/src/knowledge.js';
import {
  AttachmentAssociationSchema,
  type KnowledgeTarget,
} from '../../contracts/src/attachments.js';
import {
  registeredAttachmentCollection,
  loadPreparedAttachmentManifest,
} from './prepared-attachments.js';
import {
  GetKnowledgeCollectionInputSchema,
  ListKnowledgeCollectionsInputSchema,
  type KnowledgeCollectionsPage,
  type KnowledgeCollectionPage,
  type UserKnowledgeGrant,
} from '../../contracts/src/user-knowledge.js';
import { BlockRanking, BLOCK_INDEX_VERSION } from '../../knowledge/src/text-blocks.js';
import {
  KnowledgeCorpus,
  loadKnowledgeGeneration,
  validateKnowledgeResult,
} from '../../knowledge/src/corpus.js';
import { missingIdentifiers, pageExcerpt } from '../../knowledge/src/evidence-window.js';
import { verifySparseIndex } from '../../knowledge/src/sparse-index.js';
import { expectedKnowledgeCatalog } from '../../knowledge/src/catalog.js';
import {
  validatePdfKnowledgeGeneration,
  validatePdfKnowledgeDocument,
  getPdfTextProvenance,
  type pdfRangeLookup,
} from '../../knowledge/src/pdf-generation.js';
import { PDF_LIMITS } from '../../contracts/src/pdf.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
import { paperFolderId } from '../../contracts/src/knowledge-library.js';

export function knowledgeRanking(mode: Mode, indexed = false): KnowledgeRanking {
  if (indexed) return mode === 'research' ? 'research-v3' : 'standard-v2';
  return mode === 'research' ? 'research-v2' : 'standard-v1';
}

function libraryRanking(query: string) {
  try {
    return new BlockRanking(query, BLOCK_INDEX_VERSION, { fields: true });
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_QUERY')
      fail('INVALID_QUERY', 'Enter a phrase with 1 to 64 distinct searchable terms.');
    throw error;
  }
}

export class KnowledgeAuthority {
  library(raw: unknown): KnowledgeLibraryPage {
    const input = QueryKnowledgeLibraryInputSchema.parse(raw);
    const summaries = this.store
      .listRecords<{ summary: KnowledgeSummary }>('knowledge-collection')
      .map((record) => KnowledgeSummarySchema.parse(record.summary))
      .filter(
        (summary) => !input.folder || (paperFolderId(summary.id) ?? summary.id) === input.folder,
      )
      .sort((a, b) =>
        a.id < b.id ? -1 : a.id > b.id ? 1 : a.generationHash < b.generationHash ? -1 : 1,
      );
    const content = input.scope === 'content';
    const catalogHash = createHash('sha256')
      .update(
        canonicalJson({
          version: 1,
          generations: summaries.map((summary) => [summary.id, summary.generationHash]),
          query: input.query,
          ...(content ? { scope: 'content', ranking: 'standard-v2' } : {}),
          ...(input.folder ? { folder: input.folder } : {}),
          sort: input.sort,
          mediaType: input.mediaType ?? null,
        }),
      )
      .digest('hex');
    if (input.cursor && input.cursor.catalogHash !== catalogHash)
      fail('KNOWLEDGE_LIBRARY_CHANGED', 'The library or search changed. Reload the first page.');
    const needle = input.query.toLowerCase();
    const rows: KnowledgeLibraryPage['items'] = [];
    const ranking = content ? libraryRanking(input.query) : undefined;
    const candidates = new Map<string, KnowledgeLibraryPage['items'][number]>();
    const pdf = new Map<string, ReturnType<typeof pdfRangeLookup>>();
    for (const summary of summaries) {
      const corpus = new KnowledgeCorpus(this.artifacts.directory, summary.generationHash);
      const generation = corpus.generation;
      if (generation.collectionId !== summary.id)
        fail('KNOWLEDGE_SCOPE_MISMATCH', 'Generation belongs to a different collection');
      if (ranking) {
        for (const [key, provenance] of corpus.contributeLibrary(ranking, input.mediaType))
          pdf.set(key, provenance);
      }
      for (const document of generation.documents) {
        if (input.mediaType && document.mediaType !== input.mediaType) continue;
        if (
          !ranking &&
          needle &&
          !`${document.title}\n${document.path}\n${summary.label}`.toLowerCase().includes(needle)
        )
          continue;
        const row = {
          ...document,
          collectionId: summary.id,
          collectionLabel: summary.label,
          generationHash: summary.generationHash,
          importedAt: generation.createdAt,
        };
        if (ranking) candidates.set(summary.generationHash + ':' + document.id, row);
        else rows.push(row);
      }
    }
    // First order cheap candidate metadata. A page only needs excerpts and
    // original PDF coordinates for the selected rows.
    const matches = ranking?.ranked(true);
    const byRow = new Map<(typeof rows)[number], NonNullable<typeof matches>['ranked'][number]>();
    if (matches)
      for (const match of matches.ranked) {
        const row = candidates.get(match.row.documentId)!;
        byRow.set(row, match);
        rows.push(row);
      }
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    rows.sort(
      (a, b) =>
        (byRow.get(b)?.score ?? 0) - (byRow.get(a)?.score ?? 0) ||
        (input.sort === 'recent'
          ? compare(b.importedAt, a.importedAt)
          : compare(a.title, b.title)) ||
        compare(a.collectionId, b.collectionId) ||
        compare(a.generationHash, b.generationHash) ||
        compare(a.id, b.id),
    );
    const offset = input.cursor?.offset ?? 0;
    if (offset > rows.length)
      fail('INVALID_KNOWLEDGE_CURSOR', 'Cursor is outside the search results.');
    const items = rows.slice(offset, offset + input.limit),
      next = offset + items.length;
    if (matches)
      for (const row of items) {
        const raw = matches.render(byRow.get(row)!);
        const provenance = pdf.get(raw.documentId);
        const hit = pageExcerpt(raw, provenance, input.query);
        const page = provenance?.(hit.excerptOffsetBytes, hit.excerptBytes).pdfSpans[0];
        const unmatchedIdentifiers = missingIdentifiers(input.query, hit.excerpt);
        row.match = {
          excerpt: hit.excerpt,
          score: hit.score,
          startLine: hit.excerptStartLine,
          endLine: hit.excerptEndLine,
          offsetBytes: hit.excerptOffsetBytes,
          bytesRead: hit.excerptBytes,
          ...(page ? { pageIndex: page.pageIndex } : {}),
          ...(unmatchedIdentifiers.length ? { unmatchedIdentifiers } : {}),
        };
      }
    return {
      items,
      total: rows.length,
      catalogHash,
      nextCursor: next < rows.length ? { catalogHash, offset: next } : null,
      searchScope: content
        ? 'all-registered-document-content'
        : 'all-registered-document-names-and-sources',
    };
  }
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  grant(taskId: string): UserKnowledgeGrant | null {
    return this.store.getRecord('user-knowledge-grant', taskId) ?? null;
  }
  list(raw: unknown): KnowledgeCollectionsPage {
    const { offset, limit } = ListKnowledgeCollectionsInputSchema.parse(raw);
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const summaries = this.store
      .listRecords<{ summary: KnowledgeSummary }>('knowledge-collection')
      .map((record) => KnowledgeSummarySchema.parse(record.summary))
      .sort(
        (a, b) =>
          compare(b.createdAt, a.createdAt) ||
          compare(a.id, b.id) ||
          compare(a.generationHash, b.generationHash),
      );
    const collections = summaries.slice(offset, offset + limit),
      next = offset + collections.length;
    return {
      collections,
      total: summaries.length,
      nextOffset: next < summaries.length ? next : null,
    };
  }
  summary(collectionId: string, generationHash: string, includePrivate = false): KnowledgeSummary {
    return registeredAttachmentCollection(this.store, collectionId, generationHash, includePrivate)
      .summary;
  }
  load(binding: Pick<KnowledgeBinding, 'collectionId' | 'generationHash'>) {
    const generation = loadKnowledgeGeneration(
      dirname(this.artifacts.directory),
      binding.generationHash,
    );
    if (generation.collectionId !== binding.collectionId)
      fail('KNOWLEDGE_SCOPE_MISMATCH', 'Generation belongs to a different collection');
    return generation;
  }
  validateRegistration(raw: unknown): KnowledgeSummary {
    const input = raw as { summary: unknown; catalog: unknown },
      summary = KnowledgeSummarySchema.parse(input.summary),
      catalog = expectedKnowledgeCatalog(),
      generation = this.load({ collectionId: summary.id, generationHash: summary.generationHash });
    if (canonicalJson(catalog) !== canonicalJson(input.catalog))
      fail('KNOWLEDGE_CATALOG_MISMATCH', 'Service catalog differs from the fixed approved tools');
    const expected = {
      id: generation.collectionId,
      label: generation.label,
      generationHash: summary.generationHash,
      previousGenerationHash: generation.previousGenerationHash,
      createdAt: generation.createdAt,
      documentCount: generation.documents.length,
      totalBytes: generation.totalBytes,
      excludedCount: generation.excludedCount,
      partial: generation.partial,
      profile: catalog.profile,
    };
    if (canonicalJson(expected) !== canonicalJson(summary))
      fail('KNOWLEDGE_SUMMARY_MISMATCH', 'Summary differs from immutable generation');
    verifySparseIndex(this.artifacts, generation);
    validatePdfKnowledgeGeneration(this.artifacts.directory, generation);
    return summary;
  }
  register(raw: unknown): KnowledgeSummary {
    const summary = this.validateRegistration(raw),
      catalog = expectedKnowledgeCatalog();
    const key = summary.id + ':' + summary.generationHash,
      existing = this.store.getRecord('knowledge-collection', key);
    if (existing && canonicalJson(existing) !== canonicalJson({ summary, catalog }))
      fail('KNOWLEDGE_REGISTRY_CONFLICT', 'Registered generation is immutable');
    this.store.putRecord('knowledge-collection', key, { summary, catalog });
    return summary;
  }
  binding(collectionId: string, generationHash: string): KnowledgeBinding {
    this.summary(collectionId, generationHash);
    const catalog = expectedKnowledgeCatalog();
    return { collectionId, generationHash, catalogHash: catalog.catalogHash };
  }
  validateBinding(raw: unknown): KnowledgeBinding {
    const binding = KnowledgeBindingSchema.parse(raw);
    this.summary(binding.collectionId, binding.generationHash, true);
    if (binding.catalogHash !== expectedKnowledgeCatalog().catalogHash)
      fail('KNOWLEDGE_CATALOG_MISMATCH', 'Frozen knowledge catalog is no longer supported');
    if (binding.documentIds) {
      const generation = this.load(binding);
      if (
        binding.documentIds.some(
          (id) => !generation.documents.some((document) => document.id === id),
        )
      )
        fail(
          'KNOWLEDGE_DOCUMENT_SCOPE_MISMATCH',
          'A document scope is outside the registered generation.',
        );
    }
    return binding;
  }
  resolveRegisteredDocument(input: KnowledgeTarget & { documentId: string }) {
    const summary = this.summary(input.collectionId, input.generationHash),
      generation = this.load(input),
      document = generation.documents.find((item) => item.id === input.documentId);
    if (!document)
      fail('KNOWLEDGE_DOCUMENT_NOT_FOUND', 'Document is not registered in this public generation.');
    return { summary, catalog: expectedKnowledgeCatalog(), document };
  }
  authorizedBindings(taskId: string, includeAttachments = true): KnowledgeBinding[] {
    if (!subagentCurrent(this.store, taskId)) return [];
    const parsed = TaskSchema.safeParse(this.store.getRecord('task', taskId));
    if (
      !parsed.success ||
      parsed.data.id !== taskId ||
      parsed.data.status === 'CANCELLED' ||
      this.store.getRecord<{ taskId: string }>('user-root', taskId)?.taskId !== taskId ||
      !parsed.data.allowedCapabilities.some(
        (name) => name === 'knowledge.read' || name === 'knowledge.search',
      )
    )
      return [];
    const task = parsed.data,
      bindings: KnowledgeBinding[] = [],
      primary = this.grant(taskId);
    const inherited = this.store.getRecord<{
      taskId: string;
      authorizationVersion: number;
      bindings: KnowledgeBinding[];
    }>('inherited-knowledge', taskId);
    const metadataBinding = (raw: unknown) => {
      const binding = KnowledgeBindingSchema.parse(raw);
      this.summary(binding.collectionId, binding.generationHash, true);
      if (binding.catalogHash !== expectedKnowledgeCatalog().catalogHash)
        fail('KNOWLEDGE_CATALOG_MISMATCH', 'Authorized knowledge tool profile differs.');
      return binding;
    };
    if (
      inherited?.taskId === taskId &&
      inherited.authorizationVersion === task.authorizationVersion
    )
      bindings.push(...inherited.bindings.map(metadataBinding));
    if (
      primary?.state === 'ACTIVE' &&
      primary.taskId === taskId &&
      primary.authorizationVersion === task.authorizationVersion
    )
      bindings.push(
        metadataBinding({
          collectionId: primary.collectionId,
          generationHash: primary.generationHash,
          catalogHash: primary.catalogHash,
        }),
      );
    const attachments = includeAttachments
      ? this.store.listTaskRecords<unknown>('task-attachment', taskId, 2002)
      : [];
    for (const raw of attachments) {
      const entry = AttachmentAssociationSchema.parse(raw);
      if (
        entry.taskId !== taskId ||
        entry.state !== 'ACTIVE' ||
        entry.authorizationVersion !== task.authorizationVersion
      )
        continue;
      for (const item of entry.items)
        bindings.push(metadataBinding({ ...item.binding, documentIds: [item.document.id] }));
    }
    const merged = new Map<string, KnowledgeBinding>();
    for (const binding of bindings) {
      const key = binding.collectionId + ':' + binding.generationHash,
        previous = merged.get(key);
      if (!previous) merged.set(key, binding);
      else if (previous.documentIds !== undefined && binding.documentIds === undefined)
        merged.set(key, binding);
      else if (previous.documentIds !== undefined && binding.documentIds !== undefined)
        merged.set(key, {
          ...binding,
          documentIds: [...new Set([...previous.documentIds, ...binding.documentIds])].sort(),
        });
    }
    return [...merged.values()].sort(
      (a, b) =>
        a.collectionId.localeCompare(b.collectionId) ||
        a.generationHash.localeCompare(b.generationHash),
    );
  }
  bindingAuthorized(taskId: string, raw: KnowledgeBinding): boolean {
    const binding = KnowledgeBindingSchema.parse(raw),
      current = this.authorizedBindings(taskId).find(
        (item) =>
          item.collectionId === binding.collectionId &&
          item.generationHash === binding.generationHash &&
          item.catalogHash === binding.catalogHash,
      );
    return (
      !!current &&
      (current.documentIds === undefined ||
        (binding.documentIds !== undefined &&
          binding.documentIds.every((id) => current.documentIds!.includes(id))))
    );
  }
  resolveTaskBinding(
    taskId: string,
    target?: KnowledgeTarget,
    documentId?: string,
    frozenBindings?: KnowledgeBinding[],
  ): KnowledgeBinding {
    const bindings = this.authorizedBindings(taskId);
    if (!target && bindings.length !== 1)
      fail('KNOWLEDGE_TARGET_REQUIRED', 'Select one exact authorized collection and generation.');
    const current = target
      ? bindings.find(
          (item) =>
            item.collectionId === target.collectionId &&
            item.generationHash === target.generationHash,
        )
      : bindings[0];
    if (!current)
      fail('KNOWLEDGE_SCOPE_DENIED', 'The selected knowledge target is not currently authorized.');
    let result = current;
    if (frozenBindings !== undefined) {
      const frozen = frozenBindings
        .map((item) => KnowledgeBindingSchema.parse(item))
        .find(
          (item) =>
            item.collectionId === current.collectionId &&
            item.generationHash === current.generationHash &&
            item.catalogHash === current.catalogHash,
        );
      if (!frozen)
        fail(
          'KNOWLEDGE_SCOPE_DENIED',
          'The selected target was not in the frozen capability scope.',
        );
      const ids =
        current.documentIds === undefined
          ? frozen.documentIds
          : frozen.documentIds === undefined
            ? current.documentIds
            : current.documentIds.filter((id) => frozen.documentIds!.includes(id));
      if (ids?.length === 0)
        fail('KNOWLEDGE_SCOPE_DENIED', 'Current and frozen document scopes do not intersect.');
      result = ids === undefined ? current : { ...current, documentIds: ids };
    }
    if (documentId && result.documentIds && !result.documentIds.includes(documentId))
      fail('KNOWLEDGE_SCOPE_DENIED', 'This document is outside the authorized scope.');
    return result;
  }
  private scopedDocument(raw: unknown) {
    const input = GetKnowledgeDocumentInputSchema.parse(raw);
    let preparedDocument: unknown;
    if (input.scope.kind === 'TASK') {
      const task = TaskSchema.safeParse(this.store.getRecord('task', input.scope.taskId)),
        root = this.store.getRecord<{ taskId: string }>('user-root', input.scope.taskId);
      if (
        !task.success ||
        task.data.id !== input.scope.taskId ||
        root?.taskId !== input.scope.taskId ||
        task.data.status === 'CANCELLED' ||
        task.data.authorizationVersion !== input.scope.expectedAuthorizationVersion ||
        !task.data.allowedCapabilities.includes('knowledge.read')
      )
        fail(
          'KNOWLEDGE_SCOPE_DENIED',
          'The task no longer has this exact knowledge-read authority',
        );
      try {
        this.resolveTaskBinding(input.scope.taskId, input, input.documentId);
      } catch (error) {
        if (error instanceof HoraeError)
          fail(
            'KNOWLEDGE_SCOPE_DENIED',
            'The task no longer has this exact knowledge-read authority: ' + error.message,
          );
        throw error;
      }
    } else if (input.scope.kind === 'ATTACHMENT') {
      const scope = input.scope;
      const manifest = loadPreparedAttachmentManifest(this.store, this.artifacts, scope),
        item = manifest.items.find((entry) => entry.id === scope.itemId);
      if (
        !item ||
        item.binding.collectionId !== input.collectionId ||
        item.binding.generationHash !== input.generationHash ||
        item.document.id !== input.documentId
      )
        fail('KNOWLEDGE_SCOPE_DENIED', 'The prepared attachment does not match this document.');
      preparedDocument = item.document;
      const index = this.store.getRecord<{ requestId: string; manifestHash: string }>(
        'attachment-generation-index',
        input.collectionId + ':' + input.generationHash,
      );
      if (
        index &&
        (index.requestId !== scope.requestId || index.manifestHash !== scope.manifestHash)
      )
        fail(
          'KNOWLEDGE_SCOPE_DENIED',
          'The private document belongs to another attachment preparation.',
        );
      this.summary(input.collectionId, input.generationHash, true);
    } else {
      this.summary(input.collectionId, input.generationHash);
    }
    const generation = this.load(input),
      document = generation.documents.find((item) => item.id === input.documentId);
    if (!document)
      fail('KNOWLEDGE_DOCUMENT_NOT_FOUND', 'Document is not registered in this generation');
    if (input.scope.kind === 'ATTACHMENT') {
      if (!preparedDocument || canonicalJson(preparedDocument) !== canonicalJson(document))
        fail(
          'KNOWLEDGE_SCOPE_DENIED',
          'The attachment document metadata differs from its immutable generation.',
        );
    }
    return { input, document };
  }
  document(raw: unknown) {
    const { input, document } = this.scopedDocument(raw);
    return { ...document, collectionId: input.collectionId, generationHash: input.generationHash };
  }
  documentTextPage(raw: unknown): KnowledgeDocumentTextPage {
    const input = GetKnowledgeDocumentTextPageInputSchema.parse(raw);
    const { document } = this.scopedDocument({
      collectionId: input.collectionId,
      generationHash: input.generationHash,
      documentId: input.documentId,
      scope: input.scope,
    });
    const pdf =
      document.mediaType === 'application/pdf'
        ? validatePdfKnowledgeDocument(this.artifacts.directory, document, {
            verifyOriginal: false,
            verifyPageArtifacts: false,
          })
        : null;
    const bytes = pdf?.bytes ?? this.artifacts.read(document.artifactHash, document.size);
    if (bytes.length !== document.size)
      fail('KNOWLEDGE_DOCUMENT_MISMATCH', 'Document size differs');
    const full = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (full.includes('\0')) fail('INVALID_KNOWLEDGE_TEXT', 'Document is not supported UTF-8 text');
    const page = input.pageIndex === undefined ? null : pdf?.manifest.pages[input.pageIndex];
    if (input.pageIndex !== undefined && !page)
      fail('KNOWLEDGE_PDF_PAGE_NOT_FOUND', 'Physical PDF page is unavailable for this document');
    const start = page?.startBytes ?? 0,
      limit = page?.endBytes ?? bytes.length,
      offset = input.offsetBytes;
    if (
      offset < start ||
      offset > limit ||
      (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80)
    )
      fail('INVALID_KNOWLEDGE_OFFSET', 'Use an exact UTF-8 byte boundary within the selected page');
    let end = Math.min(limit, offset + input.maxBytes);
    while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    if (offset < limit && end === offset)
      fail('KNOWLEDGE_READ_WINDOW_TOO_SMALL', 'The next UTF-8 character does not fit');
    const content = bytes.subarray(offset, end);
    return KnowledgeDocumentTextPageSchema.parse({
      collectionId: input.collectionId,
      generationHash: input.generationHash,
      documentId: document.id,
      artifactHash: document.artifactHash,
      totalBytes: bytes.length,
      offsetBytes: offset,
      bytesRead: content.length,
      nextOffsetBytes: end < limit ? end : null,
      content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content),
      contentHash: createHash('sha256').update(content).digest('hex'),
      encoding: 'utf8',
      ...(pdf && document.mediaType === 'application/pdf'
        ? getPdfTextProvenance(pdf.manifest, document.origin, offset, content.length)
        : {}),
    });
  }
  pdfPageDescriptor(raw: unknown) {
    const input = GetKnowledgePdfPageInputSchema.parse(raw);
    const { document } = this.scopedDocument({
      collectionId: input.collectionId,
      generationHash: input.generationHash,
      documentId: input.documentId,
      scope: input.scope,
    });
    if (document.mediaType !== 'application/pdf')
      fail('KNOWLEDGE_NOT_PDF', 'Document has no registered PDF origin');
    const { manifest } = validatePdfKnowledgeDocument(this.artifacts.directory, document, {
      verifyOriginal: false,
      verifyPageArtifacts: false,
    });
    const page = manifest.pages[input.pageIndex];
    if (!page) fail('KNOWLEDGE_PDF_PAGE_NOT_FOUND', 'Physical page is outside this frozen PDF');
    return {
      collectionId: input.collectionId,
      generationHash: input.generationHash,
      documentId: document.id,
      originalHash: manifest.originalHash,
      originalSize: manifest.originalSize,
      extractionHash: document.origin.extractionHash,
      pageIndex: page.pageIndex,
      pageCount: manifest.pageCount,
      ...(page.pageLabel === undefined ? {} : { pageLabel: page.pageLabel }),
      extractionStatus: page.status,
      ...(page.recognition && { recognition: page.recognition }),
      textRange: {
        startBytes: page.startBytes,
        endBytes: page.endBytes,
        textArtifactHash: page.textArtifactHash,
      },
    };
  }
  page(raw: unknown): KnowledgeCollectionPage {
    const input = GetKnowledgeCollectionInputSchema.parse(raw),
      summary = this.summary(input.collectionId, input.generationHash),
      generation = this.load(input);
    const start = input.afterDocumentId
      ? generation.documents.findIndex((d) => d.id === input.afterDocumentId) + 1
      : 0;
    if (input.afterDocumentId && start === 0)
      fail('INVALID_KNOWLEDGE_CURSOR', 'Document cursor is outside this generation');
    const documents = generation.documents.slice(start, start + input.limit),
      hasMore = start + documents.length < generation.documents.length;
    return {
      summary,
      documents,
      nextAfterDocumentId: hasMore ? documents.at(-1)!.id : null,
      hasMore,
    };
  }
  bounds(binding: KnowledgeBinding, call: KnowledgeToolCall) {
    this.validateBinding(binding);
    const generation = this.load(binding);
    const documents = generation.documents.filter(
      (document) => !binding.documentIds || binding.documentIds.includes(document.id),
    );
    const selected =
      call.name === 'knowledge.search'
        ? documents
        : documents.filter((document) => document.id === call.arguments.documentId);
    const extra =
      generation.version === 2
        ? PDF_LIMITS.inputManifestBytes +
          selected.filter((document) => document.mediaType === 'application/pdf').length *
            PDF_LIMITS.manifestBytes
        : 0;
    return {
      indexed: !!generation.sparseIndex,
      maxResultBytes: 32768,
      maxScannedBytes:
        call.name === 'knowledge.search'
          ? documents.reduce((sum, document) => sum + document.size, 0) + extra
          : (documents.find((d) => d.id === call.arguments.documentId)?.size ?? 0) + extra,
      maxWrittenBytes: 0,
    };
  }
  verifyResult(
    binding: KnowledgeBinding,
    call: KnowledgeToolCall,
    raw: unknown,
    ranking?: KnowledgeRanking,
  ) {
    this.validateBinding(binding);
    const result = KnowledgeToolResultSchema.parse(raw);
    const bounds = this.bounds(binding, call);
    if (
      result.collectionId !== binding.collectionId ||
      result.generationHash !== binding.generationHash ||
      result.scannedBytes > bounds.maxScannedBytes
    )
      fail('INVALID_KNOWLEDGE_RESULT', 'Result differs from frozen generation or allocation');
    if (result.payload.kind === 'error' && result.payload.code === 'KNOWLEDGE_SERVICE_ERROR') {
      if (
        result.status !== 'ERROR' ||
        result.sourceRefs.length ||
        result.truncated ||
        result.nextCursor !== null ||
        result.nextOffsetBytes !== null ||
        result.scannedBytes !== bounds.maxScannedBytes
      )
        fail(
          'INVALID_KNOWLEDGE_RESULT',
          'Service failure must carry no source conclusion and conservatively settle its scan allocation',
        );
      return result;
    }
    return validateKnowledgeResult(
      dirname(this.artifacts.directory),
      binding,
      call,
      result,
      ranking ?? 'legacy',
    );
  }
  referenced(hash: string): boolean {
    for (const record of this.store.listRecords<{ summary: KnowledgeSummary }>(
      'knowledge-collection',
    )) {
      if (record.summary.generationHash === hash) return true;
      if (
        this.load({
          collectionId: record.summary.id,
          generationHash: record.summary.generationHash,
        }).documents.some((d) => d.artifactHash === hash)
      )
        return true;
    }
    return false;
  }
}
