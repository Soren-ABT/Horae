import { isAbsolute, win32 } from 'node:path';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { HoraeError, canonicalJson } from '../../contracts/src/index.js';
import type { NavigationIndexPage } from '../../contracts/src/navigation-query.js';
import { queryNavigation } from './navigation-query.js';
import {
  conversationForTask,
  findUserSession,
  readConversationOrganization,
} from './session-records.js';
import { ConnectionRecordSchema } from '../../contracts/src/connections.js';
import { ProjectSnapshotSummarySchema } from '../../contracts/src/project.js';
import { CollaborationSlotSchema } from '../../contracts/src/collaboration.js';
import {
  CreateNavigationProjectInputSchema,
  UpdateNavigationProjectInputSchema,
  DeleteNavigationProjectInputSchema,
  UpdateConversationInputSchema,
  ConversationMutationInputSchema,
  SaveRunPresetInputSchema,
  GetRunPresetInputSchema,
  DeleteRunPresetInputSchema,
  UpdateNavigationPreferencesInputSchema,
  ListNavigationInputSchema,
  type NavigationRoot,
  type NavigationProject,
  type ConversationRecord,
  type NavigationPreferences,
  type NavigationSnapshot,
  type RunPresetVersion,
  type PresetModelInput,
  type FrozenPresetSlot,
  type FrozenPresetCollaboration,
} from '../../contracts/src/navigation.js';
import { createPriceProfile, estimateReservation } from '../../providers/src/billing.js';
import { OFFICIAL_ENDPOINTS } from '../../providers/src/types.js';

interface PresetHead {
  id: string;
  revision: number;
  deletedAt: string | null;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Organization and frozen defaults only. No method grants capabilities or schedules execution. */
export class NavigationAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private owner?: { id: string; epoch: number },
  ) {}
  private write<T>(job: () => T): T {
    return this.store.transaction(() => {
      if (this.owner) this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      return job();
    });
  }
  private event(type: string, payload: unknown, taskId: string | null = null): void {
    this.store.appendEvent({ taskId, type, payload });
  }
  private project(id: string): NavigationProject {
    const project = this.store.getRecord<NavigationProject>('navigation-project', id);
    if (!project || project.deletedAt) fail('PROJECT_NOT_FOUND', 'Project does not exist');
    return project;
  }
  private validateRoots(roots: NavigationRoot[], primaryRootId: string | null): void {
    if (
      (roots.length === 0 && primaryRootId !== null) ||
      (roots.length > 0 && !roots.some((root) => root.id === primaryRootId))
    )
      fail('PRIMARY_ROOT_REQUIRED', 'Choose exactly one primary source from the project roots');
    const paths = new Set<string>();
    for (const root of roots) {
      if (!isAbsolute(root.path) && !win32.isAbsolute(root.path))
        fail('INVALID_SOURCE_PATH', 'Source paths must be absolute references');
      const key = win32.isAbsolute(root.path)
        ? win32.normalize(root.path).toLocaleLowerCase()
        : root.path;
      if (paths.has(key)) fail('DUPLICATE_SOURCE_PATH', 'A source path may only appear once');
      paths.add(key);
      if (root.snapshotId)
        ProjectSnapshotSummarySchema.parse(
          this.store.getRecord('project-snapshot', root.snapshotId),
        );
    }
  }
  projectCreate(raw: unknown): NavigationProject {
    const input = CreateNavigationProjectInputSchema.parse(raw);
    return this.write(() => {
      if (this.store.getRecord('navigation-project', input.id))
        fail('PROJECT_ID_CONFLICT', 'Project ID has already been used');
      this.validateRoots(input.roots, input.primaryRootId);
      const now = new Date().toISOString(),
        project: NavigationProject = {
          ...input,
          revision: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
      this.store.putRecord('navigation-project', project.id, project);
      this.event('NavigationProjectCreated', { projectId: project.id, revision: 1 });
      return project;
    });
  }
  projectUpdate(raw: unknown): NavigationProject {
    const input = UpdateNavigationProjectInputSchema.parse(raw);
    return this.write(() => {
      const previous = this.project(input.projectId);
      if (previous.revision !== input.expectedRevision)
        fail('NAVIGATION_VERSION_CONFLICT', 'Project changed in another view');
      const project = {
        ...previous,
        name: input.name ?? previous.name,
        roots: input.roots ?? previous.roots,
        primaryRootId:
          input.primaryRootId === undefined ? previous.primaryRootId : input.primaryRootId,
        revision: previous.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      this.validateRoots(project.roots, project.primaryRootId);
      this.store.putRecord('navigation-project', project.id, project);
      this.event('NavigationProjectUpdated', { projectId: project.id, revision: project.revision });
      return project;
    });
  }
  projectDelete(raw: unknown): NavigationProject {
    const input = DeleteNavigationProjectInputSchema.parse(raw);
    return this.write(() => {
      const previous = this.project(input.projectId);
      if (previous.revision !== input.expectedRevision)
        fail('NAVIGATION_VERSION_CONFLICT', 'Project changed in another view');
      const now = new Date().toISOString(),
        project = { ...previous, revision: previous.revision + 1, updatedAt: now, deletedAt: now };
      this.store.putRecord('navigation-project', project.id, project);
      const members = this.store.db
        .prepare<[string], { id: string; json: string }>(
          `SELECT id,json FROM records WHERE kind='navigation-conversation'
          AND id=json_extract(json,'$.taskId') AND json_extract(json,'$.projectId')=?`,
        )
        .all(project.id);
      for (const row of members) {
        const conversation = JSON.parse(row.json) as ConversationRecord;
        this.store.putRecord('navigation-conversation', row.id, {
          ...conversation,
          projectId: null,
          revision: conversation.revision + 1,
          updatedAt: now,
        });
      }
      this.event('NavigationProjectDeleted', { projectId: project.id, revision: project.revision });
      return project;
    });
  }
  private conversation(taskId: string, forMutation = false): ConversationRecord {
    const session = findUserSession(this.store, taskId);
    if (!session)
      fail(
        'CONVERSATION_NOT_FOUND',
        'Only registered user tasks can be organized as conversations',
      );
    return conversationForTask(
      session.task,
      readConversationOrganization(this.store, taskId, forMutation),
    );
  }
  conversationUpdate(raw: unknown): ConversationRecord {
    const mutation = ConversationMutationInputSchema.parse(raw);
    const input: Omit<
      ReturnType<typeof UpdateConversationInputSchema.parse>,
      'expectedRevision'
    > = mutation;
    return this.write(() => {
      const previous = this.conversation(input.taskId, true);
      if (
        mutation.expectedRevision !== undefined &&
        previous.revision !== mutation.expectedRevision
      )
        fail('NAVIGATION_VERSION_CONFLICT', 'Conversation organization changed in another view');
      if ('action' in mutation && previous.title === mutation.title) return previous;
      if (input.projectId) this.project(input.projectId);
      const conversation: ConversationRecord = {
        ...previous,
        title: input.title ?? previous.title,
        pinned: input.pinned ?? previous.pinned,
        archived: input.archived ?? previous.archived,
        projectId: input.projectId === undefined ? previous.projectId : input.projectId,
        revision: previous.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      this.store.putRecord('navigation-conversation', conversation.taskId, conversation);
      this.event(
        'ConversationOrganized',
        { taskId: conversation.taskId, revision: conversation.revision },
        conversation.taskId,
      );
      return conversation;
    });
  }
  private freezeSlot(input: PresetModelInput): FrozenPresetSlot {
    const connection = ConnectionRecordSchema.parse(
      this.store.getRecord('connection', input.connectionId),
    );
    if (connection.deleted || connection.revision !== input.connectionRevision)
      fail('CONFIG_CHANGED', 'Preset model connection is unavailable or changed');
    const profile = createPriceProfile(input.priceProfile),
      reservation = estimateReservation(profile);
    if (profile.provider !== connection.provider || profile.model !== connection.model)
      fail('PROFILE_MISMATCH', 'Preset price profile must match the selected model connection');
    return CollaborationSlotSchema.parse({
      modelBinding: {
        provider: connection.provider,
        model: connection.model,
        revision: 1,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        endpoint: new URL(
          connection.baseUrl ?? OFFICIAL_ENDPOINTS[connection.provider],
        ).href.replace(/\/$/, ''),
        adapterProfile: 'text-single-standard-no-tools-v1',
        ...(connection.parameters ? { parameters: connection.parameters } : {}),
        priceProfileId: profile.id,
        priceProfileRevision: profile.revision,
        priceProfileHash: reservation.profileHash,
      },
      priceProfile: profile,
      maxOutputTokens: input.maxOutputTokens,
    });
  }
  presetSave(raw: unknown): RunPresetVersion {
    const input = SaveRunPresetInputSchema.parse(raw);
    return this.write(() => {
      const head = this.store.getRecord<PresetHead>('run-preset', input.id);
      if ((head?.revision ?? undefined) !== input.expectedRevision || head?.deletedAt)
        fail('NAVIGATION_VERSION_CONFLICT', 'Preset changed or was deleted');
      const primary = this.freezeSlot(input.primary);
      let collaboration: FrozenPresetCollaboration;
      if (input.collaboration.kind === 'SINGLE') collaboration = { kind: 'SINGLE' };
      else if (input.collaboration.kind === 'PAIRED')
        collaboration = {
          kind: 'PAIRED',
          reviewer: this.freezeSlot(input.collaboration.reviewer),
          rounds: input.collaboration.rounds,
        };
      else {
        if (
          !input.permissions.workspaceEdits &&
          input.collaboration.cluster.roles.some(
            (role) => role.allowedTools.includes('workspace.edit') || role.writePaths.length > 0,
          )
        )
          fail(
            'PRESET_WORKSPACE_PERMISSION_REQUIRED',
            'Writer roles require explicit workspace edit permission in this preset',
          );
        if (input.collaboration.kind !== input.collaboration.cluster.strategy)
          fail('PRESET_STRATEGY_MISMATCH', 'Preset and cluster strategies must agree');
        const { roles, ...limits } = input.collaboration.cluster;
        collaboration = {
          kind: input.collaboration.kind,
          cluster: {
            ...limits,
            roles: roles.map(({ model, ...role }) => ({ ...role, slot: this.freezeSlot(model) })),
          },
        };
      }
      const secondary =
        collaboration.kind === 'PAIRED'
          ? [collaboration.reviewer]
          : collaboration.kind === 'DELEGATED' || collaboration.kind === 'ULTRA'
            ? collaboration.cluster.roles.map((role) => role.slot)
            : [];
      if (secondary.some((slot) => slot.priceProfile.unit !== primary.priceProfile.unit))
        fail('BUDGET_UNIT_MISMATCH', 'All preset models must share one accounting unit');
      if (input.purpose === 'REASONING' && this.preferences().defaultPresetId === input.id)
        fail(
          'REASONING_PRESET_NOT_ROOT',
          'A default task preset cannot be changed into a reasoning preset',
        );
      const record = {
        id: input.id,
        revision: (head?.revision ?? 0) + 1,
        name: input.name,
        ...(input.purpose ? { purpose: input.purpose } : {}),
        mode: input.mode,
        primary,
        budgetMicroUsd: input.budgetMicroUsd,
        maxSteps: input.maxSteps,
        permissions: input.permissions,
        approvalMode: input.approvalMode,
        collaboration,
        createdAt: new Date().toISOString(),
      };
      const configArtifactHash = this.artifacts.put(
        canonicalJson({ version: 1, kind: 'run-preset', ...record }),
      ).hash;
      const preset: RunPresetVersion = { ...record, configArtifactHash };
      this.store.putRecord('run-preset-version', `${preset.id}:${preset.revision}`, preset);
      this.store.putRecord('run-preset', preset.id, {
        id: preset.id,
        revision: preset.revision,
        deletedAt: null,
      });
      this.event('RunPresetSaved', {
        presetId: preset.id,
        revision: preset.revision,
        configArtifactHash,
      });
      return preset;
    });
  }
  /** Exact immutable version; deleted heads never invalidate historical task references. */
  resolvePreset(raw: unknown): RunPresetVersion {
    const input = GetRunPresetInputSchema.parse(raw),
      preset = this.store.getRecord<RunPresetVersion>(
        'run-preset-version',
        `${input.presetId}:${input.revision}`,
      );
    if (!preset) fail('PRESET_NOT_FOUND', 'The exact preset version was not found');
    return preset;
  }
  presetGet(raw: unknown): RunPresetVersion {
    return this.resolvePreset(raw);
  }
  presetDelete(raw: unknown): null {
    const input = DeleteRunPresetInputSchema.parse(raw);
    return this.write(() => {
      const head = this.store.getRecord<PresetHead>('run-preset', input.presetId);
      if (!head || head.deletedAt) fail('PRESET_NOT_FOUND', 'Preset is not available');
      if (head.revision !== input.expectedRevision)
        fail('NAVIGATION_VERSION_CONFLICT', 'Preset changed in another view');
      this.store.putRecord('run-preset', head.id, {
        ...head,
        revision: head.revision + 1,
        deletedAt: new Date().toISOString(),
      });
      const preferences = this.preferences();
      if (preferences.defaultPresetId === head.id)
        this.store.putRecord('navigation-preferences', 'default', {
          revision: preferences.revision + 1,
          defaultPresetId: null,
        });
      this.event('RunPresetDeleted', { presetId: head.id });
      return null;
    });
  }
  private preferences(): NavigationPreferences {
    return (
      this.store.getRecord('navigation-preferences', 'default') ?? {
        revision: 1,
        defaultPresetId: null,
      }
    );
  }
  preferencesUpdate(raw: unknown): NavigationPreferences {
    const input = UpdateNavigationPreferencesInputSchema.parse(raw);
    return this.write(() => {
      const previous = this.preferences();
      if (previous.revision !== input.expectedRevision)
        fail('NAVIGATION_VERSION_CONFLICT', 'Default preset changed in another view');
      if (input.defaultPresetId) {
        const head = this.store.getRecord<PresetHead>('run-preset', input.defaultPresetId);
        if (!head || head.deletedAt) fail('PRESET_NOT_FOUND', 'Default preset is not available');
        if (
          this.resolvePreset({ presetId: head.id, revision: head.revision }).purpose === 'REASONING'
        )
          fail('REASONING_PRESET_NOT_ROOT', 'Reasoning presets cannot be the default task preset');
      }
      const preferences = {
        revision: previous.revision + 1,
        defaultPresetId: input.defaultPresetId,
      };
      this.store.putRecord('navigation-preferences', 'default', preferences);
      this.event('NavigationPreferencesUpdated', preferences);
      return preferences;
    });
  }
  attachTask(
    taskId: string,
    input: { projectId?: string; presetId?: string; presetRevision?: number },
  ): ConversationRecord {
    return this.write(() => {
      const previous = this.conversation(taskId, true);
      if (input.projectId) this.project(input.projectId);
      if (input.presetId) {
        if (!input.presetRevision)
          fail('PRESET_VERSION_REQUIRED', 'Task preset references must specify a version');
        this.resolvePreset({ presetId: input.presetId, revision: input.presetRevision });
      } else if (input.presetRevision !== undefined)
        fail('PRESET_VERSION_REQUIRED', 'Preset revision requires a preset ID');
      const conversation = {
        ...previous,
        projectId: input.projectId ?? null,
        presetId: input.presetId ?? null,
        presetRevision: input.presetRevision ?? null,
      };
      this.store.putRecord('navigation-conversation', taskId, conversation);
      this.event(
        'ConversationAttached',
        {
          taskId,
          projectId: conversation.projectId,
          presetId: conversation.presetId,
          presetRevision: conversation.presetRevision,
        },
        taskId,
      );
      return conversation;
    });
  }
  /** Local-user metadata only. Querying never creates fallback records or execution authority. */
  query(raw: unknown): NavigationIndexPage {
    return queryNavigation(this.store, raw);
  }
  list(raw: unknown): NavigationSnapshot {
    const input = ListNavigationInputSchema.parse(raw);
    const projects = this.store
      .listRecords<NavigationProject>('navigation-project')
      .filter((project) => !project.deletedAt)
      .sort((a, b) => a.name.localeCompare(b.name));
    const conversations = this.store.db
      .prepare<[], { task_id: string }>('SELECT task_id FROM desktop_conversations')
      .all()
      .map((row) => this.conversation(row.task_id))
      .filter(
        (item) =>
          (input.includeArchived || !item.archived) &&
          (input.projectId === undefined || item.projectId === input.projectId),
      )
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) ||
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.taskId.localeCompare(b.taskId),
      );
    const presets = this.store
      .listRecords<PresetHead>('run-preset')
      .filter((head) => !head.deletedAt)
      .map((head) => this.resolvePreset({ presetId: head.id, revision: head.revision }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { projects, conversations, presets, preferences: this.preferences() };
  }
}
