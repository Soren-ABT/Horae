import { z } from 'zod';
import { canonicalJson, HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import {
  HistoryImportReportSchema,
  type HistoryImportReport,
} from '../../contracts/src/history-import.js';
import { ExecutionArtifactManifestSchema } from '../../contracts/src/execution.js';
import {
  SESSION_BUNDLE_MANIFEST_BYTES,
  SessionBundleImportSourceSchema,
  SessionBundleManifestSchema,
  type SessionBundleArtifact,
  type SessionBundleManifest,
} from '../../contracts/src/session-bundle.js';
import { validatePdfKnowledgeDocument } from '../../knowledge/src/pdf-generation.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { executionSource } from './session-bundle-provenance.js';
import { restoreTextSession, type TranscriptRestorePorts } from './session-transfer.js';
import { publicSessionHistory } from './session-public-history.js';
import { requireUserSession } from './session-records.js';
import { bundleAttachments } from './session-bundle-attachments.js';
import {
  importedSessionBundle,
  readSessionBundle,
  type StoredSessionBundle,
} from './session-bundle-manifest.js';
export { readSessionBundle, type StoredSessionBundle } from './session-bundle-manifest.js';

import { HistoricalToolOutcome } from './historical-tool-outcome.js';
const Export = z.strictObject({ taskId: IdentifierSchema });
type SessionBundleContent = Omit<SessionBundleManifest, 'artifacts'>;
type BundleStore = Pick<ArtifactStore, 'directory' | 'read' | 'put'>;

function invalid(message: string): never {
  throw new HoraeError('SESSION_BUNDLE_INVALID', message);
}

function artifactInventory(
  content: SessionBundleContent,
  artifacts: BundleStore,
): SessionBundleArtifact[] {
  const hashes = new Map<string, number>();
  const include = (hash: string | null | undefined, size?: number | null) => {
    if (!hash) return;
    const entry = hashes.get(hash) ?? size ?? artifacts.read(hash).length;
    if (size != null && entry !== size) invalid('An artifact has conflicting sizes.');
    hashes.set(hash, entry);
  };
  for (const message of content.messages) include(message.artifactHash);
  for (const attachment of content.attachments) {
    for (const item of attachment.items) {
      include(item.originalHash, item.originalSize);
      const doc = item.document;
      include(doc.artifactHash, doc.size);
      if (doc.mediaType !== 'application/pdf') continue;
      const { manifest, manifestBytes } = validatePdfKnowledgeDocument(artifacts.directory, doc);
      include(doc.origin.extractionHash, manifestBytes);
      for (const page of manifest.pages) {
        include(page.textArtifactHash, page.textBytes);
        include(page.layoutHash);
        include(page.recognition?.imageArtifactHash);
      }
    }
  }
  if (content.history) {
    include(content.history.originalHash, content.history.originalBytes);
    for (const original of content.history.attachments)
      include(original.artifactHash, original.bytes);
  }
  for (const source of content.executionSources) {
    for (const job of source.jobs) {
      for (const asset of [job.stdout, job.stderr, job.outputManifest, ...job.files]) {
        if (asset) include(asset.hash, asset.size);
      }
      if (!job.outputManifest) {
        if (job.files.length) invalid('Collected files require their execution manifest.');
        continue;
      }
      const manifest = ExecutionArtifactManifestSchema.parse(
        JSON.parse(artifacts.read(job.outputManifest.hash).toString('utf8')),
      );
      const files = manifest.entries.map(({ artifactHash, path, size }) => ({
        hash: artifactHash,
        path,
        size,
      }));
      if (
        manifest.jobId !== job.id ||
        manifest.requestHash !== job.requestHash ||
        manifest.workspaceRevisionHash !== job.workspaceRevisionHash ||
        canonicalJson(files) !== canonicalJson(job.files)
      )
        invalid('An execution manifest differs from the archived job.');
    }
  }
  return [...hashes.keys()].sort().map((hash) => ({ hash, size: hashes.get(hash)! }));
}

export function exportSessionBundle(store: Store, artifacts: BundleStore, raw: unknown) {
  const { taskId } = Export.parse(raw);
  const { task, root } = requireUserSession(store, taskId);
  const messages = publicSessionHistory(store, taskId, 'bundle');
  const projection = new HistoricalToolOutcome(store, artifacts, taskId);
  const imported = importedSessionBundle(store, artifacts, taskId);
  const history = store.getRecord<HistoryImportReport>('history-import', taskId);
  const content: SessionBundleContent = {
    format: 'horae-session-bundle-v1',
    sourceSessionId: taskId,
    sourceRevision: task.revision,
    mode: task.mode,
    goal: root.goal,
    messages: messages.map((row) => {
      const replacement = projection.message(row);
      return {
        sequence: row.sequence,
        role: row.role,
        artifactHash: replacement ? artifacts.put(replacement).hash : row.artifactHash,
      };
    }),
    attachments: bundleAttachments(store, taskId, messages, imported),
    history: history ? HistoryImportReportSchema.parse(history) : null,
    executionSources: [
      ...(imported?.manifest.executionSources ?? []),
      executionSource(store, artifacts, taskId, task.revision, messages),
    ],
  };
  const manifest = SessionBundleManifestSchema.parse({
    ...content,
    artifacts: artifactInventory(content, artifacts),
  });
  const text = canonicalJson(manifest);
  if (Buffer.byteLength(text) > SESSION_BUNDLE_MANIFEST_BYTES)
    throw new HoraeError(
      'SESSION_BUNDLE_LIMIT',
      'The session bundle manifest exceeds its size limit.',
    );
  return artifacts.put(text);
}

export function importSessionBundle(ports: TranscriptRestorePorts, raw: unknown) {
  const input = SessionBundleImportSourceSchema.parse(raw);
  const { store, artifacts } = ports;
  const manifest = readSessionBundle(artifacts, input.bundleManifestHash);
  if (canonicalJson(artifactInventory(manifest, artifacts)) !== canonicalJson(manifest.artifacts))
    invalid('The manifest and artifact inventory differ.');
  for (const { hash, size } of manifest.artifacts) {
    if (artifacts.read(hash, size).length !== size)
      invalid('An artifact has the wrong byte count.');
  }
  const taskId = input.sessionId ?? input.requestId;
  if (store.getRecord('task', taskId))
    throw new HoraeError('SESSION_BUNDLE_CONFLICT', 'Choose a new session ID.');
  const view = restoreTextSession(ports, input, manifest);
  if (manifest.history)
    store.putRecord('history-import', taskId, { ...manifest.history, sessionId: taskId });
  store.putRecord('session-bundle-import', taskId, {
    taskId,
    manifestHash: input.bundleManifestHash,
    artifactHashes: manifest.artifacts.map(({ hash }) => hash),
    ...(manifest.messages.some((message, index) => message.sequence !== index + 1) && {
      compactedMessages: true,
    }),
  } satisfies StoredSessionBundle);
  store.appendEvent({
    taskId,
    type: 'UserSessionBundleImported',
    payload: { sourceSessionId: manifest.sourceSessionId, manifestHash: input.bundleManifestHash },
  });
  return view;
}
