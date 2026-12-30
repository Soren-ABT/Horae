import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/canonical-json.js';
import {
  KNOWLEDGE_PROFILE,
  KnowledgeGenerationSchema,
  KnowledgeSummarySchema,
  type KnowledgeGeneration,
} from '../packages/contracts/src/knowledge.js';
import {
  PROJECT_POLICY_VERSION,
  ProjectManifestSchema,
} from '../packages/contracts/src/project.js';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { receiptRetentionPolicy } from '../packages/kernel/src/artifact-retention-policy.js';
import { KnowledgeCorpus, loadKnowledgeGeneration } from '../packages/knowledge/src/corpus.js';
import { createAttachmentGenerations } from '../packages/knowledge/src/attachment-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { createPdfKnowledgeGeneration } from '../packages/knowledge/src/pdf-generation.js';
import { BLOCK_INDEX_VERSION, CHUNKER_VERSION } from '../packages/knowledge/src/text-blocks.js';

const main = resolve('dist/apps/cli/src/main.js');
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
const catalog = getExpectedKnowledgeCatalog();
const temporary = () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'horae-reindex-cli-'));
  return { path: directory.path, [Symbol.dispose]: () => directory.remove() };
};
const state = (root: string) => ({
  db: sha(readFileSync(join(root, 'horae.db'))),
  artifacts: readdirSync(join(root, 'artifacts')).sort(),
});

function execute(root: string, args: string[], error?: RegExp) {
  const result = spawnSync(process.execPath, [main, 'knowledge', ...args], {
    cwd: root,
    env: {
      SYSTEMROOT: process.env.SYSTEMROOT,
      WINDIR: process.env.WINDIR,
      HORAE_MODEL_API_KEY: 'NEVER-PRINT-FIXTURE',
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stdout + result.stderr).not.toContain('NEVER-PRINT-FIXTURE');
  expect(result.stdout + result.stderr).not.toContain(root);
  if (error) {
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(error);
    return;
  }
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

function fixture<T>(
  root: string,
  action: (store: Store, artifacts: ArtifactStore, authority: KnowledgeAuthority) => T,
) {
  const store = new Store(root);
  const artifacts = new ArtifactStore(root);
  try {
    return action(store, artifacts, new KnowledgeAuthority(store, artifacts));
  } finally {
    artifacts.close();
    store.close();
  }
}

function oldText(artifacts: ArtifactStore, id = 'research') {
  const file = artifacts.put(
    '# Confidential synthetic title\n火星探测器 中文证据 retrieval target\n',
  );
  const createdAt = '2024-02-03T04:05:06.000Z';
  // Two paths deliberately share a content hash. Only one posting source is needed.
  const entries = ['a.md', 'b.md'].map((path) => ({
    path,
    artifactHash: file.hash,
    size: file.size,
  }));
  const manifest = ProjectManifestSchema.parse({
    version: 1,
    kind: 'project-snapshot',
    policyVersion: PROJECT_POLICY_VERSION,
    createdAt,
    consistency: 'per-file-capture',
    entries,
    totalBytes: file.size * 2,
    excludedCount: 0,
    partial: false,
    exclusions: [],
  });
  return KnowledgeGenerationSchema.parse({
    version: 1,
    kind: 'knowledge-generation',
    collectionId: id,
    label: 'Private synthetic label',
    createdAt,
    previousGenerationHash: null,
    sourceManifestHash: artifacts.put(canonicalJson(manifest)).hash,
    consistency: 'per-file-capture',
    indexVersion: 'unicode-bm25-v1',
    documents: entries.map((entry) => ({
      ...entry,
      id: sha(entry.path),
      title: 'synthetic title',
      mediaType: 'text/markdown',
      provenance: 'user-imported-text',
      extractor: 'utf8-identity-v1',
    })),
    totalBytes: manifest.totalBytes,
    excludedCount: 1,
    partial: true,
  });
}

function describeGeneration(artifacts: ArtifactStore, generation: KnowledgeGeneration) {
  return KnowledgeSummarySchema.parse({
    id: generation.collectionId,
    label: generation.label,
    generationHash: artifacts.put(canonicalJson(generation)).hash,
    previousGenerationHash: generation.previousGenerationHash,
    createdAt: generation.createdAt,
    documentCount: generation.documents.length,
    totalBytes: generation.totalBytes,
    excludedCount: generation.excludedCount,
    partial: generation.partial,
    profile: KNOWLEDGE_PROFILE,
  });
}

function seed(root: string, modify?: (source: KnowledgeGeneration) => KnowledgeGeneration) {
  return fixture(root, (store, artifacts, authority) => {
    const source = oldText(artifacts);
    const summary = describeGeneration(artifacts, modify ? modify(source) : source);
    authority.register({ summary, catalog });
    const binding = authority.binding(summary.id, summary.generationHash);
    const grant = { taskId: 'frozen', ...binding, authorizationVersion: 4, state: 'ACTIVE' };
    store.putRecord('user-knowledge-grant', grant.taskId, grant);
    const inherited = { taskId: 'child', authorizationVersion: 4, bindings: [binding] };
    store.putRecord('inherited-knowledge', inherited.taskId, inherited);
    return {
      source,
      summary,
      grant,
      inherited,
      args: ['reindex', summary.id, summary.generationHash, '--data-dir', root],
    };
  });
}

describe('knowledge reindex through the compiled CLI', () => {
  it('previews the actual encoder, publishes once, retains source evidence and leaves existing grants frozen', () => {
    using directory = temporary();
    const root = directory.path;
    const { source, summary, grant, inherited, args } = seed(root);
    const before = state(root);
    const preview = execute(root, args);
    expect(preview).toMatchObject({
      mode: 'dry-run',
      status: 'WOULD_REINDEX',
      targetGenerationHash: null,
      source: {
        generationHash: summary.generationHash,
        indexedFormat: false,
        documents: 2,
        partial: true,
        excludedCount: 1,
      },
      index: {
        indexVersion: BLOCK_INDEX_VERSION,
        chunkerVersion: CHUNKER_VERSION,
        sparseIndexVersion: 1,
        segments: 1,
        distinctSources: 1,
        indexedSources: 1,
        scanSources: 0,
      },
    });
    expect(preview.index.postingBytes).toBeGreaterThan(0);
    expect(JSON.stringify(preview)).not.toMatch(/Confidential|synthetic|火星|a\.md/i);
    expect(execute(root, [...args, '--dry-run'])).toEqual(preview);
    expect(state(root)).toEqual(before);
    const applied = execute(root, [...args, '--apply']);
    expect(applied).toMatchObject({ mode: 'apply', status: 'REINDEXED', index: preview.index });
    const next = applied.targetGenerationHash;
    expect(next).toMatch(/^[a-f0-9]{64}$/);
    expect(next).not.toBe(summary.generationHash);
    const committed = state(root);
    expect(committed.artifacts.length).toBe(before.artifacts.length + 2);
    expect(execute(root, [...args, '--apply'])).toMatchObject({
      status: 'ALREADY_REINDEXED',
      targetGenerationHash: next,
      index: preview.index,
    });
    expect(
      execute(root, ['reindex', summary.id, next, '--apply', '--data-dir', root]),
    ).toMatchObject({
      status: 'CURRENT',
      targetGenerationHash: next,
    });
    const page = execute(root, ['list', '--data-dir', root, '--limit', '1']);
    expect(page).toMatchObject({
      total: 2,
      nextOffset: 1,
      collections: [
        {
          generationHash: next,
          previousGenerationHash: summary.generationHash,
          indexedFormat: true,
        },
      ],
    });
    expect(execute(root, ['list', '--offset', '1', '--data-dir', root])).toMatchObject({
      total: 2,
      nextOffset: null,
      collections: [{ generationHash: summary.generationHash, indexedFormat: false }],
    });
    expect(state(root)).toEqual(committed);
    fixture(root, (store, artifacts, authority) => {
      expect(authority.grant('frozen')).toEqual(grant);
      expect(store.getRecord('inherited-knowledge', 'child')).toEqual(inherited);
      expect(authority.summary(summary.id, summary.generationHash)).toEqual(summary);
      expect(loadKnowledgeGeneration(root, summary.generationHash)).toEqual(source);
      const current = loadKnowledgeGeneration(root, next);
      expect(current).toEqual({
        ...source,
        createdAt: current.createdAt,
        previousGenerationHash: summary.generationHash,
        sparseIndex: current.sparseIndex,
        indexVersion: BLOCK_INDEX_VERSION,
      });
      const query = {
        name: 'knowledge.search',
        arguments: { query: '火星探测器', cursor: 0, limit: 8 },
      } as const;
      const corpus = new KnowledgeCorpus(artifacts.directory, next, undefined, 'standard-v2');
      expect(corpus.execute(query)).toMatchObject({ payload: { kind: 'search', totalMatches: 2 } });
      expect(corpus.indexDiagnostics.indexedSources).toBeGreaterThan(0);
      const limited = new KnowledgeCorpus(
        artifacts.directory,
        next,
        [current.documents[0]!.id],
        'standard-v2',
      );
      expect(limited.execute(query)).toMatchObject({
        payload: { hits: [{ documentId: current.documents[0]!.id }] },
      });
      const result = authority.summary(summary.id, next);
      expect(receiptRetentionPolicy(result).blockers).toEqual([]);
      expect(
        receiptRetentionPolicy({ ...result, unexpectedField: true }).blockers.length,
      ).toBeGreaterThan(0);
      const retention = planArtifactRetention(store, artifacts);
      expect(retention.blockers).toEqual([]);
      expect(retention.retained.map((entry) => entry.hash)).toEqual(
        expect.arrayContaining([
          next,
          summary.generationHash,
          current.sparseIndex!.segments[0]!.hash,
          current.documents[0]!.artifactHash,
        ]),
      );
    });
  }, 45_000);

  it('does not loop on an explicitly empty fallback directory and upgrades v3 sources without that marker', () => {
    using directory = temporary();
    const root = directory.path;
    const { args, summary } = seed(root, (source) => ({
      ...source,
      indexVersion: BLOCK_INDEX_VERSION,
      sparseIndex: { version: 1, segments: [] },
    }));
    const before = state(root);
    expect(execute(root, [...args, '--apply'])).toMatchObject({
      status: 'CURRENT',
      targetGenerationHash: summary.generationHash,
      index: { segments: 0, indexedSources: 0, scanSources: 1 },
    });
    expect(state(root)).toEqual(before);
    const legacy = seed(root, (source) => ({ ...source, indexVersion: BLOCK_INDEX_VERSION }));
    expect(execute(root, legacy.args)).toMatchObject({ status: 'WOULD_REINDEX' });
  });

  it('preserves PDF page evidence and partial coverage without running an extractor', () => {
    using directory = temporary();
    const root = directory.path;
    const { summary, source } = fixture(root, (_store, artifacts, authority) => {
      const original = artifacts.put('%PDF-1.7\nSynthetic frozen PDF\n%%EOF');
      const generated = createPdfKnowledgeGeneration(
        root,
        [
          {
            originalHash: original.hash,
            originalSize: original.size,
            documentPath: 'frozen.pdf',
            parsed: {
              version: 1,
              originalHash: original.hash,
              originalSize: original.size,
              extractor: {
                id: 'pdfjs-dist',
                version: '6.4.299',
                profile: 'pdf-text-v1',
                profileHash: sha('profile'),
                resourceHash: sha('resources'),
                normalization: 'pdfjs-items-lf-v1',
              },
              pageCount: 2,
              pages: [
                { pageIndex: 0, status: 'NO_TEXT', text: '', diagnostics: [], pageLabel: 'i' },
                {
                  pageIndex: 1,
                  status: 'EXTRACTED',
                  text: '证据 physical page 2',
                  diagnostics: [],
                  pageLabel: 'A-7',
                },
              ],
              diagnostics: [],
            },
          },
        ],
        { id: 'pdf-evidence', label: 'PDF fixture' },
      );
      const current = loadKnowledgeGeneration(root, generated.summary.generationHash);
      const { sparseIndex: _index, ...legacy } = current;
      const source = KnowledgeGenerationSchema.parse({
        ...legacy,
        indexVersion: 'unicode-block-bm25-v2',
        createdAt: '2023-01-01T00:00:00.000Z',
      });
      const summary = describeGeneration(artifacts, source);
      authority.register({ summary, catalog });
      return { summary, source };
    });
    const result = execute(root, [
      'reindex',
      summary.id,
      summary.generationHash,
      '--data-dir',
      root,
      '--apply',
    ]);
    expect(result).toMatchObject({
      status: 'REINDEXED',
      source: { pdfDocuments: 1, partial: true },
    });
    const upgraded = loadKnowledgeGeneration(root, result.targetGenerationHash);
    expect(upgraded).toMatchObject({
      ...source,
      createdAt: upgraded.createdAt,
      indexVersion: BLOCK_INDEX_VERSION,
      previousGenerationHash: summary.generationHash,
      sparseIndex: { version: 1 },
    });
    const corpus = new KnowledgeCorpus(join(root, 'artifacts'), result.targetGenerationHash);
    const read = corpus.execute({
      name: 'knowledge.read',
      arguments: {
        documentId: source.documents[0]!.id,
        offsetBytes: 0,
        maxBytes: 4096,
      },
    });
    expect(read.sourceRefs[0]?.pdfSpans?.some((span) => span.pageIndex === 1)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/frozen\.pdf|A-7|证据/);
  });

  it('refuses private, orphaned and cross-collection generations before opening their supplied CAS hashes', () => {
    using directory = temporary();
    const root = directory.path;
    const { summary } = seed(root);
    const { attachment, orphan } = fixture(root, (store, artifacts, authority) => {
      const original = artifacts.put('SYNTHETIC PRIVATE ATTACHMENT');
      const requestId = 'private-request';
      const [attachment] = createAttachmentGenerations(root, requestId, [
        {
          index: 0,
          id: 'doc',
          fileName: 'secret.txt',
          documentPath: 'secret.txt',
          failed: false,
          kind: 'TEXT',
          originalHash: original.hash,
          originalSize: original.size,
        },
      ]);
      if (!attachment) throw Error('Expected a test attachment');
      const key = attachment.id + ':' + attachment.generationHash;
      const marker = { requestId, manifestHash: sha('fixture-marker') };
      store.putRecord('prepared-attachment', requestId, marker);
      store.putRecord('attachment-generation-index', key, marker);
      store.putRecord('attachment-collection', requestId + ':' + key, {
        ...marker,
        summary: attachment,
        catalog,
      });
      expect(authority.summary(attachment.id, attachment.generationHash, true)).toEqual(attachment);
      const orphan = describeGeneration(artifacts, oldText(artifacts, 'orphan'));
      return { attachment, orphan };
    });
    const before = state(root);
    for (const [id, hash] of [
      [attachment.id, attachment.generationHash],
      [orphan.id, orphan.generationHash],
      [summary.id, attachment.generationHash],
      ['wrong-collection', summary.generationHash],
      [summary.id, 'a'.repeat(64)],
    ] as const) {
      execute(
        root,
        ['reindex', id, hash, '--data-dir', root, '--apply'],
        /KNOWLEDGE_NOT_REGISTERED/,
      );
    }
    const result = execute(root, ['list', '--data-dir', root]);
    expect(result.total).toBe(1);
    expect(JSON.stringify(result)).not.toMatch(/private|orphan|secret/i);
    expect(state(root)).toEqual(before);
  });

  it('blocks a live owner, rejects missing profiles and source corruption, and never publishes a damaged generation', () => {
    using directory = temporary();
    const root = directory.path;
    const { args, source } = seed(root);
    const db = new Store(root);
    const epoch = db.claimOwner('test-owner', Date.now(), 60_000);
    try {
      execute(root, [...args, '--apply'], /OWNER_BUSY/);
    } finally {
      db.releaseOwner('test-owner', epoch);
      db.close();
    }
    const missing = join(root, 'missing');
    execute(root, ['list', '--data-dir', missing], /ENOENT|KNOWLEDGE_REINDEX_FAILED/);
    expect(existsSync(missing)).toBe(false);
    const file = source.documents[0]!;
    writeFileSync(join(root, 'artifacts', file.artifactHash), Buffer.alloc(file.size, 0x41));
    const before = state(root);
    execute(root, [...args, '--apply'], /ARTIFACT_CORRUPT/);
    expect(state(root)).toEqual(before);
  });

  it('publishes the generation and receipt atomically and can retry a failed commit', () => {
    using directory = temporary();
    const root = directory.path;
    const { args, grant, summary } = seed(root);
    fixture(root, (store) => {
      store.db.exec(
        "CREATE TRIGGER reindex_fixture BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'TEST_RECEIPT_WRITE_FAILED'); END;",
      );
    });
    execute(root, [...args, '--apply'], /TEST_RECEIPT_WRITE_FAILED/);
    fixture(root, (store, _artifacts, authority) => {
      expect(authority.list({}).collections).toEqual([summary]);
      expect(authority.grant('frozen')).toEqual(grant);
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM receipts').get()).toEqual({ n: 0 });
      store.db.exec('DROP TRIGGER reindex_fixture');
    });
    expect(execute(root, args).status).toBe('WOULD_REINDEX');
    const result = execute(root, [...args, '--apply']);
    expect(result.status).toBe('REINDEXED');
    expect(execute(root, [...args, '--apply'])).toMatchObject({
      status: 'ALREADY_REINDEXED',
      targetGenerationHash: result.targetGenerationHash,
    });
    expect(execute(root, ['list', '--data-dir', root]).total).toBe(2);
  });

  it('refuses implicit targets, conflicting flags, remote servers and credential arguments', () => {
    using directory = temporary();
    const root = directory.path;
    const { args } = seed(root);
    const before = state(root);
    for (const input of [
      ['reindex', '--data-dir', root],
      ['reindex', 'research', 'latest', '--data-dir', root],
      [...args, '--dry-run', '--apply'],
      [...args, '--apply', '--apply'],
      [...args, '--server', 'https://offline.invalid'],
      [...args, '--api-key', 'NEVER-PRINT-FIXTURE'],
      ['list', '--apply', '--data-dir', root],
      ['list', '--limit', '101', '--data-dir', root],
      ['list', '--data-dir', 'https://offline.invalid'],
      ['list'],
    ])
      execute(root, input, /Use knowledge list/);
    expect(state(root)).toEqual(before);
    expect(existsSync(join(root, '.horae'))).toBe(false);
  }, 35_000);
});
