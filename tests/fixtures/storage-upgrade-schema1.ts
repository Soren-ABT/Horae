import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import type { ArtifactStore, Store } from '../../packages/storage/src/index.js';

/** Recorded by the original capture manifest, not regenerated from current Store. */
export const SCHEMA1_SOURCE = {
  root: 'research/implementation-assets/model-resources-ultra-20261102',
  capturedAt: '2026-11-01T17:26:08.779Z',
  files: {
    'store.ts': 'aebf15b54eb44e69cb58211a04464aa1f144a17f7b5ece935d5c6c52d0cee1cc',
    'artifacts.ts': 'f8957e2fdf7f55b56aad27b279ebd77411f8b7ff811a5a7d88bd185590cd636c',
    'files.ts': 'f7a0c582961ad892f5ae1f4f483591a3db48dec8df9545588107ff99169cdca4',
  },
};

export type LegacyStore = Pick<
  Store,
  | 'db'
  | 'transaction'
  | 'putRecord'
  | 'getRecord'
  | 'putReceipt'
  | 'getReceipt'
  | 'appendEvent'
  | 'events'
  | 'backup'
  | 'close'
>;

/** Rebuild the captured implementation using current compiler/native dependency. */
export async function loadSchema1(directory: string): Promise<{
  Store: new (path: string) => LegacyStore;
  ArtifactStore: new (path: string) => Pick<ArtifactStore, 'put' | 'read'>;
}> {
  const sourceRoot = resolve(SCHEMA1_SOURCE.root);
  const manifest = JSON.parse(readFileSync(join(sourceRoot, 'manifest.json'), 'utf8')) as {
    capturedAt: string;
    entries: Array<{ archive: string; sha256: string }>;
  };
  if (manifest.capturedAt !== SCHEMA1_SOURCE.capturedAt)
    throw new Error('FIXTURE_PROVENANCE_CHANGED');
  const require = createRequire(import.meta.url);
  const binding = require.resolve('better-sqlite3');
  writeFileSync(join(directory, 'package.json'), '{"type":"commonjs"}\n');
  for (const [name, expected] of Object.entries(SCHEMA1_SOURCE.files)) {
    const archive = `snapshot/packages/storage/src/${name}`;
    const bytes = readFileSync(join(sourceRoot, archive));
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (
      hash !== expected ||
      !manifest.entries.some((entry) => entry.archive === archive && entry.sha256 === hash)
    )
      throw new Error(`FIXTURE_SOURCE_CHANGED: ${name}`);
    const source = bytes
      .toString('utf8')
      .replace("from 'better-sqlite3'", `from ${JSON.stringify(binding)}`);
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
      fileName: name,
    }).outputText;
    writeFileSync(join(directory, name.replace(/\.ts$/, '.js')), compiled);
  }
  const store = require(join(directory, 'store.js'));
  const artifacts = require(join(directory, 'artifacts.js'));
  return { Store: store.Store, ArtifactStore: artifacts.ArtifactStore } as {
    Store: new (path: string) => LegacyStore;
    ArtifactStore: new (path: string) => Pick<ArtifactStore, 'put' | 'read'>;
  };
}
