import { basename, dirname, normalize, posix } from 'node:path';
import type ts from 'typescript';
import {
  isTypeScriptDocument,
  type WorkspaceDiagnostic,
} from '../../../contracts/src/workspace-diagnostics.js';
import type {
  WorkspaceLanguageLocation,
  WorkspaceLanguageRequest,
} from '../../../contracts/src/workspace-language.js';
import {
  EMPTY_ANALYSIS,
  MAX_LOCATIONS,
  pageDiagnostics,
  type LanguageAnalysis,
  type LanguageFiles,
} from './analysis.js';

const ROOT = '/horae-workspace';
const absolute = (name: string) => ROOT + '/' + name;
function relative(name: string): string | undefined {
  const normalized = posix.normalize(name);
  if (normalized.startsWith(ROOT + '/')) return normalized.slice(ROOT.length + 1);
}

function ranged(file: ts.SourceFile, span: ts.TextSpan) {
  return {
    start: file.getLineAndCharacterOfPosition(span.start),
    end: file.getLineAndCharacterOfPosition(span.start + span.length),
  };
}

function diagnostic(
  compiler: typeof ts,
  file: ts.SourceFile,
  item: ts.Diagnostic,
): WorkspaceDiagnostic | undefined {
  if (item.file?.fileName !== file.fileName || item.start === undefined) return;
  return {
    code: 'TS' + item.code,
    severity:
      item.category === compiler.DiagnosticCategory.Error
        ? 'ERROR'
        : item.category === compiler.DiagnosticCategory.Warning
          ? 'WARNING'
          : 'INFORMATION',
    message: compiler.flattenDiagnosticMessageText(item.messageText, '\n').slice(0, 1024),
    ...ranged(file, { start: item.start, length: item.length ?? 0 }),
  };
}

export async function typeScriptWorkspace(files: LanguageFiles): Promise<LanguageAnalysis> {
  const { default: compiler } = await import('typescript');
  const config = compiler.parseConfigFileTextToJson(
    'tsconfig.json',
    files.get('tsconfig.json') ?? '{}',
  ).config;
  const { options: configured } = compiler.convertCompilerOptionsFromJson(
    config?.compilerOptions ?? {},
    ROOT,
  );
  const options: ts.CompilerOptions = {
    allowJs: true,
    checkJs: true,
    jsx: compiler.JsxEmit.Preserve,
    module: compiler.ModuleKind.Preserve,
    moduleResolution: compiler.ModuleResolutionKind.Bundler,
    target: compiler.ScriptTarget.ES2022,
    strict: true,
    resolveJsonModule: true,
    ...configured,
    plugins: [],
    types: configured.types ?? [],
    skipLibCheck: true,
  };
  const lib = compiler.getDefaultLibFilePath(options);
  const libDir = dirname(normalize(lib));
  const read = (name: string): string | undefined => {
    const path = relative(name);
    if (path !== undefined) return files.get(path);
    const real = normalize(name);
    if (dirname(real) === libDir && /^lib\.[a-z0-9.-]+\.d\.ts$/i.test(basename(real)))
      return compiler.sys.readFile(real);
  };
  const directories = new Set([ROOT]);
  for (const path of files.keys()) {
    for (let dir = posix.dirname(absolute(path)); !directories.has(dir); dir = posix.dirname(dir))
      directories.add(dir);
  }
  const service = compiler.createLanguageService({
    getCompilationSettings: () => options,
    getCurrentDirectory: () => ROOT,
    getDefaultLibFileName: () => lib,
    getScriptFileNames: () => [...files.keys()].filter(isTypeScriptDocument).map(absolute),
    getScriptVersion: () => '1',
    getScriptSnapshot: (name) => {
      const content = read(name);
      return content === undefined ? undefined : compiler.ScriptSnapshot.fromString(content);
    },
    fileExists: (name) => read(name) !== undefined,
    readFile: read,
    directoryExists: (name) => directories.has(posix.normalize(name)) || normalize(name) === libDir,
    getDirectories: (name) =>
      [...directories].filter((dir) => dir !== name && posix.dirname(dir) === name),
    useCaseSensitiveFileNames: () => true,
  });

  function query(request: WorkspaceLanguageRequest) {
    const name = absolute(request.path);
    const program = service.getProgram();
    const file = program?.getSourceFile(name);
    if (!file) return EMPTY_ANALYSIS;
    if (request.operation === 'diagnostics') {
      const items = [
        ...service.getSyntacticDiagnostics(name),
        ...service.getSemanticDiagnostics(name),
      ]
        .map((item) => diagnostic(compiler, file, item))
        .filter((item): item is WorkspaceDiagnostic => !!item);
      return pageDiagnostics(request, items);
    }
    const position = file.getPositionOfLineAndCharacter(
      request.position.line,
      request.position.character,
    );
    if (request.operation === 'hover') {
      const info = service.getQuickInfoAtPosition(name, position);
      return {
        ...EMPTY_ANALYSIS,
        hover: info
          ? {
              text: [
                compiler.displayPartsToString(info.displayParts),
                compiler.displayPartsToString(info.documentation),
              ]
                .filter(Boolean)
                .join('\n\n')
                .slice(0, 4096),
              format: 'plaintext' as const,
              range: ranged(file, info.textSpan),
            }
          : null,
      };
    }
    const refs =
      request.operation === 'definition'
        ? service.getDefinitionAtPosition(name, position)
        : service.getReferencesAtPosition(name, position);
    const seen = new Map<string, WorkspaceLanguageLocation>();
    for (const { fileName, textSpan } of refs ?? []) {
      const path = relative(fileName);
      const target = path && files.has(path) ? program?.getSourceFile(fileName) : undefined;
      if (path && target)
        seen.set(JSON.stringify([path, textSpan.start, textSpan.length]), {
          path,
          ...ranged(target, textSpan),
        });
      if (seen.size > MAX_LOCATIONS) break;
    }
    return {
      ...EMPTY_ANALYSIS,
      locations: [...seen.values()].slice(0, MAX_LOCATIONS),
      truncated: seen.size > MAX_LOCATIONS,
    };
  }
  return {
    provider: { name: 'typescript', version: compiler.version },
    query,
    close: () => service.dispose(),
  };
}
