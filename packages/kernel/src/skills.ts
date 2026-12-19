import { randomUUID } from 'node:crypto';
import { HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ActiveSkillRecordSchema,
  SkillCandidateSchema,
  SkillCommandSchema,
  UserSkillRecordSchema,
  type ActiveSkillRecord,
  type SkillCandidate,
  type SkillReply,
} from '../../contracts/src/skills.js';
import type { UserMessageRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import {
  activeSkill,
  availableSkills,
  SKILL_ACTIVATION,
  skillDefinition,
  USER_SKILL,
  userSkills,
} from './skill-discovery.js';
import { reviewDiff } from './review-diff.js';
import { readIeeeResources } from '../../knowledge/src/ieee-pack.js';

const CANDIDATE = 'skill-candidate';
type Command = ReturnType<typeof SkillCommandSchema.parse>;

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

export class SkillAuthority {
  constructor(
    private readonly store: Store,
    private readonly artifacts: ArtifactStore,
    private readonly owner: { id: string; epoch: number },
    private readonly task: (id: string) => Task,
  ) {}

  manage(raw: unknown): SkillReply {
    const input = SkillCommandSchema.parse(raw);
    switch (input.action) {
      case 'resources': {
        const entry = availableSkills(
          this.store,
          this.artifacts,
          this.task(input.taskId),
          input.path,
          input.name,
        ).find((item) => item.card.name === input.name);
        if (entry?.card.owner !== 'BUILTIN')
          fail('SKILL_RESOURCE_UNAVAILABLE', 'The selected skill is supplied by another source');
        if (entry.card.locator.startsWith('professional/')) {
          if (input.paths.some((path) => path !== 'SKILL.md'))
            fail('SKILL_RESOURCE_UNAVAILABLE', 'This skill only provides SKILL.md');
          return { files: [{ path: 'SKILL.md', content: entry.content }] };
        }
        return { files: readIeeeResources(input.name, input.paths) };
      }
      case 'catalog': {
        const task = this.task(input.taskId);
        return {
          catalog: availableSkills(this.store, this.artifacts, task, input.path).map(
            (value) => value.card,
          ),
          activation: activeSkill(this.store, task.id),
        };
      }
      case 'profile':
        return userSkills(this.store).map(({ card }) => card);
      case 'candidates':
        return this.store
          .listRecords<unknown>(CANDIDATE)
          .map((row) => SkillCandidateSchema.parse(row))
          .filter((row) => input.includeReviewed || row.status === 'PENDING');
      case 'candidate':
        return this.detail(input.candidateId);
      case 'activate':
        return this.write(() => this.activate(input));
      case 'deactivate':
        return this.write(() => this.deactivate(input));
      case 'propose':
        return this.write(() => this.propose(input));
      case 'decide':
        return this.write(() => this.decide(input));
    }
  }

  private activate(input: Extract<Command, { action: 'activate' }>) {
    const task = this.task(input.taskId);
    const previous = activeSkill(this.store, task.id);
    if (
      (previous?.revision ?? null) !== input.expectedRevision ||
      ['ACCEPTED', 'CANCELLED'].includes(task.status)
    )
      fail('SKILL_ACTIVATION_CONFLICT', 'The session skill activation changed');
    const selected = availableSkills(this.store, this.artifacts, task, input.path).find(
      ({ card }) => card.name === input.name,
    );
    if (!selected || selected.card.contentHash !== input.contentHash)
      fail('SKILL_SOURCE_CHANGED', 'Refresh the skill catalog before activating this source');
    return this.saveActivation({
      taskId: task.id,
      revision: (previous?.revision ?? 0) + 1,
      requestedPath: input.path,
      authorizationVersion: task.authorizationVersion,
      card: selected.card,
    });
  }

  private deactivate(input: Extract<Command, { action: 'deactivate' }>) {
    const task = this.task(input.taskId);
    const previous = activeSkill(this.store, task.id);
    if (!previous || previous.revision !== input.expectedRevision)
      fail('SKILL_ACTIVATION_CONFLICT', 'The session skill activation changed');
    return this.saveActivation({
      ...previous,
      revision: previous.revision + 1,
      card: null,
      requestedPath: null,
      authorizationVersion: task.authorizationVersion,
    });
  }

  private saveActivation(value: ActiveSkillRecord) {
    const state = ActiveSkillRecordSchema.parse(value);
    this.store.putRecord(SKILL_ACTIVATION, value.taskId, state);
    this.store.appendEvent({
      taskId: state.taskId,
      type: 'SkillActivationChanged',
      payload: {
        revision: state.revision,
        name: state.card?.name ?? null,
        contentHash: state.card?.contentHash ?? null,
      },
    });
    return state;
  }

  private propose(input: Extract<Command, { action: 'propose' }>) {
    const proposed = skillDefinition(
      input.content,
      'USER',
      'candidate/SKILL.md',
      '0'.repeat(64),
      null,
    );
    if (!proposed)
      fail('SKILL_INVALID', 'Supply a UTF-8 SKILL.md with a valid name and description');
    const { name } = proposed.card;
    const baseHash = this.installedHash(name);
    if (baseHash !== input.expectedBaseHash)
      fail('SKILL_BASE_CHANGED', 'The installed skill has changed');
    const artifactHash = this.artifacts.put(input.content).hash;
    const sourceHash =
      input.source.kind === 'MESSAGE'
        ? this.messageSource(input.source.taskId, input.source.messageId)
        : artifactHash;
    return this.saveCandidate({
      id: 'skill-' + randomUUID(),
      name,
      artifactHash,
      baseHash,
      source: input.source,
      sourceHash,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
      reviewedAt: null,
    });
  }

  private messageSource(taskId: string, messageId: string): string {
    this.task(taskId);
    const direct = this.store.getRecord<UserMessageRecord>('user-message', messageId);
    if (
      !direct ||
      direct.taskId !== taskId ||
      this.artifacts.read(direct.artifactHash).length > 96 * 1024
    )
      fail(
        'SKILL_SOURCE_UNAVAILABLE',
        'The source message does not belong to the selected session',
      );
    return direct.artifactHash;
  }

  private candidate(id: string) {
    const row = this.store.getRecord(CANDIDATE, id);
    if (row === undefined) fail('SKILL_CANDIDATE_NOT_FOUND', 'The skill candidate is unavailable');
    return SkillCandidateSchema.parse(row);
  }

  private text(hash: string | null): string {
    return hash === null ? '' : this.artifacts.read(hash).toString('utf8');
  }

  private detail(id: string) {
    const candidate = this.candidate(id);
    const previous = this.text(candidate.baseHash);
    const proposed = this.text(candidate.artifactHash);
    return {
      candidate,
      previous,
      proposed,
      diff: reviewDiff(previous, proposed, candidate.name + '/SKILL.md'),
      source: { hash: candidate.sourceHash, content: this.text(candidate.sourceHash) },
    };
  }

  private decide(input: Extract<Command, { action: 'decide' }>) {
    const entry = this.candidate(input.candidateId);
    if (entry.artifactHash !== input.artifactHash)
      fail('SKILL_CANDIDATE_CHANGED', 'The reviewed skill bytes changed');
    const status = input.decision === 'approve' ? 'APPROVED' : 'REJECTED';
    if (entry.status === status) return entry;
    if (entry.status !== 'PENDING')
      fail('SKILL_CANDIDATE_SETTLED', 'The skill candidate has been decided');
    const reviewedAt = new Date().toISOString();
    if (status === 'APPROVED') {
      if (this.installedHash(entry.name) !== entry.baseHash)
        return this.saveCandidate({ ...entry, status: 'CONFLICTED', reviewedAt });
      const { card } = skillDefinition(
        this.text(entry.artifactHash),
        'USER',
        'skills/' + entry.name + '/SKILL.md',
        entry.artifactHash,
        null,
      )!;
      this.store.putRecord(
        USER_SKILL,
        card.name,
        UserSkillRecordSchema.parse({ card, candidateId: entry.id, previousHash: entry.baseHash }),
      );
    }
    return this.saveCandidate({ ...entry, status, reviewedAt });
  }

  private installedHash(name: string) {
    const installed = this.store.getRecord(USER_SKILL, name);
    return installed === undefined ? null : UserSkillRecordSchema.parse(installed).card.sourceHash;
  }

  private saveCandidate(raw: SkillCandidate) {
    const record = SkillCandidateSchema.parse(raw);
    this.store.putRecord(CANDIDATE, record.id, record);
    this.store.appendEvent({
      taskId: record.source.kind === 'MESSAGE' ? record.source.taskId : null,
      type: 'SkillCandidateChanged',
      payload: {
        id: record.id,
        name: record.name,
        status: record.status,
        artifactHash: record.artifactHash,
      },
    });
    return record;
  }

  private write<T>(action: () => T): T {
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      return action();
    });
  }
}
