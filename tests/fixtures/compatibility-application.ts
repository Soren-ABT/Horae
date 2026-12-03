import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import type { Engine } from '../../packages/kernel/src/engine.js';
import type { Store, ArtifactStore } from '../../packages/storage/src/index.js';
import type { NetOperationAuthority } from '../../packages/kernel/src/net-operations.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const temporaryRoot = join(root, '.test-tmp');
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
export const COMPATIBILITY_SOURCES = [
  {
    version: 1,
    kind: 'archive',
    directory: 'research/implementation-assets/message-attachments-20261101',
    manifest: 'manifest.json',
    manifestHash: '5be667003b3882256e955dad5816f932019b33a441de0e87689163d4f800a676',
  },
  { version: 2, kind: 'git', commit: 'ebf03450f95582c71853b70b61d18250ba42e880' },
  { version: 3, kind: 'git', commit: '20a53ef58c3fb9e48f701359673eb7c6b1e392f1' },
  {
    version: 5,
    kind: 'checkpoint',
    directory: 'research/lifecycle-architecture-audit-20261110/compat-schema5-checkpoint',
    manifest: 'checkpoint-manifest.json',
    manifestHash: '00dbbe34886810d75b6adee7559cc8cd5f44403b6c5157a895853687ff1494c0',
  },
] as const;
export type CompatibilityVersion = (typeof COMPATIBILITY_SOURCES)[number]['version'];
export type CompatibilityEngine = Pick<
  Engine,
  | 'userCreate'
  | 'userStart'
  | 'userNextTurn'
  | 'userGet'
  | 'userAppend'
  | 'userEnableNetwork'
  | 'modelRelease'
  | 'modelResult'
  | 'view'
  | 'recoverUserRuns'
  | 'command'
>;
export type CompatibilityStore = Pick<
  Store,
  | 'db'
  | 'transaction'
  | 'putRecord'
  | 'getRecord'
  | 'getReceipt'
  | 'putReceipt'
  | 'appendEvent'
  | 'events'
  | 'claimOwner'
  | 'releaseOwner'
  | 'backup'
  | 'close'
>;
export type CompatibilityArtifacts = Pick<ArtifactStore, 'put' | 'read' | 'directory'> & {
  close?(): void;
};
export interface CompatibilityApplication {
  Engine: new (
    store: CompatibilityStore,
    artifacts: CompatibilityArtifacts,
    owner: { id: string; epoch: number },
  ) => CompatibilityEngine;
  Store: new (dataDir: string) => CompatibilityStore;
  ArtifactStore: new (dataDir: string) => CompatibilityArtifacts;
  NetOperationAuthority?: new (
    store: CompatibilityStore,
    artifacts: CompatibilityArtifacts,
    owner: { id: string; epoch: number },
  ) => Pick<NetOperationAuthority, 'prepare' | 'release' | 'inspect' | 'recover'>;
}
interface FileIdentity {
  path: string;
  bytes: number;
  sha256: string;
}
interface CapturedFile {
  source: string;
  bytes?: number;
  sha256: string;
  copy?: string;
}
const wanted = (file: string) =>
  /^(packages|apps|scripts|native)\//.test(file) ||
  ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json'].includes(file);

function safeTarget(directory: string, file: string): string {
  const target = resolve(directory, file),
    delta = relative(directory, target);
  if (!delta || isAbsolute(delta) || delta === '..' || delta.startsWith(`..${sep}`))
    throw new Error('UNSAFE_FROZEN_SOURCE_PATH');
  return target;
}
function record(directory: string, file: string, bytes: Buffer, files: FileIdentity[]): void {
  const target = safeTarget(directory, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  files.push({ path: file, bytes: bytes.length, sha256: digest(bytes) });
}
function captureGit(commit: string, directory: string, files: FileIdentity[]): void {
  const resolved = execFileSync('git', ['rev-parse', `${commit}^{commit}`], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  if (resolved !== commit) throw new Error('FROZEN_COMMIT_ID_CHANGED');
  const names = execFileSync('git', ['ls-tree', '--full-tree', '-r', '--name-only', commit], {
    cwd: root,
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .filter(wanted);
  const objects = execFileSync('git', ['cat-file', '--batch'], {
    cwd: root,
    input: names.map((file) => `${commit}:${file}\n`).join(''),
    maxBuffer: 128 * 1024 * 1024,
  });
  let offset = 0;
  for (const file of names) {
    const end = objects.indexOf(10, offset),
      header = objects.subarray(offset, end).toString('utf8').split(' '),
      size = Number(header[2]);
    if (end < 0 || header[1] !== 'blob' || !Number.isSafeInteger(size) || size < 0)
      throw new Error('INVALID_FROZEN_GIT_OBJECT');
    const bytes = objects.subarray(end + 1, end + 1 + size);
    if (bytes.length !== size || objects[end + 1 + size] !== 10)
      throw new Error('INCOMPLETE_FROZEN_GIT_OBJECT');
    record(directory, file, bytes, files);
    offset = end + size + 2;
  }
}
function captureManifest(
  source: Exclude<(typeof COMPATIBILITY_SOURCES)[number], { kind: 'git' }>,
  directory: string,
  files: FileIdentity[],
): void {
  const location = resolve(root, source.directory),
    bytes = readFileSync(join(location, source.manifest));
  if (digest(bytes) !== source.manifestHash) throw new Error('FROZEN_MANIFEST_CHANGED');
  const manifest = JSON.parse(bytes.toString('utf8')) as { entries: CapturedFile[] };
  for (const entry of manifest.entries.filter((file) => wanted(file.source))) {
    const archived = source.kind === 'archive' ? entry.copy : entry.source;
    if (!archived) throw new Error('FROZEN_SOURCE_NOT_CAPTURED');
    const bytes = readFileSync(safeTarget(location, archived));
    if (
      digest(bytes) !== entry.sha256 ||
      (entry.bytes !== undefined && bytes.length !== entry.bytes)
    )
      throw new Error(`FROZEN_SOURCE_CHANGED: ${entry.source}`);
    record(directory, entry.source, bytes, files);
  }
}
function compileApplication(source: string, runtime: string): FileIdentity[] {
  const files: FileIdentity[] = [];
  function visit(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) {
        const file = relative(source, absolute).replaceAll('\\', '/');
        if (file.endsWith('.d.ts')) continue;
        const bytes = readFileSync(absolute);
        if (/\.tsx?$/.test(file)) {
          const result = ts.transpileModule(bytes.toString('utf8'), {
            fileName: file,
            compilerOptions: {
              target: ts.ScriptTarget.ES2023,
              module: ts.ModuleKind.ESNext,
              esModuleInterop: true,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          record(runtime, file.replace(/\.tsx?$/, '.js'), Buffer.from(result.outputText), files);
        } else record(runtime, file, bytes, files);
      }
    }
  }
  visit(source);
  // Do not silently fill a missing historical module from current source.
  for (const file of files.filter((file) => file.path.endsWith('.js'))) {
    const imports = ts.preProcessFile(
      readFileSync(join(runtime, file.path), 'utf8'),
      true,
      true,
    ).importedFiles;
    for (const dependency of imports.filter((item) => item.fileName.startsWith('.')))
      if (!existsSync(resolve(dirname(join(runtime, file.path)), dependency.fileName)))
        throw new Error(`INCOMPLETE_FROZEN_APPLICATION: ${file.path} -> ${dependency.fileName}`);
  }
  return files;
}
export function compatibilityDependencies() {
  const require = createRequire(import.meta.url),
    paths = [
      process.execPath,
      join(root, 'package.json'),
      join(root, 'pnpm-lock.yaml'),
      require.resolve('typescript'),
      require.resolve('typescript/package.json'),
      require.resolve('better-sqlite3'),
      require.resolve('better-sqlite3/package.json'),
      require.resolve('zod'),
      require.resolve('zod/package.json'),
      require.resolve('openai'),
      require.resolve('@anthropic-ai/sdk'),
      require.resolve('@google/genai'),
    ];
  const Database = require('better-sqlite3'),
    database = new Database(':memory:');
  const sqlite = database.prepare('SELECT sqlite_version() AS version').get().version as string;
  database.close();
  const native = Object.keys(require.cache).filter(
    (path) => path.includes('better-sqlite3') && path.endsWith('.node'),
  );
  if (!native.length) throw new Error('UNIDENTIFIED_SQLITE_NATIVE_DEPENDENCY');
  return {
    node: process.version,
    platform: process.platform,
    typescript: ts.version,
    sqlite,
    files: [...paths, ...native].map((path) => ({
      path: relative(root, path).replaceAll('\\', '/'),
      sha256: digest(readFileSync(path)),
    })),
  };
}

/** Isolated reconstruction only; never emits into the workspace dist or rewrites frozen source. */
export async function rebuildCompatibilityApplication(version: CompatibilityVersion) {
  const source = COMPATIBILITY_SOURCES.find((item) => item.version === version)!;
  mkdirSync(temporaryRoot, { recursive: true });
  const directory = mkdtempSync(join(temporaryRoot, 'compat-application-')),
    frozen = join(directory, 'source'),
    runtime = join(directory, 'runtime'),
    files: FileIdentity[] = [];
  mkdirSync(frozen);
  mkdirSync(runtime);
  try {
    if (source.kind === 'git') captureGit(source.commit, frozen, files);
    else captureManifest(source, frozen, files);
    const storeSource = readFileSync(join(frozen, 'packages/storage/src/store.ts'), 'utf8');
    if (!storeSource.includes(`const SCHEMA_VERSION = ${version};`))
      throw new Error('FROZEN_SCHEMA_VERSION_CHANGED');
    const compiled = compileApplication(frozen, runtime);
    const [storage, kernel] = await Promise.all([
      import(pathToFileURL(join(runtime, 'packages/storage/src/index.js')).href),
      import(pathToFileURL(join(runtime, 'packages/kernel/src/engine.js')).href),
    ]);
    const application = {
      Engine: kernel.Engine,
      Store: storage.Store,
      ArtifactStore: storage.ArtifactStore,
    } as CompatibilityApplication;
    if (version === 5) {
      const network = await import(
        pathToFileURL(join(runtime, 'packages/kernel/src/net-operations.js')).href
      );
      application.NetOperationAuthority = network.NetOperationAuthority;
    }
    const provenance = {
      source,
      sourceFiles: files,
      compiledFiles: compiled,
      dependencies: compatibilityDependencies(),
    };
    writeFileSync(
      join(directory, 'rebuild-provenance.json'),
      JSON.stringify(provenance, null, 2) + '\n',
    );
    return {
      application,
      provenance,
      directory,
      close: () => removeCompatibilityDirectory(directory),
    };
  } catch (error) {
    removeCompatibilityDirectory(directory);
    throw error;
  }
}
export function removeCompatibilityDirectory(directory: string): void {
  const absolute = resolve(directory);
  if (dirname(absolute) !== temporaryRoot || !basename(absolute).startsWith('compat-application-'))
    throw new Error('UNSAFE_COMPATIBILITY_CLEANUP');
  rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
