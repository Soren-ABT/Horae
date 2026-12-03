import {
  SESSION_BUNDLE_MANIFEST_BYTES,
  SessionBundleManifestSchema,
} from '../../contracts/src/session-bundle.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

export type StoredSessionBundle = {
  taskId: string;
  manifestHash: string;
  artifactHashes: string[];
  compactedMessages?: true;
};

export function readSessionBundle(artifacts: Pick<ArtifactStore, 'read'>, hash: string) {
  return SessionBundleManifestSchema.parse(
    JSON.parse(artifacts.read(hash, SESSION_BUNDLE_MANIFEST_BYTES).toString('utf8')),
  );
}

export function importedSessionBundle(
  store: Pick<Store, 'getRecord'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  taskId: string,
) {
  const receipt = store.getRecord<StoredSessionBundle>('session-bundle-import', taskId);
  return receipt && { receipt, manifest: readSessionBundle(artifacts, receipt.manifestHash) };
}
