import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { constants, openSync, closeSync, fstatSync, lstatSync, readFileSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { canonicalJson } from '../../contracts/src/canonical-json.js';
import { ArtifactStore, MAX_ARTIFACT_BYTES } from '../../storage/src/artifacts.js';
import { importProjectSnapshot, loadProjectManifest } from '../../projects/src/index.js';
import type { ProjectSnapshotSummary } from '../../contracts/src/project.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
  KnowledgeToolCallSchema,
  KnowledgeToolResultSchema,
  KnowledgeBindingSchema,
  KNOWLEDGE_PROFILE,
  KNOWLEDGE_LIMITS,
  type KnowledgeGeneration,
  type KnowledgeRanking,
  type KnowledgeSummary,
  type KnowledgeToolCall,
  type KnowledgeToolResult,
  type KnowledgeBinding,
} from '../../contracts/src/knowledge.js';
import { getExpectedKnowledgeCatalog } from './catalog.js';
import {
  BLOCK_INDEX_VERSION,
  CHUNKER_VERSION,
  LEGACY_CHUNKER_VERSION,
  PREVIOUS_BLOCK_INDEX_VERSION,
  lexicalTokens,
  countNewlines,
  splitTextBlocks,
  BlockRanking,
  type SearchBlockInput,
} from './text-blocks.js';
import { unpackBlock } from './postings.js';
import { documentContinuation, missingIdentifiers, pageExcerpt } from './evidence-window.js';
import {
  buildSparseIndex,
  grantedIndex,
  SparseReader,
  emptyDiagnostics,
  type IndexDiagnostics,
} from './sparse-index.js';
import {
  validatePdfKnowledgeDocument,
  pdfRangeLookup,
  validatePdfKnowledgeGeneration,
} from './pdf-generation.js';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
/** Read-only CAS access. The service is given the artifacts directory, never a database path or credential. */
export function readKnowledgeArtifact(
  artifactsDirectory: string,
  hash: string,
  maximum = MAX_ARTIFACT_BYTES,
): Buffer {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('INVALID_KNOWLEDGE_HASH');
  const path = join(artifactsDirectory, hash),
    stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('UNSAFE_KNOWLEDGE_ARTIFACT');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.size > maximum || maximum > MAX_ARTIFACT_BYTES)
      throw new Error('INVALID_KNOWLEDGE_ARTIFACT');
    const bytes = readFileSync(fd);
    if (sha(bytes) !== hash) throw new Error('CORRUPT_KNOWLEDGE_ARTIFACT');
    return bytes;
  } finally {
    closeSync(fd);
  }
}
export function loadKnowledgeGenerationFromArtifacts(
  artifactsDirectory: string,
  generationHash: string,
  onPdfMetadataRead?: (bytes: number) => void,
): KnowledgeGeneration {
  const generation = KnowledgeGenerationSchema.parse(
    JSON.parse(readKnowledgeArtifact(artifactsDirectory, generationHash).toString('utf8')),
  );
  for (const doc of generation.documents)
    if (doc.id !== sha(doc.path)) throw new Error('KNOWLEDGE_DOCUMENT_ID_MISMATCH');
  const metadata = validatePdfKnowledgeGeneration(artifactsDirectory, generation, {
    metadataOnly: true,
  });
  onPdfMetadataRead?.(metadata.scannedBytes);
  return generation;
}
export function loadKnowledgeGeneration(
  dataDir: string,
  generationHash: string,
): KnowledgeGeneration {
  return loadKnowledgeGenerationFromArtifacts(join(dataDir, 'artifacts'), generationHash);
}
export function createKnowledgeGeneration(
  dataDir: string,
  source: ProjectSnapshotSummary,
  collection: { id: string; label: string },
  previousGenerationHash: string | null = null,
): KnowledgeSummary {
  const store = new ArtifactStore(dataDir);
  try {
    const manifest = loadProjectManifest(dataDir, source);
    const previous = previousGenerationHash
      ? loadKnowledgeGeneration(dataDir, previousGenerationHash)
      : undefined;
    if (previous && previous.collectionId !== collection.id)
      throw new Error('KNOWLEDGE_COLLECTION_MISMATCH');
    let omitted = 0;
    const documents: KnowledgeGeneration['documents'] = [];
    for (const entry of manifest.entries) {
      const extension = extname(entry.path).toLowerCase();
      if (!['.md', '.markdown', '.txt'].includes(extension)) {
        omitted++;
        continue;
      }
      const bytes = store.read(entry.artifactHash);
      if (bytes.length !== entry.size) throw new Error('KNOWLEDGE_DOCUMENT_SIZE_MISMATCH');
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      if (text.includes('\0')) throw new Error('INVALID_KNOWLEDGE_TEXT');
      const title = (/^#{1,6}\s+(.+)$/m.exec(text)?.[1] ?? basename(entry.path)).slice(0, 256);
      documents.push({
        id: sha(entry.path),
        path: entry.path,
        title,
        artifactHash: entry.artifactHash,
        size: entry.size,
        mediaType: extension === '.txt' ? 'text/plain' : 'text/markdown',
        provenance: 'user-imported-text',
        extractor: 'utf8-identity-v1',
      });
    }
    if (!documents.length) throw new Error('KNOWLEDGE_TEXT_REQUIRED');
    const generation = KnowledgeGenerationSchema.parse({
      version: 1,
      kind: 'knowledge-generation',
      collectionId: collection.id,
      label: collection.label,
      createdAt: new Date().toISOString(),
      previousGenerationHash,
      sourceManifestHash: source.manifestHash,
      consistency: 'per-file-capture',
      indexVersion: BLOCK_INDEX_VERSION,
      sparseIndex: buildSparseIndex(store, documents, previous?.sparseIndex),
      documents,
      totalBytes: documents.reduce((n, d) => n + d.size, 0),
      excludedCount: source.excludedCount + omitted,
      partial: source.partial || omitted > 0,
    });
    const artifact = store.put(canonicalJson(generation));
    return KnowledgeSummarySchema.parse({
      id: collection.id,
      label: generation.label,
      generationHash: artifact.hash,
      previousGenerationHash,
      createdAt: generation.createdAt,
      documentCount: documents.length,
      totalBytes: generation.totalBytes,
      excludedCount: generation.excludedCount,
      partial: generation.partial,
      profile: KNOWLEDGE_PROFILE,
    });
  } finally {
    store.close();
  }
}
export async function importKnowledgeCollection(
  dataDir: string,
  rootPath: string,
  label: string,
): Promise<KnowledgeSummary> {
  const source = await importProjectSnapshot(dataDir, rootPath, { label });
  return createKnowledgeGeneration(dataDir, source.summary, { id: randomUUID(), label });
}
/** Deterministic read-only retrieval over a published generation. */
export class KnowledgeCorpus {
  readonly generation: KnowledgeGeneration;
  private readonly metadataScannedBytes: number;
  private readonly reader = new SparseReader();
  private diagnostics = emptyDiagnostics();
  get indexDiagnostics(): Readonly<IndexDiagnostics> {
    return { ...this.diagnostics };
  }
  constructor(
    readonly artifactsDirectory: string,
    readonly generationHash: string,
    documentIds?: string[],
    private readonly ranking: KnowledgeRanking | 'legacy' = 'standard-v1',
    private readonly verifyAllSources = false,
  ) {
    let metadata = 0;
    this.generation = loadKnowledgeGenerationFromArtifacts(
      artifactsDirectory,
      generationHash,
      (bytes) => {
        metadata = bytes;
      },
    );
    if (documentIds !== undefined) {
      const ids = KnowledgeBindingSchema.shape.documentIds.parse(documentIds)!;
      const allowed = new Set(ids);
      const documents = this.generation.documents.filter((document) => allowed.has(document.id));
      if (documents.length !== allowed.size) throw new Error('KNOWLEDGE_DOCUMENT_SCOPE_MISMATCH');
      this.generation = {
        ...this.generation,
        documents,
        ...(this.generation.sparseIndex
          ? { sparseIndex: grantedIndex(this.generation.sparseIndex, documents) }
          : {}),
        totalBytes: documents.reduce((sum, document) => sum + document.size, 0),
      } as KnowledgeGeneration;
    }
    this.metadataScannedBytes = metadata;
  }
  private read(document: KnowledgeGeneration['documents'][number]) {
    const pdf =
      document.mediaType === 'application/pdf'
        ? validatePdfKnowledgeDocument(this.artifactsDirectory, document, {
            verifyOriginal: false,
            verifyPageArtifacts: false,
          })
        : null;
    const bytes =
      pdf?.bytes ??
      readKnowledgeArtifact(this.artifactsDirectory, document.artifactHash, document.size);
    if (bytes.length !== document.size) throw new Error('KNOWLEDGE_DOCUMENT_SIZE_MISMATCH');
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error('INVALID_KNOWLEDGE_TEXT');
    return {
      bytes,
      extraScannedBytes: pdf?.manifestBytes ?? 0,
      provenance:
        pdf && document.mediaType === 'application/pdf'
          ? pdfRangeLookup(pdf.manifest, document.origin)
          : undefined,
    };
  }
  get chunkerVersion() {
    return this.generation.sparseIndex ? CHUNKER_VERSION : LEGACY_CHUNKER_VERSION;
  }
  private get blockVersion() {
    // Shared generations carry no task mode. v1 has its own document-only scoring path.
    const version = this.generation.indexVersion;
    const enhanced =
      this.ranking === 'legacy'
        ? version === BLOCK_INDEX_VERSION
        : this.ranking !== 'standard-v1' && version !== 'unicode-bm25-v1';
    return enhanced ? BLOCK_INDEX_VERSION : PREVIOUS_BLOCK_INDEX_VERSION;
  }
  validateQuery(query: string) {
    const terms = new Set(lexicalTokens(query, this.blockVersion));
    if (terms.size === 0 || terms.size > 64) throw new Error('INVALID_QUERY');
  }
  /** A deterministic representative for each distinct nonblank embedding input.
   * Offsets and document aliases are rejoined only within the authorized corpus. */
  indexBlocks(query: string) {
    this.validateQuery(query);
    const seen = new Set<string>();
    const visited = new Set<string>();
    return this.generation.documents.flatMap((doc) => {
      if (visited.has(doc.artifactHash)) return [];
      visited.add(doc.artifactHash);
      const source = this.read(doc);
      return splitTextBlocks(source.bytes, doc.artifactHash, this.chunkerVersion).flatMap(
        ({ blockId, artifactHash, contentHash, offsetBytes, lengthBytes }) => {
          if (seen.has(contentHash)) return [];
          const text = source.bytes.toString('utf8', offsetBytes, offsetBytes + lengthBytes);
          if (!text.trim()) return [];
          seen.add(contentHash);
          return [
            {
              blockId,
              artifactHash,
              contentHash,
              offsetBytes,
              lengthBytes,
              wireBytes: Buffer.byteLength(JSON.stringify(text)),
            },
          ];
        },
      );
    });
  }
  /** Add a registered generation to one library-wide scoring pass. The generation
   * namespace keeps repeated document ids and PDF provenance separate. */
  contributeLibrary(
    ranking: BlockRanking,
    mediaType?: KnowledgeGeneration['documents'][number]['mediaType'],
  ) {
    return this.contribute(ranking, BLOCK_INDEX_VERSION, true, this.generationHash + ':', mediaType)
      .provenance;
  }
  private contribute(
    ranking: BlockRanking,
    indexVersion: typeof BLOCK_INDEX_VERSION | typeof PREVIOUS_BLOCK_INDEX_VERSION,
    documentsOnly: boolean,
    namespace = '',
    mediaType?: KnowledgeGeneration['documents'][number]['mediaType'],
    documentContext = false,
  ) {
    const directory: Omit<SearchBlockInput, 'text'>[] = [];
    const extend = documentsOnly && (namespace !== '' || documentContext);
    const provenance = new Map<string, ReturnType<typeof pdfRangeLookup>>();
    this.diagnostics = emptyDiagnostics();
    const indexed = this.reader.lookup(
      this.generation,
      (hash, size) => readKnowledgeArtifact(this.artifactsDirectory, hash, size),
      ranking.terms,
      indexVersion,
      this.diagnostics,
    );
    // Keep the conservative source-byte charge stable across cache hits, fallback
    // and independent verification. Diagnostics distinguish actual source reads.
    let scannedBytes = this.metadataScannedBytes + this.generation.totalBytes;
    for (const doc of this.generation.documents) {
      if (mediaType && doc.mediaType !== mediaType) continue;
      const meta = { documentId: namespace + doc.id, path: doc.path, title: doc.title };
      let loaded: ReturnType<KnowledgeCorpus['read']> | undefined;
      const read = () => {
        if (!loaded) {
          loaded = this.read(doc);
          this.diagnostics.sourceBytesRead += doc.size;
          scannedBytes += loaded.extraScannedBytes;
          if (loaded.provenance) provenance.set(meta.documentId, loaded.provenance);
        }
        return loaded.bytes;
      };
      const hit = indexed.get(doc.artifactHash);
      if (!hit) {
        this.diagnostics.scannedSources++;
        const bytes = read();
        const split = splitTextBlocks(bytes, doc.artifactHash, this.chunkerVersion);
        for (const [i, block] of split.entries()) {
          const entry = { ...block, ...meta };
          if (!documentsOnly) directory.push(entry);
          const text = bytes.toString(
            'utf8',
            block.offsetBytes,
            block.offsetBytes + block.lengthBytes,
          );
          const continuation =
            extend && block.lengthBytes <= 256
              ? documentContinuation(ranking.query, block, text, bytes, (step) => split[i + step])
              : '';
          ranking.scan({ ...entry, text, ...(continuation ? { continuation } : {}) });
        }
        continue;
      }
      this.diagnostics.indexedSources++;
      if (this.verifyAllSources || (!namespace && doc.mediaType === 'application/pdf')) read();
      const { source, matches } = hit;
      const current = indexVersion === BLOCK_INDEX_VERSION;
      ranking.include(
        source.blocks.length,
        current ? source.length : source.oldLength,
        meta.documentId,
      );
      for (let i = 0; i < source.blocks.length; i++) {
        const tf = matches.get(source.first + i);
        if (!tf && documentsOnly) continue;
        const entry = { ...unpackBlock(source, i), ...meta };
        if (!documentsOnly) directory.push(entry);
        if (!tf) continue;
        const bytes = read().subarray(entry.offsetBytes, entry.offsetBytes + entry.lengthBytes);
        if (bytes.length !== entry.lengthBytes || sha(bytes) !== entry.contentHash)
          throw Error('SPARSE_INDEX_BLOCK_MISMATCH');
        const text = bytes.toString('utf8');
        const continuation =
          extend && bytes.length <= 256
            ? documentContinuation(ranking.query, entry, text, read(), (step) =>
                i + step < source.blocks.length ? unpackBlock(source, i + step) : undefined,
              )
            : '';
        ranking.match(
          { ...entry, text, ...(continuation ? { continuation } : {}) },
          tf,
          source.blocks[i]![current ? 11 : 10],
        );
      }
    }
    this.diagnostics.candidateBlocks = ranking.candidateCount;
    return { directory, provenance, scannedBytes };
  }
  /** Statistics are computed only over this corpus's authorized documents. */
  searchBlocks(query: string, documentsOnly = false, maxHits = Infinity, offset = 0) {
    const { ranked, render, ...result } = this.prepareSearch(query, documentsOnly);
    return {
      ...result,
      hits: ranked.slice(offset, offset + maxHits).map(render),
      totalMatches: ranked.length,
    };
  }
  /** Keep candidate text local to this request. Render evidence only after
   * ranking, fusion, deduplication and the requested page have been selected. */
  prepareSearch(query: string, documentsOnly = false, documentContext = false) {
    const indexVersion = this.blockVersion;
    const ranking = new BlockRanking(query, indexVersion, {
      retainResearchTerms: this.ranking.startsWith('research-'),
      naturalQueries: this.ranking === 'research-v2' || this.ranking === 'research-v3',
      fields: this.ranking === 'standard-v2' || this.ranking === 'research-v3',
      legacyOffsets:
        !this.generation.sparseIndex &&
        this.ranking !== 'standard-v2' &&
        this.ranking !== 'research-v3',
    });
    const { directory, provenance, scannedBytes } = this.contribute(
      ranking,
      indexVersion,
      documentsOnly,
      '',
      undefined,
      documentContext && (this.ranking === 'standard-v2' || this.ranking === 'research-v3'),
    );
    const { ranked, render } = ranking.ranked(documentsOnly);
    const trimPage = this.ranking === 'standard-v2' || this.ranking === 'research-v3';
    return {
      indexVersion,
      scannedBytes,
      ranked,
      render(match: (typeof ranked)[number]) {
        const raw = render(match);
        const h = trimPage ? pageExcerpt(raw, provenance.get(raw.documentId), query) : raw;
        return {
          ...h,
          ...(provenance.get(h.documentId)?.(h.excerptOffsetBytes, h.excerptBytes) ?? {}),
        };
      },
      blocks: directory.map((block) => ({
        ...block,
        ...(provenance.get(block.documentId)?.(block.offsetBytes, block.lengthBytes) ?? {}),
      })),
    };
  }
  execute(raw: KnowledgeToolCall): KnowledgeToolResult {
    const call = KnowledgeToolCallSchema.parse(raw),
      g = this.generation;
    const base = {
      collectionId: g.collectionId,
      generationHash: this.generationHash,
      status: 'OK' as const,
      truncated: false,
      nextCursor: null as number | null,
      nextOffsetBytes: null as number | null,
      scannedBytes: 0,
      sourceRefs: [] as KnowledgeToolResult['sourceRefs'],
    };
    const error = (code: string, message: string, scannedBytes = this.metadataScannedBytes) =>
      KnowledgeToolResultSchema.parse({
        ...base,
        status: 'ERROR',
        scannedBytes,
        payload: { kind: 'error', code, message },
      });
    if (call.name === 'knowledge.read') {
      const doc = g.documents.find((d) => d.id === call.arguments.documentId);
      if (!doc)
        return error(
          'DOCUMENT_NOT_FOUND',
          'Document is not a member of the authorized knowledge generation.',
        );
      const { bytes, provenance, extraScannedBytes } = this.read(doc),
        offset = call.arguments.offsetBytes;
      const scannedBytes = doc.size + this.metadataScannedBytes + extraScannedBytes;
      if (offset > bytes.length || (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80))
        return error(
          'INVALID_OFFSET',
          'Use a byte boundary from the preceding page.',
          scannedBytes,
        );
      let end = Math.min(bytes.length, offset + call.arguments.maxBytes);
      while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
      if (end === offset && offset < bytes.length)
        return error(
          'READ_WINDOW_TOO_SMALL',
          'The read window must contain the next UTF-8 character.',
          scannedBytes,
        );
      const startLine = 1 + countNewlines(bytes, offset);
      const render = () => {
        const content = bytes.subarray(offset, end).toString('utf8');
        const source = {
          documentId: doc.id,
          path: doc.path,
          artifactHash: doc.artifactHash,
          offsetBytes: offset,
          bytesRead: end - offset,
          startLine,
          endLine: startLine + (content.match(/\n/g)?.length ?? 0),
          ...provenance?.(offset, end - offset),
        };
        return {
          ...base,
          scannedBytes,
          truncated: end < bytes.length,
          nextOffsetBytes: end < bytes.length ? end : null,
          sourceRefs: [source],
          payload: {
            kind: 'read' as const,
            totalBytes: bytes.length,
            content,
            encoding: 'utf8' as const,
            ...source,
          },
        };
      };
      let result = render();
      if (provenance) {
        while (Buffer.byteLength(canonicalJson(result)) > KNOWLEDGE_LIMITS.resultBytes) {
          end = offset + Math.floor((end - offset) / 2);
          while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
          if (end === offset && offset < bytes.length)
            return error(
              'READ_WINDOW_TOO_SMALL',
              'PDF page provenance exceeds the bounded read result.',
              scannedBytes,
            );
          result = render();
        }
      }
      return KnowledgeToolResultSchema.parse(result);
    }
    const terms = [...new Set(lexicalTokens(call.arguments.query, this.blockVersion))];
    if (!terms.length || terms.length > 64)
      return error('INVALID_QUERY', 'Use one to 64 searchable words or CJK bigrams.');
    if (g.indexVersion !== 'unicode-bm25-v1') {
      const result = this.prepareSearch(call.arguments.query, true, true);
      const totalMatches = result.ranked.length;
      const hits = result.ranked
        .slice(call.arguments.cursor, call.arguments.cursor + call.arguments.limit)
        .map(result.render);
      if (call.arguments.cursor > totalMatches)
        return error(
          'INVALID_CURSOR',
          'Search cursor is outside the current query results.',
          result.scannedBytes,
        );
      const selected: typeof hits = [];
      const constraints = (excerpt: string) => {
        if (this.ranking !== 'standard-v2' && this.ranking !== 'research-v3') return {};
        const unmatchedIdentifiers = missingIdentifiers(call.arguments.query, excerpt);
        return unmatchedIdentifiers.length ? { unmatchedIdentifiers } : {};
      };
      let next = call.arguments.cursor;
      const pdf = (h: (typeof hits)[number]) =>
        'origin' in h
          ? {
              origin: h.origin,
              pdfSpans: h.pdfSpans,
              includesSyntheticSeparator: h.includesSyntheticSeparator,
            }
          : {};
      const render = () => ({
        ...base,
        scannedBytes: result.scannedBytes,
        truncated: next < totalMatches,
        nextCursor: next < totalMatches ? next : null,
        sourceRefs: selected.map((h) => ({
          documentId: h.documentId,
          path: h.path,
          artifactHash: h.artifactHash,
          offsetBytes: h.excerptOffsetBytes,
          bytesRead: h.excerptBytes,
          startLine: h.excerptStartLine,
          endLine: h.excerptEndLine,
          ...pdf(h),
        })),
        payload: {
          kind: 'search' as const,
          query: call.arguments.query,
          totalMatches,
          hits: selected.map((h) => ({
            documentId: h.documentId,
            path: h.path,
            title: h.title,
            artifactHash: h.artifactHash,
            score: h.score,
            excerpt: h.excerpt,
            ...constraints(h.excerpt),
            startLine: h.excerptStartLine,
            endLine: h.excerptEndLine,
            ...pdf(h),
          })),
        },
      });
      while (selected.length < hits.length) {
        selected.push(hits[selected.length]!);
        next++;
        if (Buffer.byteLength(canonicalJson(render())) > KNOWLEDGE_LIMITS.resultBytes) {
          selected.pop();
          next--;
          break;
        }
      }
      if (next === call.arguments.cursor && next < totalMatches)
        throw new Error('KNOWLEDGE_RESULT_LIMIT');
      return KnowledgeToolResultSchema.parse(render());
    }
    const termSet = new Set(terms),
      df = new Map(terms.map((t) => [t, 0]));
    let totalLength = 0;
    let extraScanned = this.metadataScannedBytes;
    const rows = g.documents.map((doc) => {
      const { bytes, provenance, extraScannedBytes } = this.read(doc);
      const text = bytes.toString('utf8');
      extraScanned += extraScannedBytes;
      let length = 0;
      const tf = new Map<string, number>();
      for (const token of lexicalTokens(text)) {
        length++;
        if (termSet.has(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
      }
      for (const term of tf.keys()) df.set(term, df.get(term)! + 1);
      totalLength += length;
      const firstLine = text
        .split('\n')
        .findIndex((line) => [...lexicalTokens(line)].some((t) => termSet.has(t)));
      const line = firstLine < 0 ? '' : text.split('\n')[firstLine]!;
      const excerpt = line.slice(0, 512).replace(/[\uD800-\uDBFF]$/u, '');
      const lineOffset =
        firstLine < 0
          ? 0
          : Buffer.byteLength(text.split('\n').slice(0, firstLine).join('\n')) +
            (firstLine > 0 ? 1 : 0);
      return {
        doc,
        length,
        tf,
        excerpt,
        line: firstLine + 1,
        pdf: provenance?.(lineOffset, Buffer.byteLength(excerpt)),
      };
    });
    const average = totalLength / Math.max(1, rows.length);
    const hits = rows
      .filter((r) => r.tf.size)
      .map((row) => ({
        documentId: row.doc.id,
        path: row.doc.path,
        title: row.doc.title,
        artifactHash: row.doc.artifactHash,
        score: terms.reduce((n, t) => {
          const tf = row.tf.get(t) ?? 0;
          if (!tf) return n;
          const freq = df.get(t)!;
          return (
            n +
            (Math.log(1 + (rows.length - freq + 0.5) / (freq + 0.5)) * tf * 2.2) /
              (tf + 1.2 * (0.25 + (0.75 * row.length) / Math.max(average, 1)))
          );
        }, 0),
        excerpt: row.excerpt,
        startLine: row.line,
        endLine: row.line,
        ...(row.pdf ?? {}),
      }))
      .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (call.arguments.cursor > hits.length)
      return error(
        'INVALID_CURSOR',
        'Search cursor is outside the current query results.',
        g.totalBytes + extraScanned,
      );
    const selected: typeof hits = [];
    let next = call.arguments.cursor;
    const render = () => ({
      ...base,
      scannedBytes: g.totalBytes + extraScanned,
      truncated: next < hits.length,
      nextCursor: next < hits.length ? next : null,
      sourceRefs: selected.map((h) => ({
        documentId: h.documentId,
        path: h.path,
        artifactHash: h.artifactHash,
        startLine: h.startLine,
        endLine: h.endLine,
        ...('origin' in h
          ? {
              origin: h.origin,
              pdfSpans: h.pdfSpans,
              includesSyntheticSeparator: h.includesSyntheticSeparator,
            }
          : {}),
      })),
      payload: {
        kind: 'search' as const,
        query: call.arguments.query,
        totalMatches: hits.length,
        hits: selected,
      },
    });
    while (next < hits.length && selected.length < call.arguments.limit) {
      selected.push(hits[next]!);
      next++;
      if (Buffer.byteLength(canonicalJson(render())) > KNOWLEDGE_LIMITS.resultBytes) {
        selected.pop();
        next--;
        break;
      }
    }
    if (next === call.arguments.cursor && next < hits.length)
      throw new Error('KNOWLEDGE_RESULT_LIMIT');
    return KnowledgeToolResultSchema.parse(render());
  }
}

/** Full deterministic evidence verification; its local validation I/O is separate from tool scannedBytes. */
export function validateKnowledgeResult(
  dataDir: string,
  rawBinding: KnowledgeBinding,
  rawCall: KnowledgeToolCall,
  candidate: unknown,
  ranking: KnowledgeRanking | 'legacy' = 'standard-v1',
): KnowledgeToolResult {
  const binding = KnowledgeBindingSchema.parse(rawBinding),
    call = KnowledgeToolCallSchema.parse(rawCall),
    result = KnowledgeToolResultSchema.parse(candidate);
  if (binding.catalogHash !== getExpectedKnowledgeCatalog().catalogHash)
    throw new Error('KNOWLEDGE_CATALOG_MISMATCH');
  const corpus = new KnowledgeCorpus(
    join(dataDir, 'artifacts'),
    binding.generationHash,
    binding.documentIds,
    ranking,
    true,
  );
  if (corpus.generation.collectionId !== binding.collectionId)
    throw new Error('KNOWLEDGE_COLLECTION_MISMATCH');
  const expected = corpus.execute(call);
  if (canonicalJson(result) !== canonicalJson(expected))
    throw new Error('KNOWLEDGE_RESULT_EVIDENCE_MISMATCH');
  return result;
}
