import { basename, dirname, normalize } from 'node:path';
import type ts from 'typescript';
import {
  isTypeScriptDocument,
  type WorkspaceDiagnostic,
  type WorkspaceDiagnosticsInput,
  type WorkspaceDiagnosticsPage,
} from '../../../../packages/contracts/src/workspace-diagnostics.js';
import { PROJECT_LIMITS } from '../../../../packages/contracts/src/project.js';
import type { DesktopController } from './ipc-types.js';

const MAX_DOCUMENT_BYTES = 256 * 1024;
const MAX_DIAGNOSTICS = 2_000;

/** Only the captured document and the bundled standard library are visible to the analyzer. */
function analyze(compiler: typeof ts, path: string, text: string): WorkspaceDiagnostic[] {
  const options: ts.CompilerOptions = {
    allowJs: true,
    checkJs: true,
    jsx: compiler.JsxEmit.Preserve,
    module: compiler.ModuleKind.Preserve,
    target: compiler.ScriptTarget.ES2022,
    skipLibCheck: true,
    strict: true,
    types: [],
  };
  const fileName = '/' + path;
  const libPath = compiler.getDefaultLibFilePath(options);
  const libDir = dirname(normalize(libPath));
  const read = (name: string): string | undefined => {
    if (name === fileName) return text;
    const absolute = normalize(name);
    if (dirname(absolute) === libDir && /^lib\.[a-z0-9.-]+\.d\.ts$/i.test(basename(absolute)))
      return compiler.sys.readFile(absolute);
    return undefined;
  };
  const service = compiler.createLanguageService({
    getCompilationSettings: () => options,
    getCurrentDirectory: () => '/',
    getDefaultLibFileName: () => libPath,
    getScriptFileNames: () => [fileName],
    getScriptVersion: () => '1',
    getScriptSnapshot: (name) => {
      const source = read(name);
      return source === undefined ? undefined : compiler.ScriptSnapshot.fromString(source);
    },
    fileExists: (name) => read(name) !== undefined,
    readFile: read,
    useCaseSensitiveFileNames: () => true,
  });
  try {
    const syntax = service.getSyntacticDiagnostics(fileName);
    // This provider has one document, so module-resolution failures need a project-wide provider.
    const semantic = syntax.length
      ? []
      : service
          .getSemanticDiagnostics(fileName)
          .filter((item) => ![2307, 2792, 7026].includes(item.code));
    return [...syntax, ...semantic].slice(0, MAX_DIAGNOSTICS + 1).flatMap((item) => {
      if (!item.file || item.start === undefined) return [];
      return [
        {
          code: 'TS' + item.code,
          severity:
            item.category === compiler.DiagnosticCategory.Error
              ? 'ERROR'
              : item.category === compiler.DiagnosticCategory.Warning
                ? 'WARNING'
                : 'INFORMATION',
          message: compiler.flattenDiagnosticMessageText(item.messageText, '\n').slice(0, 1_024),
          start: item.file.getLineAndCharacterOfPosition(item.start),
          end: item.file.getLineAndCharacterOfPosition(item.start + (item.length ?? 0)),
        },
      ];
    });
  } finally {
    service.dispose();
  }
}

export async function readWorkspaceDiagnostics(
  controller: Pick<DesktopController, 'getUserWorkspaceFile'>,
  input: WorkspaceDiagnosticsInput,
): Promise<WorkspaceDiagnosticsPage> {
  const { taskId, revisionHash, path, offset, limit } = input;
  const base: WorkspaceDiagnosticsPage = {
    version: 1,
    taskId,
    revisionHash,
    documentUri: `horae-workspace://${revisionHash}/${path.split('/').map(encodeURIComponent).join('/')}`,
    artifactHash: null,
    provider: null,
    status: 'UNSUPPORTED',
    items: [],
    nextOffset: null,
    truncated: false,
  };
  if (!isTypeScriptDocument(path)) return base;
  const read = (offsetBytes: number) =>
    controller.getUserWorkspaceFile({
      taskId,
      revisionHash,
      path,
      side: 'HEAD',
      offsetBytes,
      maxBytes: PROJECT_LIMITS.readBytes,
    });
  const first = await read(0);
  if (first.missing) return { ...base, status: 'MISSING' };
  base.artifactHash = first.artifactHash;
  if (first.fileBytes > MAX_DOCUMENT_BYTES) return { ...base, status: 'TOO_LARGE' };
  const pages = [first.text];
  let cursor = first.nextOffsetBytes;
  while (cursor !== null) {
    const page = await read(cursor);
    if (page.artifactHash !== first.artifactHash || page.bytesRead === 0)
      throw new Error('WORKSPACE_DIAGNOSTIC_SOURCE_CHANGED');
    pages.push(page.text);
    cursor = page.nextOffsetBytes;
  }
  const { default: compiler } = await import('typescript');
  const diagnostics = analyze(compiler, path, pages.join(''));
  const available = Math.min(diagnostics.length, MAX_DIAGNOSTICS);
  return {
    ...base,
    provider: { name: 'typescript', version: compiler.version },
    status: 'READY',
    items: diagnostics.slice(offset, Math.min(offset + limit, available)),
    nextOffset: offset + limit < available ? offset + limit : null,
    truncated: diagnostics.length > available,
  };
}
