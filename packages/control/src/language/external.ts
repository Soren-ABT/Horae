import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { HoraeError } from '../../../contracts/src/index.js';
import type { LanguageAnalysis, LanguageFiles } from './analysis.js';
import { connectWorkspaceLanguageServer } from './lsp-client.js';

const requirePackage = createRequire(import.meta.url);
const execute = promisify(execFile);
const GO_CONFIG_MAX = 32;

async function executable(name: string, override: string | undefined): Promise<string> {
  const paths =
    override === undefined
      ? (process.env.PATH ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map((dir) => join(dir, name))
      : isAbsolute(override)
        ? [override]
        : [];
  for (const file of paths) {
    if (
      await access(file, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return file;
  }
  throw new HoraeError('LANGUAGE_SERVER_UNAVAILABLE', `The ${name} executable is unavailable`);
}

function within(root: string, parent: string, path: string) {
  if (isAbsolute(path) || /^[a-z]:[\\/]/i.test(path) || /^[\\/]/.test(path)) return false;
  const name = relative(root, resolve(parent, path));
  return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
}

const GoFile = z.object({
  Replace: z
    .array(z.object({ New: z.object({ Path: z.string(), Version: z.string().optional() }) }))
    .nullish(),
  Use: z.array(z.object({ DiskPath: z.string() })).nullish(),
});

async function validateGoFiles(
  go: string,
  root: string,
  files: LanguageFiles,
  env: NodeJS.ProcessEnv,
) {
  const configs = [...files.keys()].filter((name) =>
    ['go.work', 'go.mod'].includes(basename(name)),
  );
  if (configs.length > GO_CONFIG_MAX)
    throw new HoraeError('WORKSPACE_LANGUAGE_CONFIG_SCOPE', 'Too many captured Go module files');
  for (const config of configs) {
    const kind = config.endsWith('go.work') ? 'work' : 'mod';
    const path = join(root, config);
    let parsed: z.infer<typeof GoFile>;
    try {
      const { stdout } = await execute(go, [kind, 'edit', '-json', path], {
        cwd: root,
        env,
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      });
      parsed = GoFile.parse(JSON.parse(stdout));
    } catch {
      throw new HoraeError(
        'WORKSPACE_LANGUAGE_CONFIG_SCOPE',
        'A captured Go workspace configuration could not be parsed',
      );
    }
    const linked = [
      ...(parsed.Replace ?? []).filter(({ New }) => !New.Version).map(({ New }) => New.Path),
      ...(parsed.Use ?? []).map(({ DiskPath }) => DiskPath),
    ];
    if (linked.some((entry) => !within(root, dirname(path), entry)))
      throw new HoraeError(
        'WORKSPACE_LANGUAGE_CONFIG_SCOPE',
        'A Go module points outside the captured workspace',
      );
  }
}

async function writeDocuments(root: string, files: LanguageFiles) {
  for (const [relativePath, text] of files) {
    const path = join(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { mode: 0o600, flag: 'wx' });
  }
}

function childEnvironment(directory: string, path: string): NodeJS.ProcessEnv {
  return {
    ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
    ...(process.env.WINDIR && { WINDIR: process.env.WINDIR }),
    PATH: path,
    TEMP: directory,
    TMP: directory,
    TMPDIR: directory,
    LOCALAPPDATA: directory,
    APPDATA: directory,
    XDG_CONFIG_HOME: directory,
    XDG_CACHE_HOME: directory,
  };
}

export async function externalWorkspace(
  dataDir: string,
  name: 'pyright' | 'gopls',
  files: LanguageFiles,
): Promise<LanguageAnalysis> {
  const directory = await mkdtemp(join(dataDir, '.language-'));
  const root = join(directory, 'workspace');
  const remove = () =>
    rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    await mkdir(root);
    await writeDocuments(root, files);
    let service: LanguageAnalysis;
    if (name === 'pyright') {
      const launch = requirePackage.resolve('pyright/langserver.index.js');
      const config = z
        .object({
          pythonVersion: z
            .string()
            .regex(/^3\.\d{1,2}$/)
            .optional(),
        })
        .safeParse(
          // The service privately generates its own configuration. Captured config cannot redirect file reads.
          JSON.parse(files.get('pyrightconfig.json') ?? '{}'),
        );
      await writeFile(
        join(root, 'pyrightconfig.json'),
        JSON.stringify({
          pythonVersion: config.success ? (config.data.pythonVersion ?? '3.12') : '3.12',
          typeCheckingMode: 'standard',
        }),
        { mode: 0o600 },
      );
      service = await connectWorkspaceLanguageServer({
        command: process.execPath,
        args: [launch, '--stdio'],
        root,
        files,
        name,
        env: {
          ...childEnvironment(directory, dirname(process.execPath)),
          ELECTRON_RUN_AS_NODE: '1',
          PYTHONNOUSERSITE: '1',
        },
        settings: {
          python: {
            pythonPath: join(directory, 'analysis-only-python'),
            analysis: {
              diagnosticMode: 'openFilesOnly',
              autoSearchPaths: false,
              useLibraryCodeForTypes: false,
            },
          },
        },
      });
      if (!service.provider.version)
        service.provider.version = requirePackage('pyright/package.json').version;
    } else {
      const suffix = process.platform === 'win32' ? '.exe' : '';
      const [gopls, go] = await Promise.all([
        executable('gopls' + suffix, process.env.HORAE_GOPLS_EXECUTABLE),
        executable('go' + suffix, process.env.HORAE_GO_EXECUTABLE),
      ]);
      const env = {
        ...childEnvironment(directory, dirname(go)),
        GOENV: 'off',
        GOTELEMETRY: 'off',
        GOTOOLCHAIN: 'local',
        GOPROXY: 'off',
        GOSUMDB: 'off',
        GOVCS: '*:off',
        GONOPROXY: 'none',
        CGO_ENABLED: '0',
        GOPATH: join(directory, 'gopath'),
        GOCACHE: join(directory, 'gocache'),
        GOMODCACHE: join(directory, 'gomodcache'),
        GOWORK: files.has('go.work') ? join(root, 'go.work') : 'off',
      };
      await validateGoFiles(go, root, files, { ...env, GOWORK: 'off' });
      service = await connectWorkspaceLanguageServer({
        command: gopls,
        args: ['serve'],
        root,
        files,
        name,
        env: { ...env, GOFLAGS: files.has('vendor/modules.txt') ? '-mod=vendor' : '-mod=readonly' },
        settings: { gopls: { telemetryPrompt: false, diagnosticsDelay: '100ms' } },
      });
    }
    return {
      provider: service.provider,
      query: service.query.bind(service),
      close: async () => {
        try {
          await service.close();
        } finally {
          await remove();
        }
      },
    };
  } catch (error) {
    await remove();
    throw error;
  }
}
