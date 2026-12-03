import { realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { NativeDocumentSession, type HostOptions } from '../../host/src/index.js';
import { ProjectPathSchema } from '../../contracts/src/project.js';
import { PDF_LIMITS } from '../../contracts/src/pdf.js';
import { projectPathExclusion } from '../../projects/src/index.js';
import { ArtifactStore } from '../../storage/src/index.js';

export function classifyAttachmentFile(fileName: string): 'TEXT' | 'PDF' | 'UNSUPPORTED' {
  if (/\.pdf$/i.test(fileName)) return 'PDF';
  return /\.(txt|md|markdown|csv|tsv|json|jsonl|yaml|yml|toml|xml|html|css|js|mjs|cjs|ts|tsx|jsx|py|rs|c|h|cc|cpp|hpp|java|go|sh|sql|log|ini|cfg|conf|tex|bib|r|m|ipynb|rst)$/i.test(
    fileName,
  ) || /^(README|LICENSE|Dockerfile|Makefile)$/i.test(fileName)
    ? 'TEXT'
    : 'UNSUPPORTED';
}

/** Check the original native path components before normalization can discard them. */
function validateSelection(paths: string[], kind: 'PDF' | 'DOCUMENT'): string[] {
  if (!paths.length || paths.length > PDF_LIMITS.files) throw new Error(`${kind}_SELECTION_LIMIT`);
  const seen = new Set<string>();
  return paths.map((path) => {
    if (!/^[A-Za-z]:\\[^\\]/.test(path) || path.includes('/') || path.length >= 4096)
      throw new Error(`INVALID_${kind}_PATH`);
    for (const part of path.slice(3).split('\\')) {
      ProjectPathSchema.parse(part);
      if (projectPathExclusion(part)) throw new Error(`EXCLUDED_${kind}_PATH`);
    }
    const normalized = win32.normalize(path);
    if (kind === 'PDF' && !/\.pdf$/i.test(normalized)) throw new Error('PDF_FILE_REQUIRED');
    const key = normalized.toLowerCase();
    if (seen.has(key)) throw new Error(`DUPLICATE_${kind}_SELECTION`);
    seen.add(key);
    return normalized;
  });
}
export function validatePdfSelection(paths: string[]): string[] {
  return validateSelection(paths, 'PDF');
}
export function validateDocumentSelection(paths: string[]): string[] {
  return validateSelection(paths, 'DOCUMENT');
}
export function captureDocumentOriginal(
  dataDir: string,
  selectedPath: string,
  options: HostOptions & { signal?: AbortSignal; maxBytes?: number } = {},
) {
  const [path] = validateDocumentSelection([selectedPath]);
  const maximum = options.maxBytes ?? PDF_LIMITS.originalBytes;
  if (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > PDF_LIMITS.originalBytes)
    throw new Error('DOCUMENT_ORIGINAL_SIZE_LIMIT');
  return captureOriginal(dataDir, path!, options, maximum, false, 'DOCUMENT');
}
export async function capturePdfOriginal(
  dataDir: string,
  selectedPath: string,
  options: HostOptions & { signal?: AbortSignal } = {},
) {
  const [path] = validatePdfSelection([selectedPath]);
  return captureOriginal(dataDir, path!, options, PDF_LIMITS.originalBytes, true, 'PDF');
}
async function captureOriginal(
  dataDir: string,
  path: string,
  options: HostOptions & { signal?: AbortSignal },
  maximum: number,
  requireNonempty: boolean,
  kind: 'PDF' | 'DOCUMENT',
) {
  const parent = win32.dirname(path),
    runtime = realpathSync
      .native(dataDir)
      .replace(/^\\\\\?\\/, '')
      .toLowerCase()
      .replace(/\\+$/, '');
  const canonicalParent = realpathSync
    .native(parent)
    .replace(/^\\\\\?\\/, '')
    .toLowerCase();
  if (canonicalParent === runtime || canonicalParent.startsWith(runtime + '\\'))
    throw new Error(`RUNTIME_${kind}_SOURCE`);
  options.signal?.throwIfAborted();
  const session = await NativeDocumentSession.open(parent, options);
  const abort = () => {
    void session.close().catch(() => {});
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  let artifacts: ArtifactStore | undefined;
  try {
    options.signal?.throwIfAborted();
    const file = await session.read(win32.basename(path!));
    options.signal?.throwIfAborted();
    if ((requireNonempty && !file.bytes.length) || file.bytes.length > maximum)
      throw new Error(`${kind}_ORIGINAL_SIZE_LIMIT`);
    artifacts = new ArtifactStore(dataDir);
    const artifact = artifacts.put(file.bytes);
    return {
      fileName: win32.basename(path!),
      originalHash: artifact.hash,
      originalSize: artifact.size,
      volume: file.volume,
      fileId: file.fileId,
    };
  } finally {
    options.signal?.removeEventListener('abort', abort);
    try {
      await session.close();
    } finally {
      artifacts?.close();
    }
  }
}
