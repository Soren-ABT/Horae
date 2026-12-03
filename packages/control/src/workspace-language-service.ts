import { basename } from 'node:path';
import { HoraeError } from '../../contracts/src/index.js';
import { isTypeScriptDocument } from '../../contracts/src/workspace-diagnostics.js';
import {
  WorkspaceLanguageInputSchema,
  type WorkspaceLanguageProvider,
  type WorkspaceLanguageResult,
  type WorkspaceLanguageSource,
} from '../../contracts/src/workspace-language.js';
import { ArtifactStore } from '../../storage/src/index.js';
import type { KernelClient } from '../../kernel/src/index.js';
import {
  EMPTY_ANALYSIS,
  requirePosition,
  type LanguageAnalysis,
  type LanguageFiles,
} from './language/analysis.js';
import { externalWorkspace } from './language/external.js';
import { typeScriptWorkspace } from './language/typescript.js';
import {
  assertWorkspaceSource,
  resolveWorkspaceSource,
  workspaceSourceManifest,
} from './workspace-source.js';

const MAX_WORKSPACES = 3;
const MAX_READERS = 8;
const MAX_TARGET_BYTES = 256 * 1024;
type Provider = WorkspaceLanguageProvider['name'];
interface Slot {
  documents: Map<string, { hash: string; size: number; text: string }>;
  analysis?: Promise<LanguageAnalysis>;
  readers: number;
}

function providerFor(path: string): Provider | null {
  if (isTypeScriptDocument(path)) return 'typescript';
  if (/\.pyi?$/i.test(path)) return 'pyright';
  if (/\.go$/i.test(path)) return 'gopls';
  return null;
}

function relevant(name: Provider, path: string): boolean {
  if (name === 'typescript') return isTypeScriptDocument(path) || /\.json$/i.test(path);
  if (name === 'pyright') return /\.pyi?$/i.test(path) || path === 'pyrightconfig.json';
  return (
    /\.go$/i.test(path) ||
    /^go\.(?:mod|sum|work|work\.sum)$/.test(basename(path)) ||
    path === 'vendor/modules.txt'
  );
}

/** Every reader is bound to an immutable source authorized by the profile's actor. */
export class WorkspaceLanguageService {
  private readonly slots = new Map<string, Slot>();
  private stopped = false;

  constructor(
    private readonly dataDir: string,
    private readonly kernel: Pick<KernelClient, 'request'>,
  ) {}

  async query(raw: unknown): Promise<WorkspaceLanguageResult> {
    if (this.stopped) throw new HoraeError('SERVICE_STOPPING', 'The language service is stopping');
    const { taskId, query } = WorkspaceLanguageInputSchema.parse(raw);
    const source = await resolveWorkspaceSource(this.kernel, taskId, query.revisionHash);
    const revisionHash = source.revisionHash;
    const base: WorkspaceLanguageResult = {
      ...EMPTY_ANALYSIS,
      taskId,
      revisionHash,
      documentUri: `horae-workspace://${revisionHash}/${query.path.split('/').map(encodeURIComponent).join('/')}`,
      artifactHash: null,
      provider: null,
      status: 'UNSUPPORTED',
    };
    const name = providerFor(query.path);
    if (!name) return base;
    if (this.stopped) throw new HoraeError('SERVICE_STOPPING', 'The language service is stopping');
    const key = JSON.stringify([
      taskId,
      source.kind,
      revisionHash,
      source.authorizationVersion,
      name,
    ]);
    const slot = this.slot(key, source, name);
    const file = slot.documents.get(query.path);
    base.provider = { name, version: null };
    if (!file) return { ...base, status: 'MISSING' };
    base.artifactHash = file.hash;
    if (file.size > MAX_TARGET_BYTES) return { ...base, status: 'TOO_LARGE' };
    if (query.operation !== 'diagnostics') requirePosition(file.text, query.position);
    if (slot.readers >= MAX_READERS)
      throw new HoraeError('LANGUAGE_BUSY', 'Too many simultaneous language requests');
    slot.readers++;
    try {
      slot.analysis ??= this.open(slot, name);
      const analyzer = await slot.analysis;
      base.provider = analyzer.provider;
      const result = await analyzer.query(query);
      await assertWorkspaceSource(this.kernel, taskId, source);
      return { ...base, ...result, provider: analyzer.provider, status: 'READY' };
    } catch (error) {
      const code = error instanceof HoraeError ? error.code : null;
      if (code?.startsWith('WORKSPACE_LANGUAGE_') || code === 'SESSION_NOT_FOUND') throw error;
      if (slot.readers === 1 && this.slots.get(key) === slot) {
        this.slots.delete(key);
        await this.discard(slot);
      }
      return { ...base, status: code === 'LANGUAGE_TIMEOUT' ? 'TIMEOUT' : 'UNAVAILABLE' };
    } finally {
      slot.readers--;
    }
  }

  private slot(key: string, source: WorkspaceLanguageSource, name: Provider): Slot {
    const previous = this.slots.get(key);
    if (previous) {
      this.slots.delete(key);
      this.slots.set(key, previous);
      return previous;
    }
    if (this.slots.size === MAX_WORKSPACES) {
      const oldest = [...this.slots].find(([, slot]) => slot.readers === 0);
      if (!oldest) throw new HoraeError('LANGUAGE_BUSY', 'Every language workspace is in use');
      this.slots.delete(oldest[0]);
      void this.discard(oldest[1]);
    }
    const manifest = workspaceSourceManifest(this.dataDir, source);
    const artifacts = new ArtifactStore(this.dataDir, { readOnly: true });
    const documents = new Map<string, { hash: string; size: number; text: string }>();
    for (const { path, artifactHash: hash, size } of manifest.entries) {
      if (relevant(name, path))
        documents.set(path, { hash, size, text: artifacts.read(hash).toString('utf8') });
    }
    const slot = { documents, readers: 0 };
    this.slots.set(key, slot);
    return slot;
  }

  private open(slot: Slot, name: Provider) {
    const files: LanguageFiles = new Map(
      [...slot.documents].map(([path, item]) => [path, item.text]),
    );
    return name === 'typescript'
      ? typeScriptWorkspace(files)
      : externalWorkspace(this.dataDir, name, files);
  }

  private async discard(slot: Slot): Promise<void> {
    await slot.analysis?.then((analysis) => analysis.close()).catch(() => {});
  }

  async close(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.slots.values()].map((slot) => this.discard(slot)));
    this.slots.clear();
  }
}
