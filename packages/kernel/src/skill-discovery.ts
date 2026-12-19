import { createHash } from 'node:crypto';
import type { Task } from '../../contracts/src/index.js';
import {
  ProjectManifestSchema,
  type ProjectEntry,
  type ProjectSnapshotSummary,
} from '../../contracts/src/project.js';
import { WorkspaceRevisionSchema } from '../../contracts/src/workspace.js';
import type { UserProjectGrant, UserWorkspace } from '../../contracts/src/user-task.js';
import type { ConversationRecord, NavigationProject } from '../../contracts/src/navigation.js';
import {
  ActiveSkillRecordSchema,
  SKILL_BYTES,
  SkillCardSchema,
  UserSkillRecordSchema,
  type SkillCard,
} from '../../contracts/src/skills.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { activePluginLocks, readPluginPackage } from './extensions.js';
import { skillMetadata } from './project-skills.js';
import { professionalSkills, suggestedSkill } from './professional-skills.js';
import { ieeeSkillSources, archiveIeeePack } from '../../knowledge/src/ieee-pack.js';

export const USER_SKILL = 'user-skill';
export const SKILL_ACTIVATION = 'skill-activation';
type SkillReads = Pick<Store, 'getRecord' | 'listRecords'>;
type Artifacts = Pick<ArtifactStore, 'read' | 'put'>;
export interface SkillDefinition {
  card: SkillCard;
  content: string;
}

export function skillDefinition(
  content: string,
  owner: SkillCard['owner'],
  locator: string,
  sourceHash: string,
  scope: string | null,
): SkillDefinition | null {
  if (Buffer.byteLength(content) > SKILL_BYTES || /[\0\p{Surrogate}]/u.test(content)) return null;
  const metadata = skillMetadata(content);
  if (!metadata) return null;
  const contentHash = createHash('sha256').update(content).digest('hex');
  return {
    card: SkillCardSchema.parse({
      ...metadata,
      version: metadata.version ?? contentHash.slice(0, 12),
      owner,
      locator,
      sourceHash,
      contentHash,
      scope,
    }),
    content,
  };
}

export function activeSkill(store: SkillReads, id: string) {
  const state = store.getRecord(SKILL_ACTIVATION, id);
  return state === undefined ? null : ActiveSkillRecordSchema.parse(state);
}

export function skillPath(scope: string | null, path: string | null): boolean {
  return scope === null || path === scope || !!path?.startsWith(scope + '/');
}

function sourceSnapshot(store: SkillReads, artifacts: Artifacts, task: Task) {
  const workspace = store.getRecord<UserWorkspace>('user-workspace', task.id);
  if (
    workspace?.state === 'ACTIVE' &&
    workspace.authorizationVersion === task.authorizationVersion &&
    task.allowedCapabilities.includes('workspace.read')
  ) {
    const raw = JSON.parse(artifacts.read(workspace.revisionHash).toString('utf8'));
    const revision = WorkspaceRevisionSchema.parse(raw);
    if (revision.workspaceId === workspace.id)
      return { snapshot: revision.project, rootSnapshotId: revision.baseSnapshotId };
  }
  const grant = store.getRecord<UserProjectGrant>('user-project-grant', task.id);
  if (
    grant?.state !== 'ACTIVE' ||
    grant.authorizationVersion !== task.authorizationVersion ||
    !task.allowedCapabilities.includes('project.read')
  )
    return null;
  const snapshot = store.getRecord<ProjectSnapshotSummary>('project-snapshot', grant.snapshotId);
  return snapshot?.manifestHash === grant.manifestHash
    ? { snapshot, rootSnapshotId: snapshot.id }
    : null;
}

function projectSources(store: SkillReads, artifacts: Artifacts, task: Task) {
  const snapshot = sourceSnapshot(store, artifacts, task);
  const membership = store.getRecord<ConversationRecord>('navigation-conversation', task.id);
  const registered = membership?.projectId
    ? store.getRecord<NavigationProject>('navigation-project', membership.projectId)
    : null;
  const projectId =
    registered &&
    !registered.deletedAt &&
    snapshot &&
    registered.roots.some((root) => root.snapshotId === snapshot.rootSnapshotId)
      ? registered.id
      : null;
  const entries = snapshot
    ? ProjectManifestSchema.parse(
        JSON.parse(artifacts.read(snapshot.snapshot.manifestHash).toString('utf8')),
      ).entries
    : [];
  return { projectId, entries };
}

function repositorySkills(
  artifacts: Artifacts,
  entries: ProjectEntry[],
  requestedPath: string | null,
): SkillDefinition[] {
  const matches: { entry: ProjectEntry; scope: string | null }[] = [];
  for (const entry of entries) {
    if (
      entry.size <= 0 ||
      entry.size > SKILL_BYTES ||
      !(entry.path === 'SKILL.md' || entry.path.endsWith('/SKILL.md'))
    )
      continue;
    const parent = entry.path.split('/').slice(0, -1);
    if (parent.length > 1 && parent.at(-2) === 'skills') parent.splice(-2);
    const scope = parent.join('/') || null;
    if (skillPath(scope, requestedPath)) matches.push({ entry, scope });
  }
  matches.sort(
    (a, b) =>
      (b.scope?.length ?? 0) - (a.scope?.length ?? 0) || a.entry.path.localeCompare(b.entry.path),
  );
  const items: SkillDefinition[] = [];
  for (const { entry, scope } of matches.slice(0, 64)) {
    try {
      const bytes = artifacts.read(entry.artifactHash);
      if (bytes.length !== entry.size) continue;
      const definition = skillDefinition(
        new TextDecoder('utf8', { fatal: true }).decode(bytes),
        'PROJECT',
        entry.path,
        entry.artifactHash,
        scope,
      );
      if (definition) items.push(definition);
    } catch {
      // Optional malformed repository files do not activate a skill.
    }
  }
  return items;
}

function pluginSkills(
  store: SkillReads,
  artifacts: Artifacts,
  projectId: string | null,
): SkillDefinition[] {
  return activePluginLocks(store, projectId, 'skills').flatMap(({ active }) => {
    const packageHash = active!.packageHash;
    const pkg = readPluginPackage(artifacts, packageHash);
    return pkg.skills
      .map((path) =>
        skillDefinition(
          pkg.files[path]!,
          'PLUGIN',
          pkg.id + '@' + pkg.version + '/' + path,
          packageHash,
          null,
        ),
      )
      .filter((item) => item !== null);
  });
}

export function userSkills(store: SkillReads) {
  return store.listRecords<unknown>(USER_SKILL).map((row) => UserSkillRecordSchema.parse(row));
}

let ieeeDefinitions: SkillDefinition[] | undefined;
export function bundledSkills() {
  return (ieeeDefinitions ??= ieeeSkillSources().map(({ path, content, hash }) => {
    const definition = skillDefinition(content, 'BUILTIN', path, hash, null);
    if (!definition) throw new Error('Invalid bundled skill: ' + path);
    return definition;
  }));
}

export function availableSkills(
  store: SkillReads,
  artifacts: Artifacts,
  task: Task,
  path: string | null,
  includeBuiltins: boolean | string = true,
): SkillDefinition[] {
  const { entries, projectId } = projectSources(store, artifacts, task);
  const includeIeee =
    includeBuiltins === true ||
    (typeof includeBuiltins === 'string' && includeBuiltins.startsWith('ieee-'));
  if (includeIeee) archiveIeeePack(artifacts);
  const personal = userSkills(store).map(({ card }) => ({
    card,
    get content() {
      return artifacts.read(card.sourceHash).toString('utf8');
    },
  }));
  const prioritized = [
    ...repositorySkills(artifacts, entries, path),
    ...personal,
    ...pluginSkills(store, artifacts, projectId),
    ...(includeIeee
      ? bundledSkills().filter(
          ({ card }) => includeBuiltins === true || card.name === includeBuiltins,
        )
      : []),
  ];
  const unique = new Map<string, SkillDefinition>();
  for (const definition of prioritized)
    if (!unique.has(definition.card.name)) unique.set(definition.card.name, definition);
  for (const [name, source] of professionalSkills) {
    if ((includeBuiltins !== true && includeBuiltins !== name) || unique.has(name)) continue;
    const content = source();
    const definition = skillDefinition(
      content,
      'BUILTIN',
      'professional/' + name + '/SKILL.md',
      artifacts.put(content).hash,
      null,
    );
    if (definition?.card.name !== name) throw new Error('Invalid bundled skill: ' + name);
    unique.set(name, definition);
  }
  return [...unique.values()].sort(
    (a, b) =>
      Number(a.card.owner === 'BUILTIN') - Number(b.card.owner === 'BUILTIN') ||
      a.card.name.localeCompare(b.card.name),
  );
}

export function skillSurface(
  store: SkillReads,
  artifacts: Artifacts,
  task: Task,
  paths: string[],
  question = '',
) {
  const activation = activeSkill(store, task.id);
  const path = paths[0] ?? activation?.requestedPath ?? null;
  // Explicit deactivation, stale pins and out-of-scope selections must not silently fall back.
  const suggestion = activation ? undefined : suggestedSkill(task.mode, question);
  const selected = activation?.card?.owner === 'BUILTIN' ? activation.card.name : suggestion;
  const offered = availableSkills(store, artifacts, task, path, selected ?? false);
  const pinned =
    activation?.authorizationVersion === task.authorizationVersion &&
    activation.card &&
    paths.every((current) => skillPath(activation.card!.scope, current))
      ? (offered.find(
          ({ card }) =>
            card.owner === activation.card!.owner &&
            card.locator === activation.card!.locator &&
            card.contentHash === activation.card!.contentHash &&
            card.sourceHash === activation.card!.sourceHash,
        ) ?? null)
      : null;
  const visible = offered.slice(0, 32);
  const active =
    pinned ??
    (suggestion
      ? (visible.find(({ card }) => card.owner === 'BUILTIN' && card.name === suggestion) ?? null)
      : null);
  return visible.length || active
    ? {
        catalog: visible.map(({ card }) => card),
        // Materialize the selected body once. Unselected personal skills stay lazy,
        // and the context serializer only receives plain data properties.
        active: active ? { card: active.card, content: active.content } : null,
      }
    : undefined;
}
