import { posix } from 'node:path';
import { HoraeError } from '../../contracts/src/index.js';
import { ProjectPathSchema, type ProjectEntry } from '../../contracts/src/project.js';
import {
  ProjectInstructionSchema,
  type ProjectInstruction,
  type InstructionManifest,
} from '../../contracts/src/instructions.js';
import type { ArtifactStore } from '../../storage/src/index.js';

export const PROJECT_INSTRUCTION_BYTES = 32768;
/** Compare pinned original identity and bytes, not just a familiar AGENTS filename. */
export function projectInstructionRefreshRequired(
  applicable: ProjectInstruction[],
  loaded: InstructionManifest['projectSources'] | undefined,
): boolean {
  return applicable.some(
    (instruction) =>
      !loaded?.some(
        (source) =>
          source.loaded &&
          source.path === instruction.path &&
          source.artifactHash === instruction.artifactHash &&
          source.contentHash === instruction.artifactHash &&
          source.snapshotId === instruction.snapshotId &&
          source.manifestHash === instruction.manifestHash &&
          source.revisionHash === instruction.revisionHash &&
          source.authorizationVersion === instruction.authorizationVersion &&
          source.source === instruction.source,
      ),
  );
}
export function instructionScopePaths(
  call: { name: string; arguments: unknown } | undefined,
): string[] {
  if (!call || (!call.name.startsWith('project.') && !call.name.startsWith('workspace.')))
    return [];
  const args = call.arguments as Record<string, unknown>;
  if (typeof args.path === 'string') return [args.path];
  if (typeof args.pathPrefix === 'string') return [args.pathPrefix + '/__scope__'];
  if (typeof args.cwd === 'string' && args.cwd !== '.') return [args.cwd + '/__scope__'];
  if (typeof args.cwdRelative === 'string' && args.cwdRelative !== '.')
    return [args.cwdRelative + '/__scope__'];
  if (Array.isArray(args.edits))
    return args.edits.map((edit) => (edit as { path: string }).path).slice(0, 32);
  return [];
}
/** Only caller-authorized immutable entries; never searches a host path or executes file content. */
export function loadProjectInstructions(
  artifacts: ArtifactStore,
  input: {
    entries: ProjectEntry[];
    snapshotId: string;
    manifestHash: string;
    revisionHash?: string;
    authorizationVersion: number;
    source: 'project-snapshot' | 'working-copy';
    scopePaths?: string[];
  },
): ProjectInstruction[] {
  const directories = new Set<string>(['']);
  for (const path of (input.scopePaths ?? []).slice(0, 32)) {
    const directoryScope = path.endsWith('/__scope__') ? path.slice(0, -'/__scope__'.length) : null;
    if (!ProjectPathSchema.safeParse(directoryScope ?? path).success)
      throw new HoraeError(
        'PROJECT_INSTRUCTIONS_INVALID',
        'Instruction scope is not a canonical project path',
      );
    let directory = directoryScope ?? posix.dirname(path);
    while (directory !== '.') {
      directories.add(directory);
      directory = posix.dirname(directory);
    }
  }
  const entries = new Map(input.entries.map((entry) => [entry.path, entry]));
  const result: ProjectInstruction[] = [];
  let bytes = 0;
  try {
    for (const scopeDirectory of [...directories].sort(
      (a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0),
    )) {
      const prefix = scopeDirectory ? scopeDirectory + '/' : '';
      for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
        const entry = entries.get(prefix + name);
        if (!entry) continue;
        if (entry.size > PROJECT_INSTRUCTION_BYTES)
          throw new HoraeError(
            'PROJECT_INSTRUCTIONS_LIMIT',
            'A scoped project instruction exceeds the 32 KiB allocation; nothing was silently truncated',
          );
        const body = artifacts.read(entry.artifactHash);
        if (body.length !== entry.size)
          throw new Error('Instruction byte length differs from manifest');
        const content = new TextDecoder('utf-8', { fatal: true }).decode(body);
        if (!content.trim()) continue;
        bytes += body.length;
        if (bytes > PROJECT_INSTRUCTION_BYTES || result.length >= 64)
          throw new HoraeError(
            'PROJECT_INSTRUCTIONS_LIMIT',
            'Applicable project instructions exceed the allocation; nothing was silently truncated',
          );
        result.push(
          ProjectInstructionSchema.parse({
            path: entry.path,
            scopeDirectory,
            artifactHash: entry.artifactHash,
            content,
            snapshotId: input.snapshotId,
            manifestHash: input.manifestHash,
            ...(input.revisionHash ? { revisionHash: input.revisionHash } : {}),
            authorizationVersion: input.authorizationVersion,
            source: input.source,
            authority: 'project-guidance-below-explicit-user-instructions',
          }),
        );
        break;
      }
    }
    return result;
  } catch (error) {
    if (error instanceof HoraeError) throw error;
    throw new HoraeError(
      'PROJECT_INSTRUCTIONS_INVALID',
      'Applicable project instruction originals are missing, corrupt or invalid UTF-8',
    );
  }
}
