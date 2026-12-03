import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, lstatSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDF_PROCESS_CONCURRENCY } from './process-pool.js';

export const PDF_PROCESS_LIMITS = Object.freeze({
  timeoutMs: 60000,
  heapMiB: 256,
  outputBytes: 32 * 1024 * 1024,
  concurrency: PDF_PROCESS_CONCURRENCY,
  stderrBytes: 16384,
  pixels: 3_000_000,
  dimension: 2000,
  jpegBytes: 1024 * 1024,
});
export const PDFJS_VERSION = '6.4.299';
export const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export interface PdfResource {
  kind: 'cMapUrl' | 'standardFontDataUrl';
  name: string;
  path: string;
  size: number;
  hash: string;
}
export interface PdfProcessProfile {
  version: 1;
  pdfjsVersion: typeof PDFJS_VERSION;
  canvasVersion: string;
  resourceHash: string;
  profileHash: string;
  renderProfileHash: string;
  moduleDirectory: string;
  resources: PdfResource[];
  entryPath: string;
  readPaths: string[];
  entryHash: string;
  buildHash: string;
}
let cached: PdfProcessProfile | undefined;
/** Trusted package files only. PDF contents never provide a module or resource path. */
export function getPdfProcessProfile(): PdfProcessProfile {
  if (cached) return cached;
  const require = createRequire(import.meta.url);
  const packagePath = realpathSync(require.resolve('pdfjs-dist/package.json'));
  const moduleDirectory = dirname(packagePath);
  const packageJson = JSON.parse(readFileSync(packagePath, 'utf8')) as { version: string };
  if (packageJson.version !== PDFJS_VERSION) throw new Error('PDF_EXTRACTOR_VERSION_CHANGED');
  const canvasEntry = require.resolve('@napi-rs/canvas', { paths: [moduleDirectory] });
  const canvasRoot = dirname(realpathSync(canvasEntry));
  const canvasPackage = JSON.parse(readFileSync(join(canvasRoot, 'package.json'), 'utf8')) as {
    version: string;
  };
  let ancestor = moduleDirectory,
    modulesRoot: string | undefined;
  while (dirname(ancestor) !== ancestor) {
    if (basename(ancestor) === 'node_modules') modulesRoot = ancestor;
    ancestor = dirname(ancestor);
  }
  if (!modulesRoot) throw new Error('PDF_RUNTIME_DEPENDENCIES_NOT_FOUND');
  const candidates = [
    fileURLToPath(new URL('./child.js', import.meta.url)),
    fileURLToPath(new URL('../../../dist/packages/documents/src/child.js', import.meta.url)),
    join(dirname(modulesRoot), 'dist/packages/documents/src/child.js'),
  ];
  const entryPath = candidates.find(existsSync);
  if (!entryPath) throw new Error('PDF_BUILD_REQUIRED');
  const fixedDirectory = dirname(entryPath),
    contractsDirectory = join(fixedDirectory, '../../contracts/src'),
    runtimeDirectory = join(fixedDirectory, '../../../..'),
    localModules = join(runtimeDirectory, 'node_modules');
  const readPaths = new Set([
    modulesRoot,
    fixedDirectory,
    contractsDirectory,
    join(runtimeDirectory, 'package.json'),
  ]);
  // Node checks the lexical package path before following a shared node_modules junction.
  if (
    localModules !== modulesRoot &&
    existsSync(localModules) &&
    realpathSync(localModules) === realpathSync(modulesRoot)
  )
    readPaths.add(localModules);
  const files = [
    packagePath,
    join(moduleDirectory, 'legacy/build/pdf.mjs'),
    join(moduleDirectory, 'legacy/build/pdf.worker.mjs'),
    canvasEntry,
    join(canvasRoot, 'package.json'),
    ...[
      'child.js',
      'profile.js',
      'protocol.js',
      'broker.js',
      'process-pool.js',
      'layout.js',
      'scanned-pdf.js',
      'winrt-ocr.js',
      'winrt-ocr-child.js',
      'winrt-ocr-script.js',
    ].map((name) => join(fixedDirectory, name)),
    join(contractsDirectory, 'pdf.js'),
    join(contractsDirectory, 'document-block.js'),
    join(contractsDirectory, 'project.js'),
    join(contractsDirectory, 'protocol-primitives.js'),
  ];
  // The actual locked platform addon is part of the profile too.
  if (process.platform === 'win32' && process.arch === 'x64')
    files.push(require.resolve('@napi-rs/canvas-win32-x64-msvc', { paths: [canvasRoot] }));
  const resources: PdfResource[] = [];
  for (const [directory, kind] of [
    ['cmaps', 'cMapUrl'],
    ['standard_fonts', 'standardFontDataUrl'],
  ] as const) {
    const resourceRoot = join(moduleDirectory, directory);
    for (const name of readdirSync(resourceRoot).sort()) {
      const path = join(resourceRoot, name),
        stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('UNSAFE_PDF_PACKAGE_RESOURCE');
      if (!/^[A-Za-z0-9_.+-]+$/.test(name) || name.includes('..') || stat.size > 2 * 1024 * 1024)
        throw new Error('UNSUPPORTED_PDF_PACKAGE_RESOURCE');
      resources.push({ kind, name, path, size: stat.size, hash: sha(readFileSync(path)) });
    }
  }
  const resourceHash = sha(
    JSON.stringify(resources.map(({ kind, name, size, hash }) => ({ kind, name, size, hash }))),
  );
  const buildHash = sha(
    JSON.stringify(files.map((path) => ({ name: basename(path), hash: sha(readFileSync(path)) }))),
  );
  const common = {
    version: 1 as const,
    pdfjsVersion: PDFJS_VERSION,
    canvasVersion: canvasPackage.version,
    resourceHash,
    buildHash,
    isolation: 'fixed-input-native-job-guard-not-os-io-sandbox',
    nodeVersion: process.versions.node,
    v8Version: process.versions.v8,
    stringCodeGeneration: false,
    useWorkerFetch: false,
    useSystemFonts: false,
    enableXfa: false,
    useWasm: false,
    disableFontFace: true,
    stopAtErrors: true,
    ...PDF_PROCESS_LIMITS,
  };
  cached = {
    version: 1,
    pdfjsVersion: PDFJS_VERSION,
    canvasVersion: canvasPackage.version,
    resourceHash,
    profileHash: sha(
      JSON.stringify({ ...common, mode: 'extract', normalization: 'pdfjs-items-lf-v1' }),
    ),
    renderProfileHash: sha(
      JSON.stringify({ ...common, mode: 'render', jpegQualities: [85, 70, 50] }),
    ),
    moduleDirectory,
    resources,
    entryPath,
    readPaths: [...readPaths],
    entryHash: sha(readFileSync(entryPath)),
    buildHash,
  };
  return cached;
}
