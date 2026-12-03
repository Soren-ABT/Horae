import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CancellationTokenSource, createMessageConnection } from 'vscode-jsonrpc/node.js';
import { z } from 'zod';
import { HoraeError } from '../../../contracts/src/index.js';
import type { WorkspaceDiagnostic } from '../../../contracts/src/workspace-diagnostics.js';
import type {
  WorkspaceLanguageLocation,
  WorkspaceLanguageProvider,
  WorkspaceLanguageRequest,
} from '../../../contracts/src/workspace-language.js';
import {
  EMPTY_ANALYSIS,
  MAX_LOCATIONS,
  pageDiagnostics,
  type LanguageAnalysis,
  type LanguageFiles,
} from './analysis.js';

const REQUEST_MS = 20_000;
const Position = z.object({
  line: z.number().int().nonnegative(),
  character: z.number().int().nonnegative(),
});
const Range = z.object({ start: Position, end: Position });
const Diagnostic = z.object({
  code: z.union([z.string(), z.number()]).optional(),
  severity: z.number().optional(),
  message: z.string(),
  range: Range,
});
const DiagnosticPublication = z.object({ uri: z.string(), diagnostics: z.array(Diagnostic) });
const Location = z.union([
  z.object({ uri: z.string(), range: Range }),
  z.object({ targetUri: z.string(), targetRange: Range, targetSelectionRange: Range.optional() }),
]);
const Hover = z.object({ contents: z.unknown(), range: Range.optional() });
const Init = z.object({
  capabilities: z.object({
    positionEncoding: z.string().optional(),
    diagnosticProvider: z.unknown().optional(),
  }),
  serverInfo: z.object({ version: z.string().optional() }).optional(),
});

type LspData = Readonly<{
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  root: string;
  files: LanguageFiles;
  name: Exclude<WorkspaceLanguageProvider['name'], 'typescript'>;
  settings: Record<string, unknown>;
}>;

class LspClient implements LanguageAnalysis {
  provider: WorkspaceLanguageProvider;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: ReturnType<typeof createMessageConnection>;
  private readonly opened = new Set<string>();
  private readonly fileNames: Map<string, string>;
  private readonly diagnostics = new Map<string, z.infer<typeof Diagnostic>[]>();
  private readonly notifications = new EventEmitter();
  private readonly disconnected = new AbortController();
  private pullDiagnostics = false;

  constructor(private readonly data: LspData) {
    this.provider = { name: data.name, version: null };
    this.fileNames = new Map([...data.files.keys()].map((path) => [this.pathKey(path), path]));
    this.child = spawn(data.command, data.args, {
      cwd: data.root,
      env: data.env,
      windowsHide: true,
    });
    this.child.stderr.resume();
    this.connection = createMessageConnection(this.child.stdout, this.child.stdin);
    const close = () => this.disconnected.abort();
    this.child.on('error', close);
    this.child.once('exit', close);
    this.connection.onClose(close);
    this.connection.onNotification('textDocument/publishDiagnostics', (raw) => {
      const update = DiagnosticPublication.safeParse(raw);
      if (!update.success) return;
      const path = this.workspacePath(update.data.uri);
      if (!path || !this.opened.has(path)) return;
      this.diagnostics.set(path, update.data.diagnostics);
      this.notifications.emit(path);
    });
    this.connection.onRequest(
      'workspace/configuration',
      (raw: { items: Array<{ section?: string }> }) =>
        raw.items.map(({ section }) => {
          if (!section) return this.data.settings;
          return section
            .split('.')
            .reduce<unknown>(
              (value, key) =>
                value && typeof value === 'object' && Object.hasOwn(value, key)
                  ? (value as Record<string, unknown>)[key]
                  : null,
              this.data.settings,
            );
        }),
    );
    this.connection.onRequest('workspace/workspaceFolders', () => this.folders());
    this.connection.onRequest('workspace/applyEdit', () => ({ applied: false }));
    for (const method of [
      'client/registerCapability',
      'client/unregisterCapability',
      'window/workDoneProgress/create',
      'workspace/diagnostic/refresh',
    ])
      this.connection.onRequest(method, () => null);
    this.connection.listen();
  }

  async initialize(): Promise<void> {
    const [folder] = this.folders();
    const result = Init.parse(
      await this.request('initialize', {
        processId: process.pid,
        clientInfo: { name: 'Horae' },
        rootUri: folder!.uri,
        workspaceFolders: this.folders(),
        capabilities: {
          general: { positionEncodings: ['utf-16'] },
          workspace: { configuration: true, workspaceFolders: true },
          textDocument: {
            hover: { contentFormat: ['markdown', 'plaintext'] },
            diagnostic: { relatedDocumentSupport: false },
          },
        },
      }),
    );
    if (result.capabilities.positionEncoding && result.capabilities.positionEncoding !== 'utf-16')
      throw new HoraeError('LANGUAGE_SERVER_UNAVAILABLE', 'The server did not negotiate UTF-16');
    this.provider = { ...this.provider, version: result.serverInfo?.version?.slice(0, 80) ?? null };
    this.pullDiagnostics = !!result.capabilities.diagnosticProvider;
    await this.connection.sendNotification('initialized', {});
    await this.connection.sendNotification('workspace/didChangeConfiguration', {
      settings: this.data.settings,
    });
  }

  private folders() {
    return [{ uri: pathToFileURL(this.data.root).href, name: 'workspace' }];
  }

  private async request(method: string, params?: object): Promise<unknown> {
    if (this.disconnected.signal.aborted)
      throw new HoraeError('LANGUAGE_SERVER_UNAVAILABLE', 'The language server exited');
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), REQUEST_MS);
    const deadline = AbortSignal.any([timeout.signal, this.disconnected.signal]);
    const cancellation = new CancellationTokenSource();
    const ended = new Promise<never>((_, reject) => {
      deadline.addEventListener(
        'abort',
        () => {
          cancellation.cancel();
          reject(
            new HoraeError(
              timeout.signal.aborted ? 'LANGUAGE_TIMEOUT' : 'LANGUAGE_SERVER_UNAVAILABLE',
              'The language request ended before a response',
            ),
          );
        },
        { once: true },
      );
    });
    try {
      return await Promise.race([
        this.connection.sendRequest(method, params ?? null, cancellation.token),
        ended,
      ]);
    } finally {
      clearTimeout(timer);
      cancellation.dispose();
    }
  }

  private async open(path: string): Promise<{ uri: string }> {
    const uri = pathToFileURL(join(this.data.root, path)).href;
    if (!this.opened.has(path)) {
      this.opened.add(path);
      await this.connection.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: this.data.name === 'gopls' ? 'go' : 'python',
          version: 1,
          text: this.data.files.get(path),
        },
      });
    }
    return { uri };
  }

  async query(input: WorkspaceLanguageRequest) {
    const textDocument = await this.open(input.path);
    if (input.operation === 'diagnostics')
      return pageDiagnostics(input, await this.diagnose(input.path, textDocument));
    const params = { textDocument, position: input.position };
    if (input.operation === 'hover')
      return {
        ...EMPTY_ANALYSIS,
        hover: this.hover(await this.request('textDocument/hover', params)),
      };
    const response =
      input.operation === 'references'
        ? await this.request('textDocument/references', {
            ...params,
            context: { includeDeclaration: true },
          })
        : await this.request('textDocument/definition', params);
    return this.locations(response);
  }

  private async diagnose(
    path: string,
    textDocument: { uri: string },
  ): Promise<WorkspaceDiagnostic[]> {
    let items: z.infer<typeof Diagnostic>[];
    if (this.pullDiagnostics) {
      const pulled = await this.request('textDocument/diagnostic', { textDocument });
      items = z.object({ items: z.array(Diagnostic) }).parse(pulled).items;
    } else {
      if (!this.diagnostics.has(path)) {
        try {
          await once(this.notifications, path, {
            signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS), this.disconnected.signal]),
          });
        } catch {
          throw new HoraeError(
            this.disconnected.signal.aborted ? 'LANGUAGE_SERVER_UNAVAILABLE' : 'LANGUAGE_TIMEOUT',
            'The language server did not publish diagnostics',
          );
        }
      }
      items = this.diagnostics.get(path) ?? [];
    }
    return items.map((item) => ({
      ...item.range,
      message: this.redact(item.message).slice(0, 1024),
      code: String(item.code ?? this.data.name).slice(0, 128),
      severity: item.severity === 1 ? 'ERROR' : item.severity === 2 ? 'WARNING' : 'INFORMATION',
    }));
  }

  private redact(text: string): string {
    return text
      .replaceAll(this.data.root, '<workspace>')
      .replaceAll(this.folders()[0]!.uri, 'horae-workspace:');
  }

  private hover(raw: unknown) {
    const parsed = Hover.safeParse(raw);
    if (!parsed.success) return null;
    const values = Array.isArray(parsed.data.contents)
      ? parsed.data.contents
      : [parsed.data.contents];
    const parts = values.flatMap((value) => {
      if (typeof value === 'string') return [value];
      const item = z
        .object({ value: z.string(), kind: z.string().optional(), language: z.string().optional() })
        .safeParse(value);
      if (!item.success) return [];
      return [item.data.language ? `${item.data.language}\n${item.data.value}` : item.data.value];
    });
    return parts.length
      ? {
          text: this.redact(parts.join('\n\n')).slice(0, 4096),
          format: 'plaintext' as const,
          range: parsed.data.range ?? null,
        }
      : null;
  }

  private locations(raw: unknown) {
    const found = new Map<string, WorkspaceLanguageLocation>();
    for (const item of Array.isArray(raw) ? raw : [raw]) {
      const parsed = Location.safeParse(item);
      if (!parsed.success) continue;
      const value = parsed.data;
      const path = this.workspacePath('uri' in value ? value.uri : value.targetUri);
      if (!path) continue;
      const range =
        'range' in value ? value.range : (value.targetSelectionRange ?? value.targetRange);
      found.set(JSON.stringify([path, range]), { path, ...range });
      if (found.size > MAX_LOCATIONS) break;
    }
    return {
      ...EMPTY_ANALYSIS,
      locations: [...found.values()].slice(0, MAX_LOCATIONS),
      truncated: found.size > MAX_LOCATIONS,
    };
  }

  private workspacePath(uri: string): string | null {
    try {
      const name = relative(this.data.root, fileURLToPath(uri)).split(sep).join('/');
      return this.fileNames.get(this.pathKey(name)) ?? null;
    } catch {
      return null;
    }
  }
  private pathKey(path: string): string {
    return process.platform === 'win32' ? path.toLowerCase() : path;
  }

  async close(): Promise<void> {
    if (!this.disconnected.signal.aborted) {
      const exited = once(this.child, 'exit', { signal: AbortSignal.timeout(1500) }).catch(
        () => {},
      );
      void this.connection
        .sendRequest('shutdown')
        .then(() => this.connection.sendNotification('exit'))
        .catch(() => {});
      await exited;
    }
    this.connection.dispose();
    this.child.kill();
    this.disconnected.abort();
  }
}

export async function connectWorkspaceLanguageServer(data: LspData): Promise<LanguageAnalysis> {
  const client = new LspClient(data);
  try {
    await client.initialize();
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}
